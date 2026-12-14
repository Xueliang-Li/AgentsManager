'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { openDatabase } = require('../src/store/db');
const { createRepository } = require('../src/store/repository');
const { createAdapterRegistry } = require('../src/adapters/registry');
const { createAgyAdapter } = require('../src/adapters/agy-adapter');
const { createWorkflowService } = require('../src/workflows/workflow-service');
const { createPlanScheduleRepo } = require('../src/store/plan-schedule-repo');
const { createSchedulerEngine } = require('../src/scheduler/scheduler-engine');
const { createPlanService } = require('../src/plans/plan-service');
const { handleJsonRpcMessage } = require('../src/mcp/protocol');
const { createMcpHandler } = require('../src/mcp/tools');

describe('MCP protocol & tools', () => {
  let db;
  let repo;
  let codexCalls;
  let handler;
  let handlerOptions;
  let workflowService;

  beforeEach(() => {
    db = openDatabase(':memory:');
    repo = createRepository(db);
    codexCalls = [];

    const fakeCodex = {
      id: 'codex',
      displayName: 'Codex CLI',
      listSessions: () => [
        {
          sessionId: 'codex-sess-1',
          projectPath: 'C:\\Example\\Projects\\AgentsManager',
          title: 'Recent session',
          updatedAt: '2026-12-10T06:00:00.000Z',
        },
      ],
      discoverProjects: () => [
        {
          path: 'C:\\Example\\Projects\\AgentsManager',
          name: 'AgentsManager',
          lastUsedAt: '2026-12-10T06:00:00.000Z',
        },
      ],
      async runTurn(params) {
        codexCalls.push(params);
        return {
          sessionId: params.sessionId || 'codex-sess-new',
          outputText: `Codex response (${params.mode}/${params.sandbox})`,
          rawEvents: [],
          status: 'succeeded',
          sandbox: params.mode === 'review' ? 'read-only' : params.sandbox || 'read-only',
          errorMessage: null,
        };
      },
    };

    const agy = createAgyAdapter({ repo, agyDataDir: null, agyBin: null, lsAddress: null, csrfToken: null });
    const registry = createAdapterRegistry([fakeCodex, agy]);

    const getQuotaReport = async () => ({
      codex: {
        agent: 'codex',
        fiveHour: { remainingPct: 12, usedPct: 88 },
        weekly: { remainingPct: 60, usedPct: 40 },
      },
      agy: {
        agent: 'agy',
        fiveHour: { remainingPct: null, used: 1 },
        weekly: { remainingPct: null, used: 5 },
      },
      thresholdPct: 15,
      advisory: {
        level: 'warning',
        recommendedExecutor: 'agy',
        requiresUserConfirmation: true,
        autoSwitched: false,
        options: ['switch_to_agy', 'split_task', 'continue_codex'],
        message: 'Codex 5h quota low (12% < 15%).',
      },
    });

    workflowService = createWorkflowService({ repo, registry, getQuotaReport });
    const planScheduleRepo = createPlanScheduleRepo(db);
    const schedulerEngine = createSchedulerEngine({
      planScheduleRepo,
      getQuotaReport,
      dispatchTurn: async (params) => {
        const adapter = registry.require(params.agent);
        const run = repo.createRun({
          agent: params.agent,
          projectPath: params.projectPath || '',
          sessionId: params.sessionId || null,
          mode: params.mode || 'ask',
          sandbox: params.sandbox || 'read-only',
          prompt: params.prompt,
          status: 'running',
        });
        const res = await adapter.runTurn({ runId: run.id, ...params });
        const updated = repo.updateRun(run.id, {
          status: res.status,
          sessionId: res.sessionId || run.sessionId,
          outputText: res.outputText || '',
          finishedAt: new Date().toISOString(),
        });
        return { run: updated };
      },
    });
    const planService = createPlanService({ planScheduleRepo, schedulerEngine, getQuotaReport });
    schedulerEngine.setPlanTicker((ctx) => planService.tickPlans(ctx));

    handlerOptions = {
      repo,
      registry,
      workflowService,
      schedulerEngine,
      planService,
      getQuotaReport,
      maxDepth: 3,
    };
    handler = createMcpHandler(handlerOptions);
  });

  afterEach(() => {
    if (db) db.close();
  });

  async function rpc(method, params, id = 1) {
    return handleJsonRpcMessage({ jsonrpc: '2.0', id, method, params }, handler);
  }

  it('handles initialize, notifications, and tools/list with all spec tools', async () => {
    const init = await rpc('initialize', {
      protocolVersion: '2025-03-26',
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    assert.equal(init.jsonrpc, '2.0');
    assert.equal(init.id, 1);
    assert.ok(init.result.capabilities.tools);
    assert.equal(init.result.serverInfo.name, 'agents-manager');

    const notif = await handleJsonRpcMessage(
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      handler
    );
    assert.equal(notif, null);

    const list = await rpc('tools/list', {}, 2);
    const names = list.result.tools.map((t) => t.name);
    for (const requiredTool of [
      'hub_get_quota',
      'hub_list_projects',
      'hub_list_sessions',
      'hub_dispatch',
      'hub_save_artifact',
      'hub_read_artifact',
      'hub_search_artifacts',
      'hub_workflow_create',
      'hub_workflow_run_review',
      'hub_workflow_submit_revision',
      'hub_workflow_status',
      'hub_list_inbox',
      'hub_complete_inbox_run',
    ]) {
      assert.ok(names.includes(requiredTool), `Missing MCP tool: ${requiredTool}`);
    }
  });

  it('returns quota report via hub_get_quota and lists projects/sessions', async () => {
    const quotaRes = await rpc('tools/call', { name: 'hub_get_quota', arguments: {} });
    assert.equal(quotaRes.result.isError, false);
    const quotaData = JSON.parse(quotaRes.result.content[0].text);
    assert.equal(quotaData.advisory.level, 'warning');
    assert.equal(quotaData.advisory.recommendedExecutor, 'agy');

    const projRes = await rpc('tools/call', { name: 'hub_list_projects', arguments: {} });
    const projData = JSON.parse(projRes.result.content[0].text);
    assert.equal(projData.projects.length, 1);

    const sessRes = await rpc('tools/call', {
      name: 'hub_list_sessions',
      arguments: { agent: 'codex' },
    });
    const sessData = JSON.parse(sessRes.result.content[0].text);
    assert.equal(sessData.sessions[0].sessionId, 'codex-sess-1');
  });

  it('saves, reads, and searches shared artifacts', async () => {
    const saved = await rpc('tools/call', {
      name: 'hub_save_artifact',
      arguments: {
        projectPath: 'C:\\Example\\Projects\\AgentsManager',
        authorAgent: 'agy',
        kind: 'plan',
        title: 'Shared Cache Spec',
        content: 'Store artifacts in SQLite with keyword search.',
        tags: ['sqlite', 'cache'],
      },
    });
    const savedData = JSON.parse(saved.result.content[0].text);
    assert.ok(savedData.artifact.id);

    const read = await rpc('tools/call', {
      name: 'hub_read_artifact',
      arguments: { id: savedData.artifact.id },
    });
    const readData = JSON.parse(read.result.content[0].text);
    assert.equal(readData.artifact.content, 'Store artifacts in SQLite with keyword search.');

    const search = await rpc('tools/call', {
      name: 'hub_search_artifacts',
      arguments: { query: 'SQLite' },
    });
    const searchData = JSON.parse(search.result.content[0].text);
    assert.equal(searchData.artifacts.length, 1);
  });

  it('finds a named session and returns a compact dispatch result in one MCP call', async () => {
    const reply = await rpc('tools/call', { name: 'hub_dispatch', arguments: {
      agent: 'codex', projectPath: 'C:\\Example\\Projects\\AgentsManager', sessionTitle: 'Recent session',
      compact: true, prompt: 'Give a short answer',
    } });
    assert.equal(reply.result.isError, false);
    const data = JSON.parse(reply.result.content[0].text);
    assert.equal(data.sessionId, 'codex-sess-1');
    assert.equal(data.status, 'succeeded');
    assert.equal(data.outputText, 'Codex response (ask/read-only)');
    assert.ok(data.artifactId);
    assert.equal(data.run, undefined);
  });

  it('reports a failed dispatch as an MCP tool error and preserves its run status', async () => {
    handler = createMcpHandler({ ...handlerOptions, dispatchTurn: async () => ({
      run: { id: 'run_fixture', status: 'failed', errorMessage: 'Harness unavailable' }, artifact: null,
    }) });
    for (const compact of [false, true]) {
      const reply = await rpc('tools/call', { name: 'hub_dispatch', arguments: {
        agent: 'deepseek', compact, prompt: 'Give a short answer',
      } });
      assert.equal(reply.result.isError, true);
      const run = compact ? reply.result.structuredContent : reply.result.structuredContent.run;
      assert.equal(run.status, 'failed');
      assert.equal(run.errorMessage, 'Harness unavailable');
    }
  });

  it('dispatches to codex, saves artifact automatically, and enforces recursion depth < 3', async () => {
    const okDispatch = await rpc('tools/call', {
      name: 'hub_dispatch',
      arguments: {
        agent: 'codex',
        projectPath: 'C:\\Example\\Projects\\AgentsManager',
        mode: 'review',
        sandbox: 'workspace-write',
        prompt: 'Check security boundaries',
        depth: 1,
      },
    });
    assert.equal(okDispatch.result.isError, false);
    const dispatchData = JSON.parse(okDispatch.result.content[0].text);
    assert.equal(dispatchData.run.status, 'succeeded');
    assert.equal(dispatchData.run.sandbox, 'read-only');
    assert.ok(dispatchData.artifact.id);
    assert.equal(codexCalls.length, 1);
    assert.equal(codexCalls[0].sandbox, 'read-only');

    // Direct depth >= 3 rejected
    const blockedDirect = await rpc('tools/call', {
      name: 'hub_dispatch',
      arguments: {
        agent: 'codex',
        projectPath: 'C:\\Example\\Projects\\AgentsManager',
        prompt: 'Too deep',
        depth: 3,
      },
    });
    assert.equal(blockedDirect.result.isError, true);
    assert.match(blockedDirect.result.content[0].text, /depth/i);
    assert.equal(codexCalls.length, 1);

    // Parent run at depth 2 -> child effective depth 3 rejected
    const depth2Run = repo.createRun({
      agent: 'agy',
      projectPath: 'C:\\Example\\Projects\\AgentsManager',
      prompt: 'Parent depth 2',
      depth: 2,
    });
    const blockedByParent = await rpc('tools/call', {
      name: 'hub_dispatch',
      arguments: {
        agent: 'codex',
        projectPath: 'C:\\Example\\Projects\\AgentsManager',
        prompt: 'Child of depth 2',
        parentRunId: depth2Run.id,
      },
    });
    assert.equal(blockedByParent.result.isError, true);
    assert.match(blockedByParent.result.content[0].text, /depth/i);
    assert.equal(codexCalls.length, 1);
  });

  it('associates a managed MCP dispatch with its parent and retains the read-only sandbox', async () => {
    const parent = repo.createRun({
      agent: 'agy', prompt: 'Delegate review', status: 'running', depth: 1, sandbox: 'read-only',
    });
    handler = createMcpHandler({ ...handlerOptions, mcpParentRunId: parent.id });

    const result = await rpc('tools/call', {
      name: 'hub_dispatch',
      arguments: { agent: 'codex', mode: 'execute', sandbox: 'danger-full-access', depth: 0, prompt: 'Inspect' },
    });
    assert.equal(result.result.isError, false);
    const { run } = JSON.parse(result.result.content[0].text);
    assert.equal(run.parentRunId, parent.id);
    assert.equal(run.sandbox, 'read-only');
    assert.equal(run.depth, 2);
  });

  it('orchestrates workflows and AGY inbox claim/complete via MCP tools', async () => {
    const created = await rpc('tools/call', {
      name: 'hub_workflow_create',
      arguments: {
        projectPath: 'C:\\Example\\Projects\\AgentsManager',
        title: 'MCP Workflow',
        planContent: 'Step 1: design\nStep 2: verify',
      },
    });
    const wfId = JSON.parse(created.result.content[0].text).workflow.id;

    const reviewed = await rpc('tools/call', {
      name: 'hub_workflow_run_review',
      arguments: { workflowId: wfId },
    });
    assert.equal(JSON.parse(reviewed.result.content[0].text).workflow.status, 'revising');

    const revised = await rpc('tools/call', {
      name: 'hub_workflow_submit_revision',
      arguments: { workflowId: wfId, revisedContent: 'Updated step 1 & 2 with tests' },
    });
    const revData = JSON.parse(revised.result.content[0].text);
    assert.equal(revData.workflow.status, 'awaiting_approval');
    assert.equal(revData.quotaReport.advisory.recommendedExecutor, 'agy');

    const statusRes = await rpc('tools/call', {
      name: 'hub_workflow_status',
      arguments: { workflowId: wfId },
    });
    assert.equal(JSON.parse(statusRes.result.content[0].text).workflow.id, wfId);

    // Approve for AGY -> queues inbox_pending
    await workflowService.approveAndExecute(wfId, { executor: 'agy', note: 'Run via AGY' });

    const inboxRes = await rpc('tools/call', { name: 'hub_list_inbox', arguments: {} });
    const inboxData = JSON.parse(inboxRes.result.content[0].text);
    assert.equal(inboxData.runs.length, 1);
    const inboxRunId = inboxData.runs[0].id;

    const completeRes = await rpc('tools/call', {
      name: 'hub_complete_inbox_run',
      arguments: {
        runId: inboxRunId,
        sessionId: 'agy-conv-77',
        outputText: 'AGY finished work cleanly.',
      },
    });
    const completeData = JSON.parse(completeRes.result.content[0].text);
    assert.equal(completeData.run.status, 'succeeded');
    assert.equal(completeData.workflowSync.workflow.status, 'completed');
  });

  it('schedules single dispatches and orchestrates multi-task plans via MCP tools', async () => {
    const list = await rpc('tools/list', {}, 20);
    const names = list.result.tools.map((t) => t.name);
    for (const toolName of [
      'hub_schedule_dispatch',
      'hub_list_schedules',
      'hub_cancel_schedule',
      'hub_plan_create',
      'hub_plan_status',
      'hub_plan_control',
    ]) {
      assert.ok(names.includes(toolName), `Missing MCP tool ${toolName}`);
    }

    const schedRes = await rpc('tools/call', {
      name: 'hub_schedule_dispatch',
      arguments: {
        label: '定时审阅',
        agent: 'codex',
        projectPath: 'C:\\Example\\Projects\\AgentsManager',
        model: 'gpt-6.2-sol',
        prompt: 'Check quota later',
        triggerType: 'at_time',
        runAt: '2026-12-14T20:00:00.000Z',
        onQuotaShortage: 'auto_fallback',
        fallback: { agent: 'agy', model: 'gemini-4-pro' },
      },
    }, 21);
    assert.equal(schedRes.result.isError, false);
    const schedJob = JSON.parse(schedRes.result.content[0].text).job;
    assert.equal(schedJob.status, 'scheduled');

    const listed = await rpc('tools/call', { name: 'hub_list_schedules', arguments: {} }, 22);
    assert.equal(JSON.parse(listed.result.content[0].text).jobs.length, 1);

    const cancelled = await rpc('tools/call', {
      name: 'hub_cancel_schedule',
      arguments: { jobId: schedJob.id },
    }, 23);
    assert.equal(JSON.parse(cancelled.result.content[0].text).job.status, 'cancelled');

    const planCreated = await rpc('tools/call', {
      name: 'hub_plan_create',
      arguments: {
        title: 'MCP 写入的多步计划',
        goal: '验证 MCP 一键编排',
        specSummary: 'Spec 摘要',
        defaultProjectPath: 'C:\\Example\\Projects\\AgentsManager',
        tasks: [
          { title: '步骤 1', prompt: '执行第一步', agent: 'codex', model: 'gpt-6.2-sol' },
          { title: '步骤 2', prompt: '执行第二步', agent: 'agy', sessionId: '@from:prev' },
        ],
      },
    }, 24);
    assert.equal(planCreated.result.isError, false);
    const planPayload = JSON.parse(planCreated.result.content[0].text);
    assert.equal(planPayload.tasks.length, 2);

    const started = await rpc('tools/call', {
      name: 'hub_plan_control',
      arguments: { planId: planPayload.plan.id, action: 'start' },
    }, 25);
    assert.equal(JSON.parse(started.result.content[0].text).plan.status, 'running');

    const status = await rpc('tools/call', {
      name: 'hub_plan_status',
      arguments: { planId: planPayload.plan.id },
    }, 26);
    assert.equal(JSON.parse(status.result.content[0].text).plan.id, planPayload.plan.id);
  });
});
