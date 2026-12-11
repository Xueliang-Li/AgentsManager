'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { openDatabase } = require('../src/store/db');
const { createRepository } = require('../src/store/repository');
const { createAdapterRegistry } = require('../src/adapters/registry');
const { createAgyAdapter } = require('../src/adapters/agy-adapter');
const { createWorkflowService } = require('../src/workflows/workflow-service');

describe('workflow-service', () => {
  let db;
  let repo;
  let registry;
  let codexCalls;
  let quotaState;
  let service;

  beforeEach(() => {
    db = openDatabase(':memory:');
    repo = createRepository(db);
    codexCalls = [];

    const fakeCodexAdapter = {
      id: 'codex',
      displayName: 'Codex CLI',
      async runTurn(params) {
        codexCalls.push(params);
        if (params.mode === 'review') {
          return {
            sessionId: 'codex-review-sess-1',
            outputText: 'Review feedback: add timeout guard and unit tests.',
            rawEvents: [],
            status: 'succeeded',
            sandbox: 'read-only',
            errorMessage: null,
          };
        }
        return {
          sessionId: 'codex-exec-sess-1',
          outputText: 'Executed plan successfully; all tests passing.',
          rawEvents: [],
          status: 'succeeded',
          sandbox: params.sandbox || 'workspace-write',
          errorMessage: null,
        };
      },
    };

    const agyAdapter = createAgyAdapter({ repo, agyDataDir: null, agyBin: null, lsAddress: null, csrfToken: null });
    registry = createAdapterRegistry([fakeCodexAdapter, agyAdapter]);

    quotaState = {
      codex: { fiveHour: { remainingPct: 75 }, weekly: { remainingPct: 60 } },
      agy: { fiveHour: { remainingPct: null }, weekly: { remainingPct: null } },
      thresholdPct: 15,
      advisory: {
        level: 'ok',
        recommendedExecutor: 'codex',
        requiresUserConfirmation: true,
        autoSwitched: false,
        options: ['continue_codex', 'switch_to_agy', 'split_task'],
        message: 'Codex quota healthy.',
      },
    };

    service = createWorkflowService({
      repo,
      registry,
      getQuotaReport: async () => quotaState,
    });
  });

  afterEach(() => {
    if (db) db.close();
  });

  it('runs full lifecycle: drafting -> reviewing (read-only) -> revising -> awaiting_approval -> executing (codex workspace-write) -> completed', async () => {
    const created = service.createPlanWorkflow({
      projectPath: 'C:\\Example\\Projects\\AgentsManager',
      title: 'Implement Quota Advisor',
      planContent: '1. Parse logs\n2. Compute 5h/7d windows',
    });
    assert.equal(created.workflow.status, 'drafting');
    assert.equal(created.planArtifact.kind, 'plan');
    assert.equal(created.planArtifact.workflowId, created.workflow.id);

    // Reject premature approval while drafting
    await assert.rejects(
      () => service.approveAndExecute(created.workflow.id, { executor: 'codex' }),
      /awaiting_approval/
    );

    // Run Codex review (forced read-only)
    const reviewed = await service.runCodexReview(created.workflow.id);
    assert.equal(reviewed.workflow.status, 'revising');
    assert.equal(reviewed.reviewArtifact.kind, 'review');
    assert.equal(reviewed.reviewArtifact.authorAgent, 'codex');
    assert.equal(codexCalls.length, 1);
    assert.equal(codexCalls[0].mode, 'review');
    assert.equal(codexCalls[0].sandbox, 'read-only');

    // Submit AGY revised plan -> moves to awaiting_approval with quota advisory
    const revised = await service.submitRevisedPlan(created.workflow.id, {
      revisedContent: '1. Parse logs safely\n2. Add timeout guard\n3. Add tests',
    });
    assert.equal(revised.workflow.status, 'awaiting_approval');
    assert.equal(revised.workflow.recommendedExecutor, 'codex');
    assert.equal(revised.workflow.approvedExecutor, null);
    assert.equal(revised.revisedArtifact.kind, 'revised_plan');

    // Approve explicitly for codex -> defaults to workspace-write and completes
    const executed = await service.approveAndExecute(created.workflow.id, {
      executor: 'codex',
      note: 'Looks solid, run on Codex',
    });
    assert.equal(executed.workflow.status, 'completed');
    assert.equal(executed.workflow.approvedExecutor, 'codex');
    assert.equal(executed.workflow.approvedSandbox, 'workspace-write');
    assert.equal(executed.executionArtifact.kind, 'execution_result');
    assert.equal(codexCalls.length, 2);
    assert.equal(codexCalls[1].mode, 'execute');
    assert.equal(codexCalls[1].sandbox, 'workspace-write');
  });

  it('respects explicit user choice to switch execution to AGY when Codex quota is low, and completes when inbox run finishes', async () => {
    quotaState = {
      codex: { fiveHour: { remainingPct: 8 }, weekly: { remainingPct: 40 } },
      agy: { fiveHour: { remainingPct: null }, weekly: { remainingPct: null } },
      thresholdPct: 15,
      advisory: {
        level: 'warning',
        recommendedExecutor: 'agy',
        requiresUserConfirmation: true,
        autoSwitched: false,
        options: ['switch_to_agy', 'split_task', 'continue_codex'],
        message: 'Codex 5h quota low (8%). Recommend AGY.',
      },
    };

    const { workflow } = service.createPlanWorkflow({
      projectPath: 'C:\\Example\\Projects\\AgentsManager',
      title: 'Low Quota Rebalance Test',
      planContent: 'Initial plan',
    });
    await service.runCodexReview(workflow.id);
    const revised = await service.submitRevisedPlan(workflow.id, {
      revisedContent: 'Revised plan after Codex review',
    });

    assert.equal(revised.workflow.status, 'awaiting_approval');
    assert.equal(revised.workflow.recommendedExecutor, 'agy');
    assert.equal(revised.workflow.approvedExecutor, null);

    // User confirms switching executor to AGY
    const dispatched = await service.approveAndExecute(workflow.id, {
      executor: 'agy',
      note: 'Codex low, reassigning to AGY',
    });
    assert.equal(dispatched.workflow.status, 'executing');
    assert.equal(dispatched.workflow.approvedExecutor, 'agy');
    assert.equal(dispatched.run.status, 'inbox_pending');

    // AGY completes inbox run and syncs workflow
    const agyAdapter = registry.require('agy');
    agyAdapter.completeInboxRun(dispatched.run.id, {
      sessionId: 'agy-session-100',
      outputText: 'AGY finished all implementation tasks.',
    });
    const synced = service.syncWorkflowFromRun(dispatched.run.id);
    assert.equal(synced.workflow.status, 'completed');
    assert.equal(synced.executionArtifact.authorAgent, 'agy');
  });

  it('supports rejectToRevision from awaiting_approval and requires explicit executor on approve', async () => {
    const { workflow } = service.createPlanWorkflow({
      projectPath: 'C:\\Example\\Projects\\AgentsManager',
      title: 'Reject Test',
      planContent: 'Draft v1',
    });
    await service.submitRevisedPlan(workflow.id, { revisedContent: 'Draft v2' });

    await assert.rejects(
      () => service.approveAndExecute(workflow.id, {}),
      /executor/i
    );

    const rejected = service.rejectToRevision(workflow.id, { note: 'Need clearer rollback plan' });
    assert.equal(rejected.status, 'revising');
    assert.equal(rejected.approvalNote, 'Need clearer rollback plan');

    await assert.rejects(
      () => service.approveAndExecute(workflow.id, { executor: 'codex' }),
      /awaiting_approval/
    );
  });
});
