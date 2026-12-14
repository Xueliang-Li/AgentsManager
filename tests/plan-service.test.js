'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { openDatabase } = require('../src/store/db');
const { createPlanScheduleRepo } = require('../src/store/plan-schedule-repo');
const { createSchedulerEngine } = require('../src/scheduler/scheduler-engine');
const { createPlanService } = require('../src/plans/plan-service');

describe('plan-service', () => {
  let db;
  let store;

  beforeEach(() => {
    db = openDatabase(':memory:');
    store = createPlanScheduleRepo(db);
  });

  afterEach(() => {
    db.close();
  });

  it('chains sequential tasks by default, injects upstream output summary, and resolves @from: sessionId', async () => {
    const dispatches = [];
    const engine = createSchedulerEngine({
      planScheduleRepo: store,
      getQuotaReport: async () => ({
        thresholdPct: 15,
        codex: { fiveHour: { remainingPct: 90 }, weekly: { remainingPct: 90 } },
        agy: { fiveHour: { remainingPct: 90 }, weekly: { remainingPct: 90 } },
      }),
      dispatchTurn: async (params) => {
        dispatches.push(params);
        if (dispatches.length === 1) {
          return {
            run: {
              id: 'run_t1',
              status: 'succeeded',
              sessionId: 'codex-thread-alpha',
              outputText: 'Step 1 created schema and passed tests.',
            },
          };
        }
        return {
          run: {
            id: 'run_t2',
            status: 'succeeded',
            sessionId: params.sessionId || 'codex-thread-alpha',
            outputText: 'Step 2 wired UI on top of schema.',
          },
        };
      },
    });

    const planService = createPlanService({
      planScheduleRepo: store,
      schedulerEngine: engine,
      getQuotaReport: async () => ({ thresholdPct: 15 }),
    });
    engine.setPlanTicker((ctx) => planService.tickPlans(ctx));

    const { plan, tasks } = planService.createPlan({
      title: '完整功能上线计划',
      goal: '实现定时发送和计划编排',
      specSummary: '使用 SQLite 持久化三张表',
      defaultProjectPath: 'C:\\Example\\Projects\\AgentsManager',
      tasks: [
        {
          title: '实现数据层',
          prompt: '实现数据库表与仓储层',
          agent: 'codex',
          model: 'gpt-6.2-sol',
        },
        {
          title: '同会话继续做测试与 UI',
          prompt: '在刚才的会话继续实现前端页面',
          agent: 'codex',
          model: 'gpt-6.2-sol',
          sessionId: '@from:prev',
        },
      ],
    });

    assert.equal(tasks.length, 2);
    assert.deepEqual(tasks[0].dependsOn, []);
    assert.deepEqual(tasks[1].dependsOn, [tasks[0].id]);
    assert.equal(tasks[1].sessionId, `@from:${tasks[0].id}`);

    planService.startPlan(plan.id);
    await engine.tick(); // runs task 1
    assert.equal(dispatches.length, 1);
    assert.equal(store.getPlanTask(tasks[0].id).status, 'succeeded');
    assert.equal(store.getPlanTask(tasks[0].id).resolvedSessionId, 'codex-thread-alpha');

    await engine.tick(); // runs task 2 with resolved sessionId & upstream summary
    assert.equal(dispatches.length, 2);
    assert.equal(dispatches[1].sessionId, 'codex-thread-alpha');
    assert.match(dispatches[1].prompt, /Step 1 created schema and passed tests/);
    assert.match(dispatches[1].prompt, /实现定时发送和计划编排/);

    const finalPlan = store.getPlan(plan.id);
    assert.equal(finalPlan.status, 'completed');
  });

  it('rejects circular dependencies in DAG validation', () => {
    const engine = createSchedulerEngine({
      planScheduleRepo: store,
      getQuotaReport: async () => ({}),
      dispatchTurn: async () => ({ run: { id: 'r', status: 'succeeded' } }),
    });
    const planService = createPlanService({
      planScheduleRepo: store,
      schedulerEngine: engine,
      getQuotaReport: async () => ({}),
    });

    assert.throws(() => {
      planService.createPlan({
        title: '循环依赖测试',
        tasks: [
          { id: 'tA', title: 'A', prompt: 'Do A', agent: 'codex', dependsOn: ['tB'] },
          { id: 'tB', title: 'B', prompt: 'Do B', agent: 'agy', dependsOn: ['tA'] },
        ],
      });
    }, /循环依赖|cycle/i);
  });

  it('supports independent parallel tasks, per-task quota fallback, and task skip/retry controls', async () => {
    let now = Date.parse('2026-12-14T10:00:00.000Z');
    const dispatches = [];
    let failSecond = true;

    const engine = createSchedulerEngine({
      planScheduleRepo: store,
      nowFn: () => now,
      getQuotaReport: async () => ({
        thresholdPct: 15,
        codex: { fiveHour: { remainingPct: 4, resetAt: '2026-12-14T12:00:00.000Z' }, weekly: { remainingPct: 80 } },
        agy: { fiveHour: { remainingPct: 90 }, weekly: { remainingPct: 90 } },
        deepseek: { status: 'available', funded: true, balances: [{ currency: 'CNY', totalBalance: '30.00' }] },
      }),
      dispatchTurn: async (params) => {
        dispatches.push(params);
        if (params.prompt.includes('Task B') && failSecond) {
          return { run: { id: 'run_fail', status: 'failed', errorMessage: 'Unit test failed' } };
        }
        return {
          run: { id: `run_${dispatches.length}`, status: 'succeeded', sessionId: `s_${dispatches.length}`, outputText: 'OK' },
        };
      },
    });

    const planService = createPlanService({
      planScheduleRepo: store,
      schedulerEngine: engine,
      getQuotaReport: async () => ({ thresholdPct: 15 }),
    });
    engine.setPlanTicker((ctx) => planService.tickPlans(ctx));

    const { plan, tasks } = planService.createPlan({
      title: '三端协同并行计划',
      defaultProjectPath: 'C:\\Example\\Projects\\AgentsManager',
      tasks: [
        {
          title: 'Task A (Codex 缺额度切 DeepSeek)',
          prompt: 'Run Task A',
          agent: 'codex',
          model: 'gpt-6.2-sol',
          dependsOn: [],
          onQuotaShortage: 'auto_fallback',
          fallback: { agent: 'deepseek', model: 'deepseek-v4-pro' },
        },
        {
          title: 'Task B (独立并行 AGY)',
          prompt: 'Run Task B',
          agent: 'agy',
          model: 'gemini-4-pro',
          dependsOn: [],
        },
        {
          title: 'Task C (依赖 A 和 B)',
          prompt: 'Run Task C',
          agent: 'deepseek',
          model: 'deepseek-flash',
          dependsOn: [1, 2],
        },
      ],
    });

    planService.startPlan(plan.id);
    await engine.tick();

    // Task A auto-fell back to DeepSeek and succeeded; Task B failed; Task C waits on B
    assert.equal(store.getPlanTask(tasks[0].id).status, 'succeeded');
    assert.equal(store.getPlanTask(tasks[0].id).usedFallback, true);
    assert.equal(dispatches[0].agent, 'deepseek');
    assert.equal(store.getPlanTask(tasks[1].id).status, 'failed');
    assert.equal(store.getPlanTask(tasks[2].id).status, 'waiting_deps');
    assert.equal(store.getPlan(plan.id).status, 'failed');

    // Retry Task B now that it succeeds -> plan resumes and completes Task C
    failSecond = false;
    await planService.controlTask(plan.id, tasks[1].id, { action: 'retry' });
    await engine.tick(); // executes Task B
    await engine.tick(); // executes Task C

    assert.equal(store.getPlanTask(tasks[1].id).status, 'succeeded');
    assert.equal(store.getPlanTask(tasks[2].id).status, 'succeeded');
    assert.equal(store.getPlan(plan.id).status, 'completed');
  });
});
