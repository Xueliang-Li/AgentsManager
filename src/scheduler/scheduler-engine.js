'use strict';

const {
  RUNTIME_QUOTA_BACKOFF_MS,
  RESET_BUFFER_MS,
  isQuotaOrRateLimitError,
  buildFallbackTarget,
  resolveEffectiveTarget,
  evaluateQuotaReadiness,
} = require('./quota-gate');

const VALID_TRIGGER_TYPES = new Set(['immediate', 'at_time', 'quota_ready', 'time_and_quota']);
const VALID_SHORTAGE_POLICIES = new Set(['auto_fallback', 'wait_quota', 'pause_confirm']);
const DEFAULT_POLL_INTERVAL_MS = 15_000;
const DEFAULT_MAX_QUOTA_RETRIES = 3;

function normalizeTriggerType(value, fallback = 'at_time') {
  const clean = String(value || fallback).trim();
  if (!VALID_TRIGGER_TYPES.has(clean)) {
    throw new Error(`Invalid triggerType: ${clean}`);
  }
  return clean;
}

function normalizeShortagePolicy(value, fallback = 'wait_quota') {
  const clean = String(value || fallback).trim();
  if (!VALID_SHORTAGE_POLICIES.has(clean)) {
    throw new Error(`Invalid onQuotaShortage policy: ${clean}`);
  }
  return clean;
}

function normalizeRunAt(runAt) {
  if (runAt == null || runAt === '') return null;
  const parsed = Date.parse(String(runAt));
  if (Number.isNaN(parsed)) {
    throw new Error(`Invalid runAt timestamp: ${runAt}`);
  }
  return new Date(parsed).toISOString();
}

function summarizeOutput(text, maxLen = 800) {
  const clean = String(text || '').trim();
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen)}…`;
}

function createSchedulerEngine({
  planScheduleRepo,
  getQuotaReport,
  dispatchTurn,
  nowFn = () => Date.now(),
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  maxQuotaRetries = DEFAULT_MAX_QUOTA_RETRIES,
  onEvent = null,
} = {}) {
  if (!planScheduleRepo) throw new Error('SchedulerEngine requires planScheduleRepo');
  if (typeof getQuotaReport !== 'function') throw new Error('SchedulerEngine requires getQuotaReport');
  if (typeof dispatchTurn !== 'function') throw new Error('SchedulerEngine requires dispatchTurn');

  let timer = null;
  let wakeTimer = null;
  let ticking = false;
  let pendingWake = false;
  let planTicker = null;

  function emit(evt) {
    if (typeof onEvent === 'function') {
      try {
        onEvent({ timestamp: new Date(nowFn()).toISOString(), ...evt });
      } catch {
        // Never crash scheduler on listener error.
      }
    }
  }

  function setPlanTicker(fn) {
    planTicker = typeof fn === 'function' ? fn : null;
  }

  function recoverInterrupted() {
    const runningJobs = planScheduleRepo.listScheduledJobs({ status: 'running', limit: 500 });
    for (const job of runningJobs) {
      planScheduleRepo.updateScheduledJob(job.id, {
        status: 'failed',
        finishedAt: new Date(nowFn()).toISOString(),
        waitReason: '服务重启导致上次执行中断，可手动点击「立即发送」重试',
      });
    }
    const activePlanTasks = planScheduleRepo.listActivePlanTasks();
    for (const task of activePlanTasks) {
      if (task.status === 'running') {
        planScheduleRepo.updatePlanTask(task.id, {
          status: 'failed',
          finishedAt: new Date(nowFn()).toISOString(),
          waitReason: '服务重启导致该步骤上次执行中断，可手动点击「重试」继续',
        });
      }
    }
  }

  function extractPrimaryTarget(item) {
    return {
      agent: item.agent,
      model: item.model || null,
      reasoningEffort: item.reasoningEffort || null,
      projectPath: item.projectPath || '',
      projectId: item.projectId || null,
      sessionId: item.sessionId || null,
      mode: item.mode || 'ask',
      sandbox: item.sandbox,
      fastMode: Boolean(item.fastMode),
      requireReply: Boolean(item.requireReply),
      deepseekDesktop: Boolean(item.deepseekDesktop),
    };
  }

  function evaluateItemTrigger({ item, quotaReport, now }) {
    const triggerType = item.triggerType || 'immediate';
    const requiresTime = triggerType === 'at_time' || triggerType === 'time_and_quota';
    const runAtMs = item.runAt ? Date.parse(item.runAt) : NaN;

    if (requiresTime && !Number.isNaN(runAtMs) && runAtMs > now) {
      return {
        action: 'wait_time',
        nextCheckAt: new Date(runAtMs).toISOString(),
        waitReason: `等待定时到达（${new Date(runAtMs).toLocaleString('zh-CN', { hour12: false })}）`,
      };
    }

    // Check if an explicit backoff nextCheckAt (e.g. from runtime 429) hasn't elapsed yet
    if (item.status === 'waiting_quota' && item.nextCheckAt) {
      const nextMs = Date.parse(item.nextCheckAt);
      // Only honor future nextCheckAt if primary quota snapshot doesn't already show ready & reset
      if (!Number.isNaN(nextMs) && nextMs > now && item.retryCount > 0) {
        const primaryCheck = evaluateQuotaReadiness({
          agent: item.agent,
          quotaReport,
          minRemainingPct: item.minRemainingPct,
          now,
        });
        if (!primaryCheck.ready || primaryCheck.unknown) {
          return {
            action: 'wait_quota',
            nextCheckAt: item.nextCheckAt,
            waitReason: item.waitReason || '等待限流冷却结束或额度恢复后自动重试',
          };
        }
      }
    }

    const primary = extractPrimaryTarget(item);
    return resolveEffectiveTarget({
      primary,
      fallback: item.fallback,
      quotaReport,
      minRemainingPct: item.minRemainingPct,
      onQuotaShortage: item.onQuotaShortage || 'wait_quota',
      usedFallback: Boolean(item.usedFallback),
      now,
    });
  }

  async function executeManagedItem({
    item,
    target,
    usedFallback = false,
    prompt,
    artifactTitle,
    extraMeta = null,
    onUpdate,
    quotaReport = null,
    allowRuntimeFallback = true,
  }) {
    const now = nowFn();
    const startIso = new Date(now).toISOString();
    onUpdate({
      status: 'running',
      usedFallback: Boolean(usedFallback),
      waitReason: usedFallback
        ? `已切换备用 ${target.agent}${target.model ? ` (${target.model})` : ''} 执行中`
        : null,
      nextCheckAt: null,
      startedAt: item.startedAt || startIso,
    });

    let result;
    try {
      result = await dispatchTurn({
        agent: target.agent,
        projectPath: target.projectPath || '',
        projectId: target.projectId || undefined,
        sessionId: target.sessionId || undefined,
        mode: target.mode || 'ask',
        sandbox: target.sandbox,
        model: target.model || undefined,
        reasoningEffort: target.reasoningEffort || undefined,
        fastMode: Boolean(target.fastMode),
        requireReply: Boolean(target.requireReply),
        deepseekDesktop: Boolean(target.deepseekDesktop),
        prompt: prompt !== undefined ? prompt : item.prompt,
        artifactTitle,
        extraMeta: {
          ...(extraMeta && typeof extraMeta === 'object' ? extraMeta : {}),
          usedFallback: Boolean(usedFallback),
          ...(item.planId ? { planId: item.planId, planTaskId: item.id, planTaskSeq: item.seq, planTaskTitle: item.title } : { scheduledJobId: item.id, scheduledLabel: item.label || '' }),
        },
      });
    } catch (err) {
      result = {
        run: {
          id: null,
          status: 'failed',
          sessionId: target.sessionId || null,
          outputText: '',
          errorMessage: err.message,
        },
      };
    }

    const run = result && result.run ? result.run : { status: 'failed', errorMessage: 'Unknown dispatch error' };
    const finishIso = new Date(nowFn()).toISOString();

    if (run.status === 'succeeded') {
      const updated = onUpdate({
        status: 'succeeded',
        activeRunId: run.id || item.activeRunId || null,
        resolvedSessionId: run.sessionId || target.sessionId || item.resolvedSessionId || null,
        usedFallback: Boolean(usedFallback),
        waitReason: null,
        nextCheckAt: null,
        outputSummary: summarizeOutput(run.outputText),
        finishedAt: finishIso,
      });
      return { outcome: 'succeeded', run, item: updated };
    }

    if (run.status === 'inbox_pending') {
      const updated = onUpdate({
        status: 'succeeded',
        activeRunId: run.id || item.activeRunId || null,
        resolvedSessionId: run.sessionId || target.sessionId || null,
        usedFallback: Boolean(usedFallback),
        waitReason: '已投递到 AGY 收件箱队列，请在 Antigravity 中认领或回填结果',
        nextCheckAt: null,
        outputSummary: '已投递到 AGY 收件箱队列',
        finishedAt: finishIso,
      });
      return { outcome: 'inbox_pending', run, item: updated };
    }

    // Runtime quota / rate-limit fallback recovery
    const currentNow = nowFn();
    const quotaErr = isQuotaOrRateLimitError({
      errorMessage: run.errorMessage,
      errorCode: run.meta?.errorCode || run.errorCode,
      now: currentNow,
    });
    const retriesSoFar = Number(item.retryCount || 0);

    if (quotaErr.isQuotaError && allowRuntimeFallback && retriesSoFar < maxQuotaRetries) {
      const nextRetryCount = retriesSoFar + 1;
      const policy = item.onQuotaShortage || 'wait_quota';
      const primary = extractPrimaryTarget(item);
      const fallbackTarget = buildFallbackTarget(primary, item.fallback);

      if (policy === 'auto_fallback' && !usedFallback && fallbackTarget) {
        const updatedBeforeFallback = onUpdate({
          activeRunId: run.id || item.activeRunId || null,
          retryCount: nextRetryCount,
          usedFallback: true,
          waitReason: `主模型运行时触发限流（${quotaErr.reason}），自动改用备用 ${fallbackTarget.agent}${
            fallbackTarget.model ? ` (${fallbackTarget.model})` : ''
          } 重试`,
        });
        return executeManagedItem({
          item: updatedBeforeFallback,
          target: fallbackTarget,
          usedFallback: true,
          prompt,
          artifactTitle,
          onUpdate,
          quotaReport,
          allowRuntimeFallback: true,
        });
      }

      if (policy === 'pause_confirm') {
        const updated = onUpdate({
          status: 'awaiting_confirm',
          activeRunId: run.id || item.activeRunId || null,
          retryCount: nextRetryCount,
          waitReason: `运行时触发限流/额度不足（${quotaErr.reason}），已按预设暂停等待你的确认`,
          nextCheckAt: quotaErr.retryAfterIso || null,
        });
        return { outcome: 'awaiting_confirm', run, item: updated };
      }

      // wait_quota (or fallback also hit rate limit)
      let nextCheckAt = quotaErr.retryAfterIso;
      if (!nextCheckAt && quotaReport) {
        const evalRes = evaluateQuotaReadiness({
          agent: target.agent,
          quotaReport,
          minRemainingPct: item.minRemainingPct,
          now: currentNow,
        });
        if (evalRes.resetAt && Date.parse(evalRes.resetAt) > currentNow) {
          nextCheckAt = new Date(Date.parse(evalRes.resetAt) + RESET_BUFFER_MS).toISOString();
        }
      }
      if (!nextCheckAt) {
        nextCheckAt = new Date(currentNow + RUNTIME_QUOTA_BACKOFF_MS).toISOString();
      }

      const updated = onUpdate({
        status: 'waiting_quota',
        activeRunId: run.id || item.activeRunId || null,
        retryCount: nextRetryCount,
        waitReason: `运行时触发限流/额度不足（${quotaErr.reason}），已自动挂起等待恢复（第 ${nextRetryCount}/${maxQuotaRetries} 次）`,
        nextCheckAt,
      });
      return { outcome: 'waiting_quota', run, item: updated };
    }

    const updated = onUpdate({
      status: run.status === 'cancelled' ? 'cancelled' : 'failed',
      activeRunId: run.id || item.activeRunId || null,
      resolvedSessionId: run.sessionId || target.sessionId || item.resolvedSessionId || null,
      usedFallback: Boolean(usedFallback),
      waitReason: run.errorMessage || `执行结束，状态：${run.status}`,
      nextCheckAt: null,
      finishedAt: finishIso,
    });
    return { outcome: 'failed', run, item: updated };
  }

  async function processScheduledJob(job, quotaReport, now) {
    const decision = evaluateItemTrigger({ item: job, quotaReport, now });

    if (decision.action === 'wait_time') {
      planScheduleRepo.updateScheduledJob(job.id, {
        status: 'scheduled',
        nextCheckAt: decision.nextCheckAt,
        waitReason: decision.waitReason,
      });
      return;
    }

    if (decision.action === 'wait_quota') {
      planScheduleRepo.updateScheduledJob(job.id, {
        status: 'waiting_quota',
        nextCheckAt: decision.nextCheckAt,
        waitReason: decision.waitReason,
      });
      return;
    }

    if (decision.action === 'pause_confirm') {
      planScheduleRepo.updateScheduledJob(job.id, {
        status: 'awaiting_confirm',
        nextCheckAt: decision.nextCheckAt,
        waitReason: decision.waitReason,
      });
      emit({ type: 'schedule_awaiting_confirm', jobId: job.id, waitReason: decision.waitReason });
      return;
    }

    await executeManagedItem({
      item: job,
      target: decision.target,
      usedFallback: decision.usedFallback,
      prompt: job.prompt,
      artifactTitle: job.label ? `定时任务：${job.label}` : undefined,
      quotaReport,
      onUpdate: (patch) => planScheduleRepo.updateScheduledJob(job.id, patch),
    });
    emit({ type: 'schedule_updated', jobId: job.id });
  }

  async function tick() {
    if (ticking) {
      pendingWake = true;
      return;
    }
    ticking = true;
    try {
      const now = nowFn();
      const pendingJobs = planScheduleRepo.listScheduledJobs({
        statuses: ['scheduled', 'waiting_quota'],
        limit: 200,
      });
      const activePlanTasks = planTicker ? planScheduleRepo.listActivePlanTasks() : [];

      if (pendingJobs.length === 0 && activePlanTasks.length === 0) {
        return;
      }

      const quotaReport = await getQuotaReport();

      for (const job of pendingJobs) {
        // Re-read in case user cancelled while earlier job was running
        const latest = planScheduleRepo.getScheduledJob(job.id);
        if (!latest || !['scheduled', 'waiting_quota'].includes(latest.status)) continue;
        await processScheduledJob(latest, quotaReport, nowFn());
      }

      if (planTicker && activePlanTasks.length > 0) {
        await planTicker({ now: nowFn(), quotaReport });
      }
    } finally {
      ticking = false;
      if (pendingWake) {
        pendingWake = false;
        wake();
      }
    }
  }

  function wake(delayMs = 20) {
    if (wakeTimer) return;
    wakeTimer = setTimeout(() => {
      wakeTimer = null;
      tick().catch(() => {});
    }, delayMs);
    if (typeof wakeTimer.unref === 'function') wakeTimer.unref();
  }

  function start() {
    if (timer) return;
    recoverInterrupted();
    timer = setInterval(() => {
      tick().catch(() => {});
    }, pollIntervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    wake(100);
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (wakeTimer) {
      clearTimeout(wakeTimer);
      wakeTimer = null;
    }
  }

  function scheduleJob(input) {
    if (!input || !input.agent) throw new Error('agent is required');
    if (!input.prompt || !String(input.prompt).trim()) throw new Error('prompt is required');
    const triggerType = normalizeTriggerType(input.triggerType, input.runAt ? 'at_time' : 'quota_ready');
    const onQuotaShortage = normalizeShortagePolicy(input.onQuotaShortage, 'wait_quota');
    const runAt = normalizeRunAt(input.runAt);

    if ((triggerType === 'at_time' || triggerType === 'time_and_quota') && !runAt) {
      throw new Error('选择定时发送时必须指定有效的触发时间 (runAt)');
    }

    const initialStatus = triggerType === 'quota_ready' ? 'waiting_quota' : 'scheduled';
    const job = planScheduleRepo.createScheduledJob({
      ...input,
      triggerType,
      onQuotaShortage,
      runAt,
      status: initialStatus,
      nextCheckAt: runAt || new Date(nowFn()).toISOString(),
      waitReason:
        triggerType === 'quota_ready'
          ? '等待目标 Agent 额度满足条件后发送'
          : runAt
          ? `已定时，将于 ${new Date(runAt).toLocaleString('zh-CN', { hour12: false })} 检查并发送`
          : '等待调度器触发',
    });

    if (timer) wake(50);
    return job;
  }

  function updateJob(id, patch = {}) {
    const existing = planScheduleRepo.getScheduledJob(id);
    if (!existing) throw new Error(`Scheduled job not found: ${id}`);
    if (existing.status === 'running') {
      throw new Error('运行中的任务无法修改配置');
    }
    const nextPatch = { ...patch };
    if (patch.triggerType !== undefined) {
      nextPatch.triggerType = normalizeTriggerType(patch.triggerType);
    }
    if (patch.onQuotaShortage !== undefined) {
      nextPatch.onQuotaShortage = normalizeShortagePolicy(patch.onQuotaShortage);
    }
    if (patch.runAt !== undefined) {
      nextPatch.runAt = normalizeRunAt(patch.runAt);
      nextPatch.nextCheckAt = nextPatch.runAt;
    }
    return planScheduleRepo.updateScheduledJob(id, nextPatch);
  }

  async function runJobNow(id, { useFallback = false, force = true } = {}) {
    const job = planScheduleRepo.getScheduledJob(id);
    if (!job) throw new Error(`Scheduled job not found: ${id}`);
    if (job.status === 'running') {
      throw new Error('该定时任务已经在执行中');
    }
    const primary = extractPrimaryTarget(job);
    const target = useFallback ? buildFallbackTarget(primary, job.fallback) : primary;
    if (useFallback && !target) {
      throw new Error('该任务未配置有效的备用模型或备用 Agent');
    }
    const quotaReport = await getQuotaReport();
    if (!force && !useFallback) {
      await processScheduledJob(
        planScheduleRepo.updateScheduledJob(id, { triggerType: 'quota_ready', status: 'waiting_quota' }),
        quotaReport,
        nowFn()
      );
      return planScheduleRepo.getScheduledJob(id);
    }
    const res = await executeManagedItem({
      item: job,
      target,
      usedFallback: Boolean(useFallback),
      prompt: job.prompt,
      artifactTitle: job.label ? `定时任务：${job.label}` : undefined,
      quotaReport,
      allowRuntimeFallback: !useFallback,
      onUpdate: (patch) => planScheduleRepo.updateScheduledJob(job.id, patch),
    });
    return res.item;
  }

  async function confirmJob(id, { action } = {}) {
    const job = planScheduleRepo.getScheduledJob(id);
    if (!job) throw new Error(`Scheduled job not found: ${id}`);
    const cleanAction = String(action || '').trim();
    if (cleanAction === 'use_fallback') {
      return runJobNow(id, { useFallback: true, force: true });
    }
    if (cleanAction === 'force_primary') {
      return runJobNow(id, { useFallback: false, force: true });
    }
    if (cleanAction === 'wait_quota') {
      const updated = planScheduleRepo.updateScheduledJob(id, {
        status: 'waiting_quota',
        onQuotaShortage: 'wait_quota',
        waitReason: '已按用户确认改为等待主 Agent 额度恢复后自动发送',
        nextCheckAt: new Date(nowFn()).toISOString(),
      });
      if (timer) wake(50);
      return updated;
    }
    if (cleanAction === 'cancel') {
      return cancelJob(id);
    }
    throw new Error(`Unsupported confirm action: ${cleanAction}`);
  }

  function cancelJob(id) {
    const job = planScheduleRepo.getScheduledJob(id);
    if (!job) throw new Error(`Scheduled job not found: ${id}`);
    if (['succeeded', 'cancelled'].includes(job.status)) {
      return job;
    }
    return planScheduleRepo.updateScheduledJob(id, {
      status: 'cancelled',
      finishedAt: new Date(nowFn()).toISOString(),
      nextCheckAt: null,
      waitReason: '已由用户取消',
    });
  }

  function listJobs(filter = {}) {
    return planScheduleRepo.listScheduledJobs(filter);
  }

  function getJob(id) {
    return planScheduleRepo.getScheduledJob(id);
  }

  return {
    start,
    stop,
    tick,
    wake,
    recoverInterrupted,
    setPlanTicker,
    evaluateItemTrigger,
    executeManagedItem,
    scheduleJob,
    updateJob,
    runJobNow,
    confirmJob,
    cancelJob,
    listJobs,
    getJob,
  };
}

module.exports = {
  createSchedulerEngine,
  normalizeTriggerType,
  normalizeShortagePolicy,
  normalizeRunAt,
  summarizeOutput,
};
