'use strict';

const { FIVE_HOURS_MS, SEVEN_DAYS_MS } = require('./codex-log-parser');

function clampPct(value) {
  if (typeof value !== 'number' || Number.isNaN(value)) return null;
  return Math.max(0, Math.min(100, Math.round(value * 100) / 100));
}

function countRunsInWindows(localRuns = [], now = Date.now()) {
  let fiveHour = 0;
  let weekly = 0;
  for (const run of localRuns) {
    const ts = Date.parse(run.startedAt || run.started_at || '');
    if (Number.isNaN(ts) || ts > now + 60000) continue;
    const age = now - ts;
    if (age <= FIVE_HOURS_MS) fiveHour += 1;
    if (age <= SEVEN_DAYS_MS) weekly += 1;
  }
  return { fiveHour, weekly };
}

function pickRateLimitWindows(rateLimits) {
  if (!rateLimits) return { fiveHourWindow: null, weeklyWindow: null };
  const candidates = [rateLimits.primary, rateLimits.secondary].filter(Boolean);
  let fiveHourWindow = candidates.find((w) => w.windowMinutes && w.windowMinutes <= 360) || null;
  let weeklyWindow = candidates.find((w) => w.windowMinutes && w.windowMinutes >= 1440) || null;
  if (!fiveHourWindow && rateLimits.primary) fiveHourWindow = rateLimits.primary;
  if (!weeklyWindow && rateLimits.secondary) weeklyWindow = rateLimits.secondary;
  return { fiveHourWindow, weeklyWindow };
}

function evaluateRateLimitWindow(win, usedCount, limit, now) {
  if (!win) {
    return buildEstimatedWindow(usedCount, limit);
  }
  const resetMs = win.resetAt ? Date.parse(win.resetAt) : NaN;
  const hasReset = !Number.isNaN(resetMs) && resetMs <= now;
  if (hasReset) {
    return {
      used: 0,
      limit: limit ?? null,
      usedPct: 0,
      remainingPct: 100,
      resetAt: win.resetAt,
      windowReset: true,
    };
  }
  const usedPct = clampPct(win.usedPercent);
  const remainingPct = win.remainingPct != null ? clampPct(win.remainingPct) : clampPct(100 - usedPct);
  return {
    used: usedCount,
    limit: limit ?? null,
    usedPct,
    remainingPct,
    resetAt: win.resetAt || null,
    windowReset: false,
  };
}

function buildEstimatedWindow(usedCount, limit) {
  if (typeof limit === 'number' && limit > 0) {
    const usedPct = clampPct((usedCount / limit) * 100);
    const remainingPct = clampPct(100 - usedPct);
    return {
      used: usedCount,
      limit,
      usedPct,
      remainingPct,
      resetAt: null,
      windowReset: false,
    };
  }
  return {
    used: usedCount,
    limit: null,
    usedPct: null,
    remainingPct: null,
    resetAt: null,
    windowReset: false,
  };
}

function applyManualOverride(baseSnapshot, manualOverride) {
  if (!manualOverride || typeof manualOverride !== 'object') return baseSnapshot;
  const next = {
    ...baseSnapshot,
    source: 'manual_override',
    fiveHour: { ...baseSnapshot.fiveHour },
    weekly: { ...baseSnapshot.weekly },
  };

  if (typeof manualOverride.fiveHourRemainingPct === 'number') {
    const rem = clampPct(manualOverride.fiveHourRemainingPct);
    next.fiveHour.remainingPct = rem;
    next.fiveHour.usedPct = clampPct(100 - rem);
    next.fiveHour.windowReset = false;
  }
  if (typeof manualOverride.weeklyRemainingPct === 'number') {
    const rem = clampPct(manualOverride.weeklyRemainingPct);
    next.weekly.remainingPct = rem;
    next.weekly.usedPct = clampPct(100 - rem);
    next.weekly.windowReset = false;
  }
  if (manualOverride.fiveHourResetAt) {
    next.fiveHour.resetAt = manualOverride.fiveHourResetAt;
  }
  if (manualOverride.weeklyResetAt) {
    next.weekly.resetAt = manualOverride.weeklyResetAt;
  }
  return next;
}

function buildCodexQuotaSnapshot({ scanResult = {}, settings = {}, localRuns = [], now = Date.now() } = {}) {
  const rolling = scanResult.rollingCounts || { fiveHour: 0, weekly: 0 };
  const localCounts = countRunsInWindows(localRuns, now);
  const usedFiveHour = Math.max(rolling.fiveHour || 0, localCounts.fiveHour);
  const usedWeekly = Math.max(rolling.weekly || 0, localCounts.weekly);

  const latest = scanResult.latestRateLimits || null;
  let source = 'local_activity';
  let fiveHour;
  let weekly;

  if (latest) {
    source = 'codex_logs';
    const { fiveHourWindow, weeklyWindow } = pickRateLimitWindows(latest);
    fiveHour = evaluateRateLimitWindow(fiveHourWindow, usedFiveHour, settings.fiveHourLimit, now);
    weekly = evaluateRateLimitWindow(weeklyWindow, usedWeekly, settings.weeklyLimit, now);
  } else if (settings.fiveHourLimit || settings.weeklyLimit) {
    source = 'estimated_rolling';
    fiveHour = buildEstimatedWindow(usedFiveHour, settings.fiveHourLimit);
    weekly = buildEstimatedWindow(usedWeekly, settings.weeklyLimit);
  } else {
    fiveHour = buildEstimatedWindow(usedFiveHour, null);
    weekly = buildEstimatedWindow(usedWeekly, null);
  }

  const base = {
    agent: 'codex',
    source,
    planType: latest ? latest.planType || null : null,
    fiveHour,
    weekly,
    updatedAt: (latest && latest.timestamp) || new Date(now).toISOString(),
  };

  return applyManualOverride(base, settings.manualOverride);
}

function buildAgyQuotaSnapshot({ settings = {}, localRuns = [], now = Date.now() } = {}) {
  const counts = countRunsInWindows(localRuns, now);
  const hasLimits = Boolean(settings.fiveHourLimit || settings.weeklyLimit);
  const base = {
    agent: 'agy',
    source: hasLimits ? 'configured_limits' : 'local_activity',
    planType: null,
    fiveHour: buildEstimatedWindow(counts.fiveHour, settings.fiveHourLimit),
    weekly: buildEstimatedWindow(counts.weekly, settings.weeklyLimit),
    updatedAt: settings.updatedAt || new Date(now).toISOString(),
  };
  return applyManualOverride(base, settings.manualOverride);
}

function buildQuotaReport({ codexSnapshot, agySnapshot, settings = {} } = {}) {
  const thresholdPct =
    typeof settings.warnThresholdPct === 'number'
      ? settings.warnThresholdPct
      : typeof settings?.codex?.warnThresholdPct === 'number'
      ? settings.codex.warnThresholdPct
      : 15;

  const fiveRem = codexSnapshot?.fiveHour?.remainingPct;
  const weekRem = codexSnapshot?.weekly?.remainingPct;

  const lowReasons = [];
  let exhausted = false;

  if (typeof fiveRem === 'number') {
    if (fiveRem <= 0) {
      exhausted = true;
      lowReasons.push('5-hour window exhausted (0% remaining)');
    } else if (fiveRem < thresholdPct) {
      lowReasons.push(`5-hour window low (${fiveRem}% remaining < ${thresholdPct}%)`);
    }
  }

  if (typeof weekRem === 'number') {
    if (weekRem <= 0) {
      exhausted = true;
      lowReasons.push('weekly 7-day window exhausted (0% remaining)');
    } else if (weekRem < thresholdPct) {
      lowReasons.push(`weekly 7-day window low (${weekRem}% remaining < ${thresholdPct}%)`);
    }
  }

  let advisory;
  if (exhausted) {
    advisory = {
      level: 'critical',
      reason: 'codex_quota_exhausted',
      message: `Codex quota exhausted: ${lowReasons.join('; ')}. Recommend switching execution to Antigravity (AGY) or splitting the task — awaiting user confirmation.`,
      recommendedExecutor: 'agy',
      requiresUserConfirmation: true,
      autoSwitched: false,
      options: ['switch_to_agy', 'split_task', 'continue_codex'],
    };
  } else if (lowReasons.length > 0) {
    advisory = {
      level: 'warning',
      reason: 'codex_quota_low',
      message: `Codex quota warning: ${lowReasons.join('; ')}. Recommend switching execution to Antigravity (AGY) or splitting the task — awaiting user confirmation.`,
      recommendedExecutor: 'agy',
      requiresUserConfirmation: true,
      autoSwitched: false,
      options: ['switch_to_agy', 'split_task', 'continue_codex'],
    };
  } else {
    advisory = {
      level: 'ok',
      reason: 'codex_quota_healthy',
      message: 'Codex 5-hour and weekly quotas are within healthy thresholds.',
      recommendedExecutor: 'codex',
      requiresUserConfirmation: true,
      autoSwitched: false,
      options: ['continue_codex', 'switch_to_agy', 'split_task'],
    };
  }

  return {
    codex: codexSnapshot,
    agy: agySnapshot,
    thresholdPct,
    advisory,
  };
}

module.exports = {
  buildCodexQuotaSnapshot,
  buildAgyQuotaSnapshot,
  buildQuotaReport,
};
