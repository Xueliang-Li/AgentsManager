'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { openDatabase } = require('../src/store/db');
const { createRepository } = require('../src/store/repository');

describe('SQLite store & repository', () => {
  let db;
  let repo;

  beforeEach(() => {
    db = openDatabase(':memory:');
    repo = createRepository(db);
  });

  afterEach(() => {
    if (db) db.close();
  });

  it('upserts and deduplicates projects by normalized path', () => {
    const first = repo.upsertProject({
      name: 'AgentsManager',
      path: 'C:\\Example\\Projects\\AgentsManager\\',
      source: 'manual',
    });
    assert.ok(first.id);
    assert.equal(first.name, 'AgentsManager');
    assert.equal(first.path, 'C:\\Example\\Projects\\AgentsManager');
    assert.equal(first.source, 'manual');

    const second = repo.upsertProject({
      path: 'c:\\example\\projects\\agentsmanager',
      source: 'discovered',
    });
    assert.equal(second.id, first.id);
    assert.equal(second.source, 'manual');

    const projects = repo.listProjects();
    assert.equal(projects.length, 1);
  });

  it('prunes stale discovered projects while keeping manual projects intact', () => {
    repo.upsertProject({ name: 'ManualProj', path: 'D:\\Manual\\Proj', source: 'manual' });
    repo.upsertProject({ name: 'DemoLab', path: 'C:\\Example\\Research\\DemoLab', source: 'discovered' });
    repo.upsertProject({
      name: 'Sample Experiment',
      path: 'C:\\Example\\Research\\Notes\\Sample Experiment',
      source: 'discovered',
    });

    repo.pruneStaleDiscoveredProjects(['C:\\Example\\Research\\DemoLab']);
    const remaining = repo.listProjects().map((p) => p.name);
    assert.ok(remaining.includes('ManualProj'));
    assert.ok(remaining.includes('DemoLab'));
    assert.ok(!remaining.includes('Sample Experiment'));
  });

  it('creates, updates, retrieves, and filters runs through lifecycle', () => {
    const run = repo.createRun({
      agent: 'codex',
      projectPath: 'C:\\Example\\Projects\\AgentsManager',
      mode: 'review',
      sandbox: 'read-only',
      prompt: 'Review this plan',
      depth: 1,
      meta: { trigger: 'workflow' },
    });

    assert.ok(run.id);
    assert.equal(run.status, 'queued');
    assert.equal(run.depth, 1);
    assert.deepEqual(run.meta, { trigger: 'workflow' });

    const updated = repo.updateRun(run.id, {
      status: 'succeeded',
      sessionId: 'sess-123',
      outputText: 'LGTM with 2 suggestions',
      finishedAt: '2026-12-10T07:00:00.000Z',
    });
    assert.equal(updated.status, 'succeeded');
    assert.equal(updated.sessionId, 'sess-123');
    assert.equal(updated.outputText, 'LGTM with 2 suggestions');

    const fetched = repo.getRun(run.id);
    assert.equal(fetched.sessionId, 'sess-123');

    repo.createRun({
      agent: 'agy',
      projectPath: 'C:\\Example\\Projects\\Other',
      mode: 'ask',
      sandbox: 'read-only',
      prompt: 'Queued for AGY',
      status: 'inbox_pending',
    });

    const codexRuns = repo.listRuns({ agent: 'codex' });
    assert.equal(codexRuns.length, 1);
    assert.equal(codexRuns[0].id, run.id);

    const inboxRuns = repo.listRuns({ agent: 'agy', status: 'inbox_pending' });
    assert.equal(inboxRuns.length, 1);
  });

  it('saves, reads, and searches artifacts by project, kind, author, and keyword', () => {
    const plan = repo.saveArtifact({
      projectPath: 'C:\\Example\\Projects\\AgentsManager',
      authorAgent: 'agy',
      kind: 'plan',
      title: 'Implement Quota Hub',
      content: 'Step 1: SQLite schema. Step 2: Codex JSONL parser.',
      tags: ['architecture', 'quota'],
    });

    const review = repo.saveArtifact({
      projectPath: 'C:\\Example\\Projects\\AgentsManager',
      authorAgent: 'codex',
      kind: 'review',
      title: 'Codex Plan Review',
      content: 'Make sure huge JSONL logs use tail slicing to avoid OOM.',
      tags: ['review', 'performance'],
    });

    const loaded = repo.getArtifact(plan.id);
    assert.equal(loaded.title, 'Implement Quota Hub');
    assert.deepEqual(loaded.tags, ['architecture', 'quota']);

    const byKeyword = repo.searchArtifacts({ query: 'tail slicing' });
    assert.equal(byKeyword.length, 1);
    assert.equal(byKeyword[0].id, review.id);

    const byKindAndAuthor = repo.searchArtifacts({
      projectPath: 'C:\\Example\\Projects\\AgentsManager',
      kind: 'plan',
      authorAgent: 'agy',
    });
    assert.equal(byKindAndAuthor.length, 1);
    assert.equal(byKindAndAuthor[0].id, plan.id);
  });

  it('creates, updates, and lists workflows', () => {
    const plan = repo.saveArtifact({
      projectPath: 'C:\\Example\\Projects\\AgentsManager',
      authorAgent: 'agy',
      kind: 'plan',
      title: 'Initial Plan',
      content: 'Plan content',
    });

    const wf = repo.createWorkflow({
      projectPath: 'C:\\Example\\Projects\\AgentsManager',
      title: 'Build AgentsManager',
      planArtifactId: plan.id,
    });

    assert.equal(wf.status, 'drafting');
    assert.equal(wf.planArtifactId, plan.id);

    const updated = repo.updateWorkflow(wf.id, {
      status: 'awaiting_approval',
      recommendedExecutor: 'agy',
      approvalNote: 'Codex low on quota',
    });
    assert.equal(updated.status, 'awaiting_approval');
    assert.equal(updated.recommendedExecutor, 'agy');

    const fetched = repo.getWorkflow(wf.id);
    assert.equal(fetched.approvalNote, 'Codex low on quota');

    const list = repo.listWorkflows({ status: 'awaiting_approval' });
    assert.equal(list.length, 1);
    assert.equal(list[0].id, wf.id);
  });

  it('returns default quota settings and persists updates', () => {
    const defaults = repo.getQuotaSettings('codex');
    assert.equal(defaults.agent, 'codex');
    assert.equal(defaults.warnThresholdPct, 15);
    assert.equal(defaults.manualOverride, null);

    const updated = repo.updateQuotaSettings('codex', {
      fiveHourLimit: 120,
      weeklyLimit: 1000,
      warnThresholdPct: 20,
      manualOverride: {
        fiveHourRemainingPct: 12,
        weeklyRemainingPct: 45,
      },
    });
    assert.equal(updated.fiveHourLimit, 120);
    assert.equal(updated.weeklyLimit, 1000);
    assert.equal(updated.warnThresholdPct, 20);
    assert.deepEqual(updated.manualOverride, {
      fiveHourRemainingPct: 12,
      weeklyRemainingPct: 45,
    });

    const reloaded = repo.getQuotaSettings('codex');
    assert.equal(reloaded.warnThresholdPct, 20);
    assert.equal(reloaded.fiveHourLimit, 120);
  });

  it('does not overwrite a custom renamed discovered project name with a default folder basename', () => {
    const first = repo.upsertProject({
      name: '其他',
      path: 'C:\\Example\\Projects\\Codex',
      source: 'discovered',
    });
    assert.equal(first.name, '其他');

    const second = repo.upsertProject({
      name: 'Codex',
      path: 'C:\\Example\\Projects\\Codex',
      source: 'discovered',
    });
    assert.equal(second.name, '其他');
  });
});
