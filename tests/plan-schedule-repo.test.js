'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { openDatabase } = require('../src/store/db');
const { createPlanScheduleRepo } = require('../src/store/plan-schedule-repo');

describe('plan-schedule-repo', () => {
  let db;
  let store;

  beforeEach(() => {
    db = openDatabase(':memory:');
    store = createPlanScheduleRepo(db);
  });

  afterEach(() => {
    db.close();
  });

  it('creates, updates, retrieves, and filters scheduled_jobs with fallback JSON', () => {
    const job = store.createScheduledJob({
      label: '等 Codex 5h 恢复后审阅代码',
      agent: 'codex',
      projectPath: 'C:\\Example\\Projects\\AgentsManager',
      sessionId: 'sess-01',
      model: 'gpt-6.2-sol',
      reasoningEffort: 'xhigh',
      mode: 'review',
      sandbox: 'read-only',
      fastMode: true,
      prompt: 'Review scheduler changes',
      triggerType: 'time_and_quota',
      runAt: '2026-12-14T18:30:00.000Z',
      minRemainingPct: 20,
      onQuotaShortage: 'auto_fallback',
      fallback: {
        agent: 'agy',
        model: 'gemini-4-pro',
        projectPath: 'C:\\Example\\Projects\\AgentsManager',
      },
      status: 'scheduled',
    });

    assert.match(job.id, /^sched_/);
    assert.equal(job.agent, 'codex');
    assert.equal(job.fastMode, true);
    assert.equal(job.minRemainingPct, 20);
    assert.equal(job.onQuotaShortage, 'auto_fallback');
    assert.deepEqual(job.fallback, {
      agent: 'agy',
      model: 'gemini-4-pro',
      projectPath: 'C:\\Example\\Projects\\AgentsManager',
    });

    const updated = store.updateScheduledJob(job.id, {
      status: 'waiting_quota',
      waitReason: 'Codex 5h 剩余 3%',
      nextCheckAt: '2026-12-14T19:00:00.000Z',
      usedFallback: false,
      retryCount: 1,
    });
    assert.equal(updated.status, 'waiting_quota');
    assert.equal(updated.waitReason, 'Codex 5h 剩余 3%');
    assert.equal(updated.retryCount, 1);

    const listed = store.listScheduledJobs({ status: 'waiting_quota', agent: 'codex' });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, job.id);
  });

  it('creates plans with ordered plan_tasks, persists dependsOn/fallback, and replaces draft tasks cleanly', () => {
    const { plan, tasks } = store.createPlan(
      {
        title: '定时调度模块开发计划',
        goal: '上线单对话定时和 Plan 编排',
        specSummary: '方案 A：三表 + SchedulerEngine + PlanService',
        defaultProjectPath: 'C:\\Example\\Projects\\AgentsManager',
      },
      [
        {
          id: 'ptask_step1',
          seq: 1,
          title: '后端数据层',
          prompt: '实现 SQLite 表与仓储',
          agent: 'codex',
          model: 'gpt-6.2-sol',
          reasoningEffort: 'high',
          mode: 'execute',
          sandbox: 'workspace-write',
          dependsOn: [],
          triggerType: 'immediate',
          onQuotaShortage: 'auto_fallback',
          fallback: { agent: 'deepseek', model: 'deepseek-v4-pro' },
        },
        {
          id: 'ptask_step2',
          seq: 2,
          title: '前端界面与复测',
          prompt: '实现 Web 控制台并复核',
          agent: 'agy',
          model: 'gemini-4-pro',
          sessionId: '@from:ptask_step1',
          dependsOn: ['ptask_step1'],
          triggerType: 'quota_ready',
          minRemainingPct: 15,
          onQuotaShortage: 'wait_quota',
        },
      ]
    );

    assert.match(plan.id, /^plan_/);
    assert.equal(plan.status, 'draft');
    assert.equal(tasks.length, 2);
    assert.equal(tasks[0].seq, 1);
    assert.deepEqual(tasks[0].dependsOn, []);
    assert.deepEqual(tasks[0].fallback, { agent: 'deepseek', model: 'deepseek-v4-pro' });
    assert.equal(tasks[1].sessionId, '@from:ptask_step1');
    assert.deepEqual(tasks[1].dependsOn, ['ptask_step1']);
    assert.equal(tasks[1].requireReply, true);

    store.updatePlan(plan.id, { status: 'running', startedAt: '2026-12-14T06:00:00.000Z' });
    store.updatePlanTask('ptask_step1', {
      status: 'succeeded',
      resolvedSessionId: 'codex-thread-9',
      outputSummary: '数据层已通过 10 项测试',
    });

    const reloadedTasks = store.listPlanTasks(plan.id);
    assert.equal(reloadedTasks[0].status, 'succeeded');
    assert.equal(reloadedTasks[0].resolvedSessionId, 'codex-thread-9');
    assert.equal(reloadedTasks[0].outputSummary, '数据层已通过 10 项测试');

    const activeTasks = store.listActivePlanTasks();
    assert.equal(activeTasks.length, 2);

    const replaced = store.replacePlanTasks(plan.id, [
      {
        seq: 1,
        title: '替换后的单步任务',
        prompt: '只跑这一步',
        agent: 'deepseek',
        model: 'deepseek-flash',
        dependsOn: [],
      },
    ]);
    assert.equal(replaced.length, 1);
    assert.equal(replaced[0].agent, 'deepseek');
    assert.equal(store.listPlanTasks(plan.id).length, 1);
  });
});
