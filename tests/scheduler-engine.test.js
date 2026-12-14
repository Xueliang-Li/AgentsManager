'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { openDatabase } = require('../src/store/db');
const { createPlanScheduleRepo } = require('../src/store/plan-schedule-repo');
const { createSchedulerEngine } = require('../src/scheduler/scheduler-engine');

describe('scheduler-engine', () => {
  let db;
  let store;

  beforeEach(() => {
    db = openDatabase(':memory:');
    store = createPlanScheduleRepo(db);
  });

  afterEach(() => {
    db.close();
  });

  it('waits until runAt for at_time jobs and dispatches exactly once when time arrives', async () => {
    let now = Date.parse('2026-12-14T10:00:00.000Z');
    const dispatches = [];
    const engine = createSchedulerEngine({
      planScheduleRepo: store,
      nowFn: () => now,
      getQuotaReport: async () => ({
        thresholdPct: 15,
        codex: { fiveHour: { remainingPct: 80 }, weekly: { remainingPct: 90 } },
      }),
      dispatchTurn: async (params) => {
        dispatches.push(params);
        return {
          run: { id: 'run_1', status: 'succeeded', sessionId: 'sess_new', outputText: 'Done!' },
        };
      },
    });

    const job = engine.scheduleJob({
      label: '午后提问',
      agent: 'codex',
      projectPath: 'C:\\Example\\Projects\\AgentsManager',
      model: 'gpt-6.2-sol',
      reasoningEffort: 'high',
      prompt: 'Run check at 10:30',
      triggerType: 'at_time',
      runAt: '2026-12-14T10:30:00.000Z',
    });

    await engine.tick();
    assert.equal(dispatches.length, 0);
    assert.equal(store.getScheduledJob(job.id).status, 'scheduled');

    // Advance clock to 10:30:05
    now = Date.parse('2026-12-14T10:30:05.000Z');
    await engine.tick();
    await engine.tick(); // second tick must not double-dispatch

    assert.equal(dispatches.length, 1);
    assert.equal(dispatches[0].agent, 'codex');
    assert.equal(dispatches[0].model, 'gpt-6.2-sol');
    const done = store.getScheduledJob(job.id);
    assert.equal(done.status, 'succeeded');
    assert.equal(done.activeRunId, 'run_1');
    assert.equal(done.resolvedSessionId, 'sess_new');
  });

  it('waits for 5h quota reset on quota_ready and fires automatically after resetAt passes', async () => {
    let now = Date.parse('2026-12-14T10:00:00.000Z');
    const dispatches = [];
    const engine = createSchedulerEngine({
      planScheduleRepo: store,
      nowFn: () => now,
      getQuotaReport: async () => ({
        thresholdPct: 15,
        codex: {
          fiveHour: { remainingPct: 0, resetAt: '2026-12-14T11:00:00.000Z' },
          weekly: { remainingPct: 70 },
        },
      }),
      dispatchTurn: async (params) => {
        dispatches.push(params);
        return { run: { id: 'run_after_reset', status: 'succeeded', sessionId: 's2', outputText: 'ok' } };
      },
    });

    const job = engine.scheduleJob({
      agent: 'codex',
      projectPath: 'C:\\Example\\Projects\\AgentsManager',
      prompt: 'Wait for 5h reset',
      triggerType: 'quota_ready',
      onQuotaShortage: 'wait_quota',
    });

    await engine.tick();
    assert.equal(dispatches.length, 0);
    const waiting = store.getScheduledJob(job.id);
    assert.equal(waiting.status, 'waiting_quota');
    assert.equal(waiting.nextCheckAt, '2026-12-14T11:00:15.000Z');

    // Advance clock past resetAt
    now = Date.parse('2026-12-14T11:00:20.000Z');
    await engine.tick();
    assert.equal(dispatches.length, 1);
    assert.equal(store.getScheduledJob(job.id).status, 'succeeded');
  });

  it('auto-switches to pre-authorized fallback agent/model when primary quota is low', async () => {
    const now = Date.parse('2026-12-14T10:00:00.000Z');
    const dispatches = [];
    const engine = createSchedulerEngine({
      planScheduleRepo: store,
      nowFn: () => now,
      getQuotaReport: async () => ({
        thresholdPct: 15,
        codex: { fiveHour: { remainingPct: 3, resetAt: '2026-12-14T13:00:00.000Z' }, weekly: { remainingPct: 50 } },
        deepseek: { status: 'available', funded: true, balances: [{ currency: 'CNY', totalBalance: '25.00' }] },
      }),
      dispatchTurn: async (params) => {
        dispatches.push(params);
        return { run: { id: 'run_fb', status: 'succeeded', sessionId: 'ds_1', outputText: 'fallback ok' } };
      },
    });

    const job = engine.scheduleJob({
      agent: 'codex',
      model: 'gpt-6.2-sol',
      projectPath: 'C:\\Example\\Projects\\AgentsManager',
      prompt: 'Implement task',
      triggerType: 'quota_ready',
      onQuotaShortage: 'auto_fallback',
      fallback: { agent: 'deepseek', model: 'deepseek-v4-pro' },
    });

    await engine.tick();
    assert.equal(dispatches.length, 1);
    assert.equal(dispatches[0].agent, 'deepseek');
    assert.equal(dispatches[0].model, 'deepseek-v4-pro');
    const finished = store.getScheduledJob(job.id);
    assert.equal(finished.status, 'succeeded');
    assert.equal(finished.usedFallback, true);
  });

  it('pauses on pause_confirm and runs fallback only after explicit confirmJob', async () => {
    const now = Date.parse('2026-12-14T10:00:00.000Z');
    const dispatches = [];
    const engine = createSchedulerEngine({
      planScheduleRepo: store,
      nowFn: () => now,
      getQuotaReport: async () => ({
        thresholdPct: 15,
        codex: { fiveHour: { remainingPct: 5, resetAt: '2026-12-14T13:00:00.000Z' }, weekly: { remainingPct: 50 } },
        agy: { fiveHour: { remainingPct: 90 }, weekly: { remainingPct: 90 } },
      }),
      dispatchTurn: async (params) => {
        dispatches.push(params);
        return { run: { id: 'run_conf', status: 'succeeded', sessionId: 'agy_9', outputText: 'confirmed' } };
      },
    });

    const job = engine.scheduleJob({
      agent: 'codex',
      model: 'gpt-6.2-sol',
      projectPath: 'C:\\Example\\Projects\\AgentsManager',
      prompt: 'Ask confirmation first',
      triggerType: 'quota_ready',
      onQuotaShortage: 'pause_confirm',
      fallback: { agent: 'agy', model: 'gemini-4-pro' },
    });

    await engine.tick();
    assert.equal(dispatches.length, 0);
    assert.equal(store.getScheduledJob(job.id).status, 'awaiting_confirm');

    await engine.confirmJob(job.id, { action: 'use_fallback' });
    assert.equal(dispatches.length, 1);
    assert.equal(dispatches[0].agent, 'agy');
    assert.equal(store.getScheduledJob(job.id).status, 'succeeded');
    assert.equal(store.getScheduledJob(job.id).usedFallback, true);
  });

  it('handles runtime 429 rate-limit failure by falling back immediately or waiting for quota with retry cap', async () => {
    let now = Date.parse('2026-12-14T10:00:00.000Z');
    const dispatches = [];
    const engine = createSchedulerEngine({
      planScheduleRepo: store,
      nowFn: () => now,
      getQuotaReport: async () => ({
        thresholdPct: 15,
        codex: { fiveHour: { remainingPct: 50 }, weekly: { remainingPct: 80 } },
        agy: { fiveHour: { remainingPct: 80 }, weekly: { remainingPct: 80 } },
      }),
      dispatchTurn: async (params) => {
        dispatches.push(params);
        if (params.agent === 'codex') {
          return {
            run: {
              id: `run_err_${dispatches.length}`,
              status: 'failed',
              errorMessage: 'HTTP 429 usage limit reached, try again at 2026-12-14T11:30:00Z',
            },
          };
        }
        return {
          run: { id: 'run_fb_ok', status: 'succeeded', sessionId: 'agy_fb', outputText: 'Recovered on fallback' },
        };
      },
    });

    const job = engine.scheduleJob({
      agent: 'codex',
      model: 'gpt-6.2-sol',
      projectPath: 'C:\\Example\\Projects\\AgentsManager',
      prompt: 'Recover from 429',
      triggerType: 'quota_ready',
      onQuotaShortage: 'auto_fallback',
      fallback: { agent: 'agy', model: 'gemini-4-pro' },
    });

    await engine.tick();
    assert.equal(dispatches.length, 2);
    assert.equal(dispatches[0].agent, 'codex');
    assert.equal(dispatches[1].agent, 'agy');
    const finalJob = store.getScheduledJob(job.id);
    assert.equal(finalJob.status, 'succeeded');
    assert.equal(finalJob.usedFallback, true);
    assert.equal(finalJob.retryCount, 1);
  });

  it('recovers interrupted running jobs on startup without silently re-running them', () => {
    const stale = store.createScheduledJob({
      agent: 'codex',
      prompt: 'Was running before crash',
      status: 'running',
    });

    const engine = createSchedulerEngine({
      planScheduleRepo: store,
      getQuotaReport: async () => ({}),
      dispatchTurn: async () => ({ run: { id: 'never', status: 'succeeded' } }),
      pollIntervalMs: 60000,
    });
    engine.recoverInterrupted();

    const recovered = store.getScheduledJob(stale.id);
    assert.equal(recovered.status, 'failed');
    assert.match(recovered.waitReason, /重启|中断/);
  });
});
