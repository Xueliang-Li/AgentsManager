'use strict';

const RESET_BUFFER_MS = 15_000;
const DEFAULT_POLL_BACKOFF_MS = 60_000;
const DEEPSEEK_POLL_BACKOFF_MS = 120_000;
const RUNTIME_QUOTA_BACKOFF_MS = 5 * 60_000;

const AGENT_NAMES = {
  codex: 'Codex',
  agy: 'AGY',
  deepseek: 'DeepSeek',
};

const QUOTA_ERROR_PATTERNS = [
  /\b429\b/i,
  /RESOURCE_EXHAUSTED/i,
  /rate[\s_-]*limit/i,
  /too\s+many\s+requests/i,
  /usage\s+limit/i,
  /quota\s+(?:exceeded|exhausted|reached|limit)/i,
  /exhausted\s+(?:your\s+)?(?:capacity|quota)/i,
  /insufficient[\s_-]*balance/i,
  /out\s+of\s+(?:credits|quota)/i,
  /额度不足|额度耗尽|余额不足|请求过于频繁|限流/i,
];

function agentLabel(agent) {
  return AGENT_NAMES[agent] || String(agent || 'Agent');
}

function parseEffectiveWindow(win, now) {
  if (!win || typeof win !== 'object') {
    return { remainingPct: null, resetAt: null, exhausted: false };
  }
  const resetMs = win.resetAt ? Date.parse(win.resetAt) : NaN;
  if (!Number.isNaN(resetMs) && resetMs <= now) {
    return { remainingPct: 100, resetAt: win.resetAt, exhausted: false, reset: true };
  }
  const rem = typeof win.remainingPct === 'number' && !Number.isNaN(win.remainingPct) ? win.remainingPct : null;
  return {
    remainingPct: rem,
    resetAt: win.resetAt || null,
    exhausted: rem !== null && rem <= 0,
    reset: false,
  };
}

function computeNextCheckAt(resetAt, now, fallbackDelayMs = DEFAULT_POLL_BACKOFF_MS) {
  const resetMs = resetAt ? Date.parse(resetAt) : NaN;
  if (!Number.isNaN(resetMs) && resetMs > now) {
    return new Date(resetMs + RESET_BUFFER_MS).toISOString();
  }
  return new Date(now + fallbackDelayMs).toISOString();
}

function evaluateQuotaReadiness({ agent, quotaReport = {}, minRemainingPct = null, now = Date.now() } = {}) {
  const normalizedAgent = String(agent || '').trim().toLowerCase();
  const threshold =
    minRemainingPct != null && !Number.isNaN(Number(minRemainingPct))
      ? Number(minRemainingPct)
      : typeof quotaReport.thresholdPct === 'number'
      ? quotaReport.thresholdPct
      : 15;

  if (normalizedAgent === 'deepseek') {
    const ds = quotaReport.deepseek || null;
    if (!ds || ds.status !== 'available') {
      return {
        ready: true,
        unknown: true,
        exhausted: false,
        remainingPct: null,
        resetAt: null,
        nextCheckAt: null,
        reason: 'DeepSeek 余额状态未知，允许直接尝试执行',
      };
    }
    const balances = Array.isArray(ds.balances) ? ds.balances : [];
    const hasPositiveBalance =
      balances.length === 0 || balances.some((b) => Number.parseFloat(b.totalBalance || '0') > 0);
    if (ds.funded === false || !hasPositiveBalance) {
      return {
        ready: false,
        unknown: false,
        exhausted: true,
        remainingPct: 0,
        resetAt: null,
        nextCheckAt: new Date(now + DEEPSEEK_POLL_BACKOFF_MS).toISOString(),
        reason: 'DeepSeek 账户余额不足或已耗尽',
      };
    }
    return {
      ready: true,
      unknown: false,
      exhausted: false,
      remainingPct: 100,
      resetAt: null,
      nextCheckAt: null,
      reason: 'DeepSeek 余额可用',
    };
  }

  const snapshot = quotaReport[normalizedAgent] || null;
  if (!snapshot) {
    return {
      ready: true,
      unknown: true,
      exhausted: false,
      remainingPct: null,
      resetAt: null,
      nextCheckAt: null,
      reason: `${agentLabel(normalizedAgent)} 暂无额度数据，允许直接尝试执行`,
    };
  }

  const fiveHour = parseEffectiveWindow(snapshot.fiveHour, now);
  const weekly = parseEffectiveWindow(snapshot.weekly, now);

  if (fiveHour.remainingPct === null && weekly.remainingPct === null) {
    return {
      ready: true,
      unknown: true,
      exhausted: false,
      remainingPct: null,
      resetAt: null,
      nextCheckAt: null,
      reason: `${agentLabel(normalizedAgent)} 未配置百分比上限，允许直接尝试执行`,
    };
  }

  const reasons = [];
  let exhausted = false;
  let earliestResetAt = null;

  const trackReset = (resetIso) => {
    if (!resetIso) return;
    const ms = Date.parse(resetIso);
    if (Number.isNaN(ms) || ms <= now) return;
    if (!earliestResetAt || ms < Date.parse(earliestResetAt)) {
      earliestResetAt = resetIso;
    }
  };

  if (fiveHour.remainingPct !== null) {
    if (fiveHour.remainingPct <= 0) {
      exhausted = true;
      reasons.push(`${agentLabel(normalizedAgent)} 5h 额度已耗尽 (0%)`);
      trackReset(fiveHour.resetAt);
    } else if (fiveHour.remainingPct < threshold) {
      reasons.push(`${agentLabel(normalizedAgent)} 5h 剩余 ${fiveHour.remainingPct}% < ${threshold}%`);
      trackReset(fiveHour.resetAt);
    }
  }

  if (weekly.remainingPct !== null) {
    if (weekly.remainingPct <= 0) {
      exhausted = true;
      reasons.push(`${agentLabel(normalizedAgent)} 7 天每周额度已耗尽 (0%)`);
      trackReset(weekly.resetAt);
    } else if (weekly.remainingPct < threshold) {
      reasons.push(`${agentLabel(normalizedAgent)} 7 天每周剩余 ${weekly.remainingPct}% < ${threshold}%`);
      trackReset(weekly.resetAt);
    }
  }

  const knownPcts = [fiveHour.remainingPct, weekly.remainingPct].filter((v) => v !== null);
  const minPct = knownPcts.length > 0 ? Math.min(...knownPcts) : null;

  if (reasons.length > 0) {
    return {
      ready: false,
      unknown: false,
      exhausted,
      remainingPct: minPct,
      resetAt: earliestResetAt,
      nextCheckAt: computeNextCheckAt(earliestResetAt, now, DEFAULT_POLL_BACKOFF_MS),
      reason: reasons.join('；'),
    };
  }

  return {
    ready: true,
    unknown: false,
    exhausted: false,
    remainingPct: minPct,
    resetAt: fiveHour.resetAt || weekly.resetAt || null,
    nextCheckAt: null,
    reason: `${agentLabel(normalizedAgent)} 额度充足（剩余 ${minPct}%）`,
  };
}

function extractRetryAfterIso(message, now = Date.now()) {
  if (!message) return null;
  const text = String(message);
  // ISO-8601 timestamp in error message
  const isoMatch = text.match(/\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))\b/);
  if (isoMatch) {
    const parsed = Date.parse(isoMatch[1]);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  // Relative retry duration, e.g. "retry in 120s" / "try again in 15 minutes"
  const relMatch = text.match(/(?:retry|try\s+again|wait)\s+(?:after|in)\s+(\d+)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)\b/i);
  if (relMatch) {
    const num = Number(relMatch[1]);
    const unit = relMatch[2].toLowerCase();
    const mult = unit.startsWith('h') ? 3600_000 : unit.startsWith('m') ? 60_000 : 1000;
    if (num > 0) {
      return new Date(now + num * mult).toISOString();
    }
  }
  return null;
}

function isQuotaOrRateLimitError({ errorMessage, errorCode, now = Date.now() } = {}) {
  const combined = [errorCode, errorMessage].filter(Boolean).join(' ');
  if (!combined.trim()) {
    return { isQuotaError: false, retryAfterIso: null, reason: null };
  }
  for (const pattern of QUOTA_ERROR_PATTERNS) {
    if (pattern.test(combined)) {
      const retryAfterIso = extractRetryAfterIso(combined, now);
      return {
        isQuotaError: true,
        retryAfterIso,
        reason: String(errorMessage || errorCode).trim().slice(0, 240),
      };
    }
  }
  return { isQuotaError: false, retryAfterIso: null, reason: null };
}

function buildFallbackTarget(primary, fallback) {
  if (!fallback || typeof fallback !== 'object') return null;
  const targetAgent = String(fallback.agent || primary.agent || '').trim();
  const targetModel = fallback.model !== undefined ? fallback.model : primary.model;
  if (!targetAgent) return null;
  // Must differ in either agent, model, or reasoningEffort to be a meaningful fallback
  const sameAgent = targetAgent === primary.agent;
  const sameModel = (targetModel || null) === (primary.model || null);
  const sameEffort = (fallback.reasoningEffort || null) === (primary.reasoningEffort || null);
  if (sameAgent && sameModel && sameEffort) return null;

  return {
    agent: targetAgent,
    model: targetModel || null,
    reasoningEffort:
      fallback.reasoningEffort !== undefined
        ? fallback.reasoningEffort
        : sameAgent
        ? primary.reasoningEffort || null
        : null,
    projectPath: fallback.projectPath || primary.projectPath || '',
    projectId: fallback.projectId !== undefined ? fallback.projectId : sameAgent ? primary.projectId || null : null,
    sessionId: fallback.sessionId !== undefined ? fallback.sessionId : sameAgent ? primary.sessionId || null : null,
    mode: fallback.mode || primary.mode || 'ask',
    sandbox: fallback.sandbox || primary.sandbox,
    fastMode: fallback.fastMode !== undefined ? Boolean(fallback.fastMode) : Boolean(primary.fastMode),
    requireReply: fallback.requireReply !== undefined ? Boolean(fallback.requireReply) : Boolean(primary.requireReply),
    deepseekDesktop:
      fallback.deepseekDesktop !== undefined
        ? Boolean(fallback.deepseekDesktop)
        : targetAgent === 'deepseek'
        ? Boolean(primary.deepseekDesktop)
        : false,
  };
}

function resolveEffectiveTarget({
  primary,
  fallback = null,
  quotaReport = {},
  minRemainingPct = null,
  onQuotaShortage = 'wait_quota',
  usedFallback = false,
  now = Date.now(),
} = {}) {
  const primaryEval = evaluateQuotaReadiness({
    agent: primary.agent,
    quotaReport,
    minRemainingPct,
    now,
  });

  if (primaryEval.ready) {
    return {
      action: 'dispatch_primary',
      target: { ...primary },
      nextCheckAt: null,
      waitReason: null,
      usedFallback: false,
      evaluation: primaryEval,
    };
  }

  const policy = onQuotaShortage || 'wait_quota';
  const fallbackTarget = buildFallbackTarget(primary, fallback);

  if (policy === 'pause_confirm') {
    const hint = fallbackTarget
      ? `（可选择切换备用：${agentLabel(fallbackTarget.agent)}${fallbackTarget.model ? ` / ${fallbackTarget.model}` : ''}，或改为等待额度恢复）`
      : '（可选择等待额度恢复或强制继续）';
    return {
      action: 'pause_confirm',
      target: null,
      nextCheckAt: primaryEval.nextCheckAt,
      waitReason: `${primaryEval.reason}，已按预设暂停等待你的确认${hint}`,
      usedFallback: false,
      evaluation: primaryEval,
    };
  }

  if (policy === 'auto_fallback' && fallbackTarget && !usedFallback) {
    const sameAgent = fallbackTarget.agent === primary.agent;
    if (sameAgent) {
      // Switching to a lighter model on the same agent works when remaining > 0 (low warning),
      // but cannot bypass a hard 0% exhausted window.
      if (!primaryEval.exhausted) {
        return {
          action: 'dispatch_fallback',
          target: fallbackTarget,
          nextCheckAt: null,
          waitReason: `${primaryEval.reason}，已按预设自动降级为同端备用模型 ${fallbackTarget.model || '默认'}`,
          usedFallback: true,
          evaluation: primaryEval,
        };
      }
      return {
        action: 'wait_quota',
        target: null,
        nextCheckAt: primaryEval.nextCheckAt,
        waitReason: `${primaryEval.reason}，同端备用模型亦受 0% 窗口限制，自动等待重置后继续`,
        usedFallback: false,
        evaluation: primaryEval,
      };
    }

    const fbEval = evaluateQuotaReadiness({
      agent: fallbackTarget.agent,
      quotaReport,
      minRemainingPct,
      now,
    });
    if (fbEval.ready) {
      return {
        action: 'dispatch_fallback',
        target: fallbackTarget,
        nextCheckAt: null,
        waitReason: `${primaryEval.reason}，已按预设自动切换至备用 ${agentLabel(fallbackTarget.agent)}${
          fallbackTarget.model ? ` (${fallbackTarget.model})` : ''
        }`,
        usedFallback: true,
        evaluation: primaryEval,
      };
    }

    // Both primary and fallback unavailable -> wait for whichever resets sooner
    const earliestNext =
      primaryEval.nextCheckAt && fbEval.nextCheckAt
        ? Date.parse(primaryEval.nextCheckAt) <= Date.parse(fbEval.nextCheckAt)
          ? primaryEval.nextCheckAt
          : fbEval.nextCheckAt
        : primaryEval.nextCheckAt || fbEval.nextCheckAt;
    return {
      action: 'wait_quota',
      target: null,
      nextCheckAt: earliestNext,
      waitReason: `${primaryEval.reason}；备用 ${fbEval.reason}，已转为等待任意一方额度恢复`,
      usedFallback: false,
      evaluation: primaryEval,
    };
  }

  return {
    action: 'wait_quota',
    target: null,
    nextCheckAt: primaryEval.nextCheckAt,
    waitReason: `${primaryEval.reason}，等待额度恢复后自动执行`,
    usedFallback: false,
    evaluation: primaryEval,
  };
}

module.exports = {
  RESET_BUFFER_MS,
  DEFAULT_POLL_BACKOFF_MS,
  RUNTIME_QUOTA_BACKOFF_MS,
  evaluateQuotaReadiness,
  isQuotaOrRateLimitError,
  buildFallbackTarget,
  resolveEffectiveTarget,
};
