'use strict';

const crypto = require('node:crypto');
const { buildFallbackTarget } = require('../scheduler/quota-gate');
const {
  normalizeTriggerType,
  normalizeShortagePolicy,
  normalizeRunAt,
} = require('../scheduler/scheduler-engine');

const TERMINAL_OK_STATUSES = new Set(['succeeded', 'skipped']);
const ACTIVE_TASK_STATUSES = new Set(['pending', 'waiting_deps', 'scheduled', 'waiting_quota', 'awaiting_confirm', 'running']);

function makeTaskId() {
  return `ptask_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

function validateAndNormalizeTasks(rawTasks = [], defaultProjectPath = '') {
  if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
    throw new Error('计划至少需要包含 1 项任务 (tasks)');
  }

  // First pass: assign IDs and map keys/seqs to IDs
  const byKey = new Map();
  const bySeq = new Map();
  const byId = new Map();

  const drafts = rawTasks.map((t, index) => {
    if (!t || !t.prompt || !String(t.prompt).trim()) {
      throw new Error(`第 ${index + 1} 项任务缺少指令内容 (prompt)`);
    }
    const id = t.id && String(t.id).trim() ? String(t.id).trim() : makeTaskId();
    const seq = Number(t.seq || index + 1);
    const agent = String(t.agent || 'codex').trim();
    const triggerType = normalizeTriggerType(t.triggerType, t.runAt ? 'at_time' : 'immediate');
    const onQuotaShortage = normalizeShortagePolicy(t.onQuotaShortage, 'wait_quota');
    const runAt = normalizeRunAt(t.runAt);
    if ((triggerType === 'at_time' || triggerType === 'time_and_quota') && !runAt) {
      throw new Error(`第 ${index + 1} 项任务选择了定时触发，必须提供有效的 runAt 时间`);
    }
    const draft = {
      id,
      seq,
      key: t.key ? String(t.key).trim() : null,
      title: String(t.title || `任务 ${seq}`).trim(),
      prompt: String(t.prompt),
      rawDependsOn: t.dependsOn,
      agent,
      projectPath: t.projectPath || defaultProjectPath || '',
      projectId: t.projectId || null,
      rawSessionId: t.sessionId || null,
      model: t.model || null,
      reasoningEffort: t.reasoningEffort || null,
      mode: t.mode || 'execute',
      sandbox: t.sandbox || (t.mode === 'review' ? 'read-only' : 'workspace-write'),
      fastMode: Boolean(t.fastMode),
      requireReply: t.requireReply === undefined ? true : Boolean(t.requireReply),
      deepseekDesktop: Boolean(t.deepseekDesktop),
      triggerType,
      runAt,
      minRemainingPct: t.minRemainingPct == null || t.minRemainingPct === '' ? null : Number(t.minRemainingPct),
      onQuotaShortage,
      fallback: t.fallback || null,
    };
    byId.set(id, draft);
    bySeq.set(seq, draft);
    if (draft.key) byKey.set(draft.key, draft);
    return draft;
  });

  const resolveRef = (ref, index) => {
    if (ref === 'prev') {
      return index > 0 ? drafts[index - 1].id : null;
    }
    if (typeof ref === 'number' && bySeq.has(ref)) {
      return bySeq.get(ref).id;
    }
    const str = String(ref || '').trim();
    if (!str) return null;
    if (byId.has(str)) return str;
    if (byKey.has(str)) return byKey.get(str).id;
    if (/^\d+$/.test(str) && bySeq.has(Number(str))) {
      return bySeq.get(Number(str)).id;
    }
    throw new Error(`无法解析前置依赖引用 "${str}"`);
  };

  // Second pass: resolve dependsOn & @from: session references
  const normalized = drafts.map((d, index) => {
    let dependsOn = [];
    if (d.rawDependsOn === undefined) {
      // Default: sequential chain to previous task
      if (index > 0) dependsOn = [drafts[index - 1].id];
    } else if (Array.isArray(d.rawDependsOn)) {
      const seen = new Set();
      for (const ref of d.rawDependsOn) {
        const resolved = resolveRef(ref, index);
        if (resolved && resolved !== d.id && !seen.has(resolved)) {
          seen.add(resolved);
          dependsOn.push(resolved);
        }
      }
    }

    let sessionId = d.rawSessionId ? String(d.rawSessionId).trim() : null;
    if (sessionId && sessionId.startsWith('@from:')) {
      const refTarget = sessionId.slice(6).trim();
      const resolvedTaskId = resolveRef(refTarget, index);
      if (!resolvedTaskId || resolvedTaskId === d.id) {
        throw new Error(`任务「${d.title}」的会话引用 ${sessionId} 无效`);
      }
      sessionId = `@from:${resolvedTaskId}`;
    }

    return {
      id: d.id,
      seq: d.seq,
      title: d.title,
      prompt: d.prompt,
      dependsOn,
      agent: d.agent,
      projectPath: d.projectPath,
      projectId: d.projectId,
      sessionId,
      model: d.model,
      reasoningEffort: d.reasoningEffort,
      mode: d.mode,
      sandbox: d.sandbox,
      fastMode: d.fastMode,
      requireReply: d.requireReply,
      deepseekDesktop: d.deepseekDesktop,
      triggerType: d.triggerType,
      runAt: d.runAt,
      minRemainingPct: d.minRemainingPct,
      onQuotaShortage: d.onQuotaShortage,
      fallback: d.fallback,
    };
  });

  // Third pass: DAG cycle detection (3-color DFS)
  const depsById = new Map(normalized.map((t) => [t.id, t.dependsOn]));
  const color = new Map(); // 0=unvisited, 1=visiting, 2=visited
  function dfs(nodeId) {
    const state = color.get(nodeId) || 0;
    if (state === 1) {
      throw new Error('检测到任务循环依赖 (cycle)，请检查各步骤的前置依赖设置');
    }
    if (state === 2) return;
    color.set(nodeId, 1);
    for (const depId of depsById.get(nodeId) || []) {
      if (!depsById.has(depId)) {
        throw new Error(`前置任务 ID 不存在: ${depId}`);
      }
      dfs(depId);
    }
    color.set(nodeId, 2);
  }
  for (const t of normalized) {
    dfs(t.id);
  }

  return normalized;
}

function buildTaskPrompt({ plan, task, upstreamTasks = [] }) {
  const header = [];
  if (plan.title) header.push(`计划名称：${plan.title}`);
  if (plan.goal) header.push(`最终目标：${plan.goal}`);
  if (plan.specSummary) header.push(`方案 Spec 摘要：\n${plan.specSummary.slice(0, 1200)}`);

  const upstreamSections = [];
  let budget = 2400;
  for (const up of upstreamTasks) {
    if (!up.outputSummary) continue;
    const chunk = `[步骤 ${up.seq} · ${up.title} (${up.agent})] 输出摘要：\n${up.outputSummary}`;
    if (chunk.length <= budget) {
      upstreamSections.push(chunk);
      budget -= chunk.length;
    } else if (budget > 120) {
      upstreamSections.push(`${chunk.slice(0, budget)}…`);
      budget = 0;
    }
  }

  if (header.length === 0 && upstreamSections.length === 0) {
    return task.prompt;
  }

  const blocks = [];
  if (header.length > 0) {
    blocks.push(`=== 计划背景 ===\n${header.join('\n')}`);
  }
  if (upstreamSections.length > 0) {
    blocks.push(`=== 前置步骤已完成结果 ===\n${upstreamSections.join('\n\n')}`);
  }
  blocks.push(`=== 当前步骤指令（步骤 ${task.seq}：${task.title}）===\n${task.prompt}`);
  return blocks.join('\n\n');
}

function resolveTaskSessionId(sessionId, taskById) {
  if (!sessionId || typeof sessionId !== 'string') return null;
  if (sessionId.startsWith('@from:')) {
    const refId = sessionId.slice(6).trim();
    const refTask = taskById.get(refId);
    return (refTask && refTask.resolvedSessionId) || null;
  }
  return sessionId;
}

function createPlanService({
  planScheduleRepo,
  schedulerEngine,
  getQuotaReport,
  nowFn = () => Date.now(),
} = {}) {
  if (!planScheduleRepo) throw new Error('PlanService requires planScheduleRepo');
  if (!schedulerEngine) throw new Error('PlanService requires schedulerEngine');

  function createPlan({ title, goal = '', specSummary = '', specArtifactId = null, defaultProjectPath = '', tasks = [] }) {
    if (!title || !String(title).trim()) {
      throw new Error('计划标题 (title) 不能为空');
    }
    const normalizedTasks = validateAndNormalizeTasks(tasks, defaultProjectPath);
    return planScheduleRepo.createPlan(
      {
        title: String(title).trim(),
        goal: String(goal || '').trim(),
        specSummary: String(specSummary || '').trim(),
        specArtifactId: specArtifactId || null,
        defaultProjectPath,
        status: 'draft',
      },
      normalizedTasks
    );
  }

  function listPlans({ status, limit = 100 } = {}) {
    const plans = planScheduleRepo.listPlans({ status, limit });
    return plans.map((plan) => {
      const tasks = planScheduleRepo.listPlanTasks(plan.id);
      const total = tasks.length;
      const done = tasks.filter((t) => TERMINAL_OK_STATUSES.has(t.status)).length;
      const running = tasks.filter((t) => t.status === 'running').length;
      const waiting = tasks.filter((t) => ['scheduled', 'waiting_quota', 'awaiting_confirm'].includes(t.status)).length;
      const failed = tasks.filter((t) => t.status === 'failed').length;
      return {
        ...plan,
        progress: { total, done, running, waiting, failed },
      };
    });
  }

  async function getPlanDetail(planId, { includeQuota = true } = {}) {
    const plan = planScheduleRepo.getPlan(planId);
    if (!plan) return null;
    const tasks = planScheduleRepo.listPlanTasks(planId);
    const quotaReport = includeQuota && typeof getQuotaReport === 'function' ? await getQuotaReport() : null;
    return { plan, tasks, quotaReport };
  }

  function updatePlan(planId, { title, goal, specSummary, specArtifactId, defaultProjectPath, tasks } = {}) {
    const plan = planScheduleRepo.getPlan(planId);
    if (!plan) throw new Error(`Plan not found: ${planId}`);
    if (!['draft', 'paused'].includes(plan.status)) {
      throw new Error(`仅草稿或已暂停的计划可编辑（当前状态：${plan.status}）`);
    }
    const nextProjectPath = defaultProjectPath !== undefined ? defaultProjectPath : plan.defaultProjectPath;
    const updatedPlan = planScheduleRepo.updatePlan(planId, {
      ...(title !== undefined ? { title } : {}),
      ...(goal !== undefined ? { goal } : {}),
      ...(specSummary !== undefined ? { specSummary } : {}),
      ...(specArtifactId !== undefined ? { specArtifactId } : {}),
      ...(defaultProjectPath !== undefined ? { defaultProjectPath } : {}),
    });

    let updatedTasks = planScheduleRepo.listPlanTasks(planId);
    if (Array.isArray(tasks)) {
      const normalizedTasks = validateAndNormalizeTasks(tasks, nextProjectPath);
      updatedTasks = planScheduleRepo.replacePlanTasks(planId, normalizedTasks);
    }

    return { plan: updatedPlan, tasks: updatedTasks };
  }

  function startPlan(planId) {
    const plan = planScheduleRepo.getPlan(planId);
    if (!plan) throw new Error(`Plan not found: ${planId}`);
    if (plan.status === 'completed' || plan.status === 'cancelled') {
      throw new Error(`计划状态为 ${plan.status}，无法重新启动`);
    }
    const tasks = planScheduleRepo.listPlanTasks(planId);
    if (tasks.length === 0) {
      throw new Error('计划中没有任务步骤，无法启动');
    }

    const updatedPlan = planScheduleRepo.updatePlan(planId, {
      status: 'running',
      startedAt: plan.startedAt || new Date(nowFn()).toISOString(),
      finishedAt: null,
    });

    for (const task of tasks) {
      if (task.status === 'pending') {
        planScheduleRepo.updatePlanTask(task.id, {
          status: task.dependsOn.length > 0 ? 'waiting_deps' : 'scheduled',
          waitReason: task.dependsOn.length > 0 ? '等待前置步骤完成' : '等待调度器触发',
        });
      }
    }

    schedulerEngine.wake(20);
    return { plan: updatedPlan, tasks: planScheduleRepo.listPlanTasks(planId) };
  }

  function pausePlan(planId) {
    const plan = planScheduleRepo.getPlan(planId);
    if (!plan) throw new Error(`Plan not found: ${planId}`);
    if (plan.status !== 'running') {
      return { plan, tasks: planScheduleRepo.listPlanTasks(planId) };
    }
    const updated = planScheduleRepo.updatePlan(planId, { status: 'paused' });
    return { plan: updated, tasks: planScheduleRepo.listPlanTasks(planId) };
  }

  function cancelPlan(planId) {
    const plan = planScheduleRepo.getPlan(planId);
    if (!plan) throw new Error(`Plan not found: ${planId}`);
    const nowIso = new Date(nowFn()).toISOString();
    const tasks = planScheduleRepo.listPlanTasks(planId);
    for (const task of tasks) {
      if (ACTIVE_TASK_STATUSES.has(task.status) && task.status !== 'running') {
        planScheduleRepo.updatePlanTask(task.id, {
          status: 'cancelled',
          finishedAt: nowIso,
          nextCheckAt: null,
          waitReason: '所属计划已取消',
        });
      }
    }
    const updated = planScheduleRepo.updatePlan(planId, {
      status: 'cancelled',
      finishedAt: nowIso,
    });
    return { plan: updated, tasks: planScheduleRepo.listPlanTasks(planId) };
  }

  function reconcilePlanStatus(planId) {
    const plan = planScheduleRepo.getPlan(planId);
    if (!plan || plan.status !== 'running') return plan;
    const tasks = planScheduleRepo.listPlanTasks(planId);
    if (tasks.length === 0) return plan;

    const allDone = tasks.every((t) => TERMINAL_OK_STATUSES.has(t.status));
    if (allDone) {
      return planScheduleRepo.updatePlan(planId, {
        status: 'completed',
        finishedAt: new Date(nowFn()).toISOString(),
      });
    }

    const hasActiveProgress = tasks.some((t) =>
      ['running', 'scheduled', 'waiting_quota', 'awaiting_confirm', 'pending'].includes(t.status)
    );
    const hasFailed = tasks.some((t) => t.status === 'failed');

    // If nothing can progress right now because remaining tasks are waiting_deps on a failed task
    if (!hasActiveProgress && hasFailed) {
      return planScheduleRepo.updatePlan(planId, {
        status: 'failed',
        finishedAt: new Date(nowFn()).toISOString(),
      });
    }
    return plan;
  }

  async function runSingleTask(plan, task, { target, usedFallback, quotaReport, allowRuntimeFallback = true }) {
    const allTasks = planScheduleRepo.listPlanTasks(plan.id);
    const taskById = new Map(allTasks.map((t) => [t.id, t]));
    const upstreamTasks = (task.dependsOn || []).map((id) => taskById.get(id)).filter(Boolean);

    const resolvedSessionId = resolveTaskSessionId(target.sessionId, taskById);
    const resolvedTarget = {
      ...target,
      projectPath: target.projectPath || plan.defaultProjectPath || '',
      sessionId: resolvedSessionId,
    };
    const prompt = buildTaskPrompt({ plan, task, upstreamTasks });

    const result = await schedulerEngine.executeManagedItem({
      item: task,
      target: resolvedTarget,
      usedFallback,
      prompt,
      artifactTitle: `[计划] ${plan.title} · 步骤 ${task.seq}：${task.title}`,
      quotaReport,
      allowRuntimeFallback,
      onUpdate: (patch) => planScheduleRepo.updatePlanTask(task.id, patch),
    });

    reconcilePlanStatus(plan.id);
    if (result.outcome === 'succeeded') {
      schedulerEngine.wake(15);
    }
    return result;
  }

  async function tickPlans({ now = nowFn(), quotaReport } = {}) {
    const runningPlans = planScheduleRepo.listPlans({ status: 'running', limit: 100 });
    for (const plan of runningPlans) {
      const latestPlan = planScheduleRepo.getPlan(plan.id);
      if (!latestPlan || latestPlan.status !== 'running') continue;

      const tasks = planScheduleRepo.listPlanTasks(plan.id);
      const taskById = new Map(tasks.map((t) => [t.id, t]));

      for (const task of tasks) {
        // Re-check plan status in case user paused/cancelled mid-tick
        const currentPlan = planScheduleRepo.getPlan(plan.id);
        if (!currentPlan || currentPlan.status !== 'running') break;

        const latestTask = planScheduleRepo.getPlanTask(task.id);
        if (!latestTask || !['pending', 'waiting_deps', 'scheduled', 'waiting_quota'].includes(latestTask.status)) {
          continue;
        }

        // Check dependencies
        const deps = (latestTask.dependsOn || []).map((depId) => taskById.get(depId)).filter(Boolean);
        const failedDeps = deps.filter((d) => d.status === 'failed' || d.status === 'cancelled');
        if (failedDeps.length > 0) {
          planScheduleRepo.updatePlanTask(latestTask.id, {
            status: 'waiting_deps',
            waitReason: `前置步骤「${failedDeps.map((d) => d.title).join('、')}」未完成，等待重试或跳过`,
            nextCheckAt: null,
          });
          continue;
        }

        const unfinishedDeps = deps.filter((d) => !TERMINAL_OK_STATUSES.has(d.status));
        if (unfinishedDeps.length > 0) {
          if (latestTask.status !== 'waiting_deps') {
            planScheduleRepo.updatePlanTask(latestTask.id, {
              status: 'waiting_deps',
              waitReason: `等待前置步骤「${unfinishedDeps.map((d) => d.title).join('、')}」完成`,
            });
          }
          continue;
        }

        // All dependencies satisfied -> evaluate time & quota gates
        const decision = schedulerEngine.evaluateItemTrigger({
          item: latestTask,
          quotaReport,
          now: nowFn(),
        });

        if (decision.action === 'wait_time') {
          planScheduleRepo.updatePlanTask(latestTask.id, {
            status: 'scheduled',
            nextCheckAt: decision.nextCheckAt,
            waitReason: decision.waitReason,
          });
          continue;
        }

        if (decision.action === 'wait_quota') {
          planScheduleRepo.updatePlanTask(latestTask.id, {
            status: 'waiting_quota',
            nextCheckAt: decision.nextCheckAt,
            waitReason: decision.waitReason,
          });
          continue;
        }

        if (decision.action === 'pause_confirm') {
          planScheduleRepo.updatePlanTask(latestTask.id, {
            status: 'awaiting_confirm',
            nextCheckAt: decision.nextCheckAt,
            waitReason: decision.waitReason,
          });
          continue;
        }

        await runSingleTask(currentPlan, latestTask, {
          target: decision.target,
          usedFallback: decision.usedFallback,
          quotaReport,
        });
      }

      reconcilePlanStatus(plan.id);
    }
  }

  async function controlTask(planId, taskId, { action } = {}) {
    const plan = planScheduleRepo.getPlan(planId);
    if (!plan) throw new Error(`Plan not found: ${planId}`);
    const task = planScheduleRepo.getPlanTask(taskId);
    if (!task || task.planId !== planId) throw new Error(`Plan task not found: ${taskId}`);
    const cleanAction = String(action || '').trim();

    if (cleanAction === 'retry') {
      const updatedTask = planScheduleRepo.updatePlanTask(taskId, {
        status: 'pending',
        retryCount: 0,
        usedFallback: false,
        waitReason: '已重置，等待重新执行',
        nextCheckAt: new Date(nowFn()).toISOString(),
        finishedAt: null,
      });
      if (plan.status === 'failed' || plan.status === 'paused') {
        planScheduleRepo.updatePlan(planId, { status: 'running', finishedAt: null });
      }
      schedulerEngine.wake(20);
      return { plan: planScheduleRepo.getPlan(planId), task: updatedTask };
    }

    if (cleanAction === 'skip') {
      const updatedTask = planScheduleRepo.updatePlanTask(taskId, {
        status: 'skipped',
        waitReason: '已由用户手动跳过',
        nextCheckAt: null,
        finishedAt: new Date(nowFn()).toISOString(),
      });
      if (plan.status === 'failed') {
        planScheduleRepo.updatePlan(planId, { status: 'running', finishedAt: null });
      }
      reconcilePlanStatus(planId);
      schedulerEngine.wake(20);
      return { plan: planScheduleRepo.getPlan(planId), task: updatedTask };
    }

    if (cleanAction === 'cancel') {
      const updatedTask = planScheduleRepo.updatePlanTask(taskId, {
        status: 'cancelled',
        waitReason: '已由用户取消该步骤',
        nextCheckAt: null,
        finishedAt: new Date(nowFn()).toISOString(),
      });
      reconcilePlanStatus(planId);
      return { plan: planScheduleRepo.getPlan(planId), task: updatedTask };
    }

    if (cleanAction === 'wait_quota') {
      const updatedTask = planScheduleRepo.updatePlanTask(taskId, {
        status: 'waiting_quota',
        onQuotaShortage: 'wait_quota',
        waitReason: '已改为等待主 Agent 额度恢复后自动执行',
        nextCheckAt: new Date(nowFn()).toISOString(),
      });
      if (plan.status === 'failed' || plan.status === 'paused') {
        planScheduleRepo.updatePlan(planId, { status: 'running', finishedAt: null });
      }
      schedulerEngine.wake(20);
      return { plan: planScheduleRepo.getPlan(planId), task: updatedTask };
    }

    if (cleanAction === 'run_now' || cleanAction === 'force_primary' || cleanAction === 'use_fallback') {
      const useFallback = cleanAction === 'use_fallback';
      const primary = {
        agent: task.agent,
        model: task.model || null,
        reasoningEffort: task.reasoningEffort || null,
        projectPath: task.projectPath || plan.defaultProjectPath || '',
        projectId: task.projectId || null,
        sessionId: task.sessionId || null,
        mode: task.mode || 'execute',
        sandbox: task.sandbox,
        fastMode: Boolean(task.fastMode),
        requireReply: Boolean(task.requireReply),
        deepseekDesktop: Boolean(task.deepseekDesktop),
      };
      const target = useFallback ? buildFallbackTarget(primary, task.fallback) : primary;
      if (useFallback && !target) {
        throw new Error('该任务未配置有效的备用模型或备用 Agent');
      }
      if (plan.status === 'draft' || plan.status === 'paused' || plan.status === 'failed') {
        planScheduleRepo.updatePlan(planId, {
          status: 'running',
          startedAt: plan.startedAt || new Date(nowFn()).toISOString(),
          finishedAt: null,
        });
      }
      const quotaReport = typeof getQuotaReport === 'function' ? await getQuotaReport() : null;
      const res = await runSingleTask(planScheduleRepo.getPlan(planId), task, {
        target,
        usedFallback,
        quotaReport,
        allowRuntimeFallback: !useFallback,
      });
      return { plan: planScheduleRepo.getPlan(planId), task: res.item, run: res.run };
    }

    throw new Error(`不支持的任务操作: ${cleanAction}`);
  }

  return {
    createPlan,
    listPlans,
    getPlanDetail,
    updatePlan,
    startPlan,
    pausePlan,
    cancelPlan,
    tickPlans,
    controlTask,
  };
}

module.exports = {
  createPlanService,
  validateAndNormalizeTasks,
  buildTaskPrompt,
};
