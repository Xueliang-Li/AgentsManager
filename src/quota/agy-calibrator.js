'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { FIVE_HOURS_MS, SEVEN_DAYS_MS } = require('./codex-log-parser');

function clampPct(value) {
  if (typeof value !== 'number' || Number.isNaN(value)) return null;
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

function roundRate(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.round(value * 10000) / 10000;
}

function estimateWindow(entries, currentActivity, { pctField, resetField, windowMs, now }) {
  const valid = entries
    .filter((e) => e && typeof e[pctField] === 'number' && !Number.isNaN(e[pctField]))
    .map((e) => ({
      id: e.id || null,
      timestamp: e.timestamp,
      tsMs: Date.parse(e.timestamp || ''),
      remaining: Number(e[pctField]),
      resetAt: e[resetField] || null,
      totalSteps: Number(e.totalSteps || 0),
      totalRuns: Number(e.totalRuns || 0),
      note: e.note || '',
    }))
    .filter((e) => !Number.isNaN(e.tsMs))
    .sort((a, b) => a.tsMs - b.tsMs);

  if (valid.length === 0) {
    return null;
  }

  let totalStepDeltaPct = 0;
  let totalStepDelta = 0;
  let stepSamples = 0;

  let totalRunDeltaPct = 0;
  let totalRunDelta = 0;
  let runSamples = 0;

  for (let i = 1; i < valid.length; i += 1) {
    const prev = valid[i - 1];
    const curr = valid[i];
    const dt = curr.tsMs - prev.tsMs;
    // Skip reset jumps (curr.remaining >= prev.remaining) or intervals spanning beyond the quota window
    if (dt < 0 || dt > windowMs) continue;
    const deltaPct = prev.remaining - curr.remaining;
    if (deltaPct <= 0) continue;

    const deltaSteps = curr.totalSteps - prev.totalSteps;
    const deltaRuns = curr.totalRuns - prev.totalRuns;

    if (deltaSteps > 0) {
      totalStepDeltaPct += deltaPct;
      totalStepDelta += deltaSteps;
      stepSamples += 1;
    }
    if (deltaRuns > 0) {
      totalRunDeltaPct += deltaPct;
      totalRunDelta += deltaRuns;
      runSamples += 1;
    }
  }

  const pctPerStep = totalStepDelta > 0 ? roundRate(totalStepDeltaPct / totalStepDelta) : null;
  const pctPerRun = totalRunDelta > 0 ? roundRate(totalRunDeltaPct / totalRunDelta) : null;

  const anchor = valid[valid.length - 1];
  const resetMs = anchor.resetAt ? Date.parse(anchor.resetAt) : NaN;
  const hasReset = !Number.isNaN(resetMs) && resetMs <= now;

  const currentSteps = Number(currentActivity?.totalSteps || 0);
  const currentRuns = Number(currentActivity?.totalRuns || 0);
  const stepsSinceAnchor = Math.max(0, currentSteps - anchor.totalSteps);
  const runsSinceAnchor = Math.max(0, currentRuns - anchor.totalRuns);

  if (hasReset) {
    return {
      remainingPct: 100,
      usedPct: 0,
      anchorRemainingPct: anchor.remaining,
      anchorTimestamp: anchor.timestamp,
      estimatedDrop: 0,
      stepsSinceAnchor,
      runsSinceAnchor,
      pctPerStep,
      pctPerRun,
      samplesCount: Math.max(stepSamples, runSamples),
      basis: 'reset',
      resetAt: anchor.resetAt,
      windowReset: true,
    };
  }

  let estimatedDrop = 0;
  let basis = 'anchor';

  if (pctPerStep !== null && stepsSinceAnchor > 0) {
    estimatedDrop = stepsSinceAnchor * pctPerStep;
    basis = 'steps';
  } else if (pctPerRun !== null && runsSinceAnchor > 0) {
    estimatedDrop = runsSinceAnchor * pctPerRun;
    basis = 'runs';
  }

  const remainingPct = clampPct(anchor.remaining - estimatedDrop);
  const usedPct = clampPct(100 - remainingPct);

  return {
    remainingPct,
    usedPct,
    anchorRemainingPct: anchor.remaining,
    anchorTimestamp: anchor.timestamp,
    estimatedDrop: Math.round(estimatedDrop * 10) / 10,
    stepsSinceAnchor,
    runsSinceAnchor,
    pctPerStep,
    pctPerRun,
    samplesCount: Math.max(stepSamples, runSamples),
    basis,
    resetAt: anchor.resetAt,
    windowReset: false,
  };
}

function computeAgyEstimate(entries = [], currentActivity = {}, options = {}) {
  const now = typeof options.now === 'number' ? options.now : Date.now();
  const fiveHour = estimateWindow(entries, currentActivity, {
    pctField: 'fiveHourRemainingPct',
    resetField: 'fiveHourResetAt',
    windowMs: FIVE_HOURS_MS,
    now,
  });
  const weekly = estimateWindow(entries, currentActivity, {
    pctField: 'weeklyRemainingPct',
    resetField: 'weeklyResetAt',
    windowMs: SEVEN_DAYS_MS,
    now,
  });

  return {
    fiveHour,
    weekly,
    calibrationCount: entries.length,
    latestTimestamp: entries.length > 0 ? entries[entries.length - 1].timestamp : null,
  };
}

function createAgyCalibrator({ logPath } = {}) {
  const memoryEntries = [];

  function readEntries() {
    if (!logPath) {
      return [...memoryEntries];
    }
    if (!fs.existsSync(logPath)) {
      return [];
    }
    try {
      const lines = fs.readFileSync(logPath, 'utf8').split(/\r?\n/);
      const parsed = [];
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const obj = JSON.parse(trimmed);
          if (obj && typeof obj === 'object') parsed.push(obj);
        } catch {
          // Ignore malformed log line.
        }
      }
      return parsed;
    } catch {
      return [];
    }
  }

  function recordCalibration({
    fiveHourRemainingPct = null,
    weeklyRemainingPct = null,
    fiveHourResetAt = null,
    weeklyResetAt = null,
    totalSteps = 0,
    totalRuns = 0,
    note = '',
    timestamp = new Date().toISOString(),
  } = {}) {
    const fiveVal =
      fiveHourRemainingPct === '' || fiveHourRemainingPct == null
        ? null
        : clampPct(Number(fiveHourRemainingPct));
    const weekVal =
      weeklyRemainingPct === '' || weeklyRemainingPct == null
        ? null
        : clampPct(Number(weeklyRemainingPct));

    if (fiveVal === null && weekVal === null) {
      throw new Error('请至少输入 5 小时或 7 天剩余百分比中的一项');
    }

    const entry = {
      id: `cal_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`,
      type: 'calibration',
      timestamp,
      fiveHourRemainingPct: fiveVal,
      weeklyRemainingPct: weekVal,
      fiveHourResetAt: fiveHourResetAt || null,
      weeklyResetAt: weeklyResetAt || null,
      totalSteps: Number(totalSteps || 0),
      totalRuns: Number(totalRuns || 0),
      note: String(note || '').trim(),
    };

    if (logPath) {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      fs.appendFileSync(logPath, `${JSON.stringify(entry)}\n`, 'utf8');
    } else {
      memoryEntries.push(entry);
    }

    return entry;
  }

  function listCalibrations({ limit = 30 } = {}) {
    const all = readEntries();
    return all.slice(-Math.max(1, Number(limit) || 30)).reverse();
  }

  function estimate({ totalSteps = 0, totalRuns = 0, now = Date.now() } = {}) {
    const entries = readEntries();
    return computeAgyEstimate(entries, { totalSteps, totalRuns }, { now });
  }

  return {
    logPath: logPath || null,
    readEntries,
    recordCalibration,
    listCalibrations,
    estimate,
  };
}

module.exports = {
  createAgyCalibrator,
  computeAgyEstimate,
};
