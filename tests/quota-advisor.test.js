'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  buildCodexQuotaSnapshot,
  buildAgyQuotaSnapshot,
  buildQuotaReport,
} = require('../src/quota/quota-advisor');

describe('quota-advisor', () => {
  const now = Date.parse('2026-12-10T07:00:00.000Z');
  const futureReset = new Date(now + 3 * 3600 * 1000).toISOString();
  const pastReset = new Date(now - 60 * 1000).toISOString();

  it('reports ok and recommends codex when both 5h and weekly remaining >= threshold', () => {
    const codexSnapshot = buildCodexQuotaSnapshot({
      now,
      scanResult: {
        rollingCounts: { fiveHour: 4, weekly: 25 },
        latestRateLimits: {
          timestamp: '2026-12-10T06:50:00.000Z',
          planType: 'team',
          primary: { usedPercent: 23, remainingPct: 77, windowMinutes: 300, resetAt: futureReset },
          secondary: { usedPercent: 45, remainingPct: 55, windowMinutes: 10080, resetAt: futureReset },
        },
      },
      settings: { agent: 'codex', warnThresholdPct: 15 },
    });

    const agySnapshot = buildAgyQuotaSnapshot({
      now,
      localRuns: [],
      settings: { agent: 'agy', warnThresholdPct: 15 },
    });

    const report = buildQuotaReport({
      codexSnapshot,
      agySnapshot,
      settings: { warnThresholdPct: 15 },
    });

    assert.equal(report.codex.fiveHour.remainingPct, 77);
    assert.equal(report.codex.weekly.remainingPct, 55);
    assert.equal(report.advisory.level, 'ok');
    assert.equal(report.advisory.recommendedExecutor, 'codex');
    assert.equal(report.advisory.autoSwitched, false);
    assert.equal(report.advisory.requiresUserConfirmation, true);
  });

  it('warns and recommends agy without auto-switching when 5h remaining < 15%', () => {
    const codexSnapshot = buildCodexQuotaSnapshot({
      now,
      scanResult: {
        rollingCounts: { fiveHour: 20, weekly: 50 },
        latestRateLimits: {
          timestamp: '2026-12-10T06:55:00.000Z',
          primary: { usedPercent: 90, remainingPct: 10, windowMinutes: 300, resetAt: futureReset },
          secondary: { usedPercent: 50, remainingPct: 50, windowMinutes: 10080, resetAt: futureReset },
        },
      },
      settings: { agent: 'codex', warnThresholdPct: 15 },
    });

    const report = buildQuotaReport({
      codexSnapshot,
      agySnapshot: buildAgyQuotaSnapshot({ now, localRuns: [], settings: { agent: 'agy' } }),
      settings: { warnThresholdPct: 15 },
    });

    assert.equal(report.advisory.level, 'warning');
    assert.equal(report.advisory.recommendedExecutor, 'agy');
    assert.deepEqual(report.advisory.options, ['switch_to_agy', 'split_task', 'continue_codex']);
    assert.equal(report.advisory.autoSwitched, false);
    assert.equal(report.advisory.requiresUserConfirmation, true);
  });

  it('warns when weekly remaining drops below threshold even if 5h is healthy', () => {
    const codexSnapshot = buildCodexQuotaSnapshot({
      now,
      scanResult: {
        rollingCounts: { fiveHour: 2, weekly: 200 },
        latestRateLimits: {
          timestamp: '2026-12-10T06:55:00.000Z',
          primary: { usedPercent: 10, remainingPct: 90, windowMinutes: 300, resetAt: futureReset },
          secondary: { usedPercent: 89, remainingPct: 11, windowMinutes: 10080, resetAt: futureReset },
        },
      },
      settings: { agent: 'codex', warnThresholdPct: 15 },
    });

    const report = buildQuotaReport({
      codexSnapshot,
      agySnapshot: buildAgyQuotaSnapshot({ now, localRuns: [], settings: { agent: 'agy' } }),
      settings: { warnThresholdPct: 15 },
    });

    assert.equal(report.advisory.level, 'warning');
    assert.equal(report.advisory.recommendedExecutor, 'agy');
    assert.match(report.advisory.message, /weekly|7/i);
  });

  it('marks critical when codex quota is exhausted (0% remaining)', () => {
    const codexSnapshot = buildCodexQuotaSnapshot({
      now,
      scanResult: {
        rollingCounts: { fiveHour: 30, weekly: 210 },
        latestRateLimits: {
          timestamp: '2026-12-10T06:58:00.000Z',
          primary: { usedPercent: 100, remainingPct: 0, windowMinutes: 300, resetAt: futureReset },
          secondary: { usedPercent: 80, remainingPct: 20, windowMinutes: 10080, resetAt: futureReset },
        },
      },
      settings: { agent: 'codex', warnThresholdPct: 15 },
    });

    const report = buildQuotaReport({
      codexSnapshot,
      agySnapshot: buildAgyQuotaSnapshot({ now, localRuns: [], settings: { agent: 'agy' } }),
      settings: { warnThresholdPct: 15 },
    });

    assert.equal(report.advisory.level, 'critical');
    assert.equal(report.advisory.recommendedExecutor, 'agy');
    assert.equal(report.advisory.autoSwitched, false);
  });

  it('treats expired reset windows as reset (100% remaining) and respects manualOverride', () => {
    const resetSnap = buildCodexQuotaSnapshot({
      now,
      scanResult: {
        rollingCounts: { fiveHour: 0, weekly: 10 },
        latestRateLimits: {
          timestamp: '2026-12-09T06:58:00.000Z',
          primary: { usedPercent: 95, remainingPct: 5, windowMinutes: 300, resetAt: pastReset },
          secondary: { usedPercent: 40, remainingPct: 60, windowMinutes: 10080, resetAt: futureReset },
        },
      },
      settings: { agent: 'codex', warnThresholdPct: 15 },
    });
    assert.equal(resetSnap.fiveHour.remainingPct, 100);
    assert.equal(resetSnap.fiveHour.windowReset, true);

    const overrideSnap = buildAgyQuotaSnapshot({
      now,
      localRuns: [{ startedAt: '2026-12-10T06:30:00.000Z', status: 'succeeded' }],
      settings: {
        agent: 'agy',
        fiveHourLimit: 50,
        weeklyLimit: 500,
        manualOverride: { fiveHourRemainingPct: 82, weeklyRemainingPct: 91 },
      },
    });
    assert.equal(overrideSnap.source, 'manual_override');
    assert.equal(overrideSnap.fiveHour.remainingPct, 82);
    assert.equal(overrideSnap.weekly.remainingPct, 91);
    assert.equal(overrideSnap.fiveHour.used, 1);
  });
});
