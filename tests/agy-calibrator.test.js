'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createAgyCalibrator,
  computeAgyEstimate,
} = require('../src/quota/agy-calibrator');

describe('agy-calibrator', () => {
  let tmpDir;
  let logPath;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-agy-cal-'));
    logPath = path.join(tmpDir, 'agy-quota-calibration.jsonl');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('persists manual calibration entries to JSONL log and holds exact anchor after 1 calibration', () => {
    const cal = createAgyCalibrator({ logPath });

    const entry = cal.recordCalibration({
      fiveHourRemainingPct: 80,
      weeklyRemainingPct: 92,
      totalSteps: 1000,
      totalRuns: 3,
      note: '首次手动标定',
      timestamp: '2026-12-10T09:00:00.000Z',
    });

    assert.ok(entry.id);
    assert.equal(fs.existsSync(logPath), true);

    const est = cal.estimate({
      totalSteps: 1010,
      totalRuns: 4,
      now: Date.parse('2026-12-10T09:20:00.000Z'),
    });

    assert.equal(est.fiveHour.remainingPct, 80);
    assert.equal(est.fiveHour.samplesCount, 0);
    assert.equal(est.fiveHour.stepsSinceAnchor, 10);
    assert.equal(est.weekly.remainingPct, 92);
  });

  it('learns burn rate per step from two calibrations and dynamically estimates usage between calibrations', () => {
    const cal = createAgyCalibrator({ logPath });

    // Calibration 1: 100% at step 1000
    cal.recordCalibration({
      fiveHourRemainingPct: 100,
      weeklyRemainingPct: 90,
      totalSteps: 1000,
      totalRuns: 0,
      timestamp: '2026-12-10T08:00:00.000Z',
    });

    // Calibration 2: 80% at step 1040 -> 20% consumed over 40 steps = 0.5% / step
    cal.recordCalibration({
      fiveHourRemainingPct: 80,
      weeklyRemainingPct: 86,
      totalSteps: 1040,
      totalRuns: 2,
      timestamp: '2026-12-10T09:00:00.000Z',
    });

    // After 20 more steps (totalSteps = 1060): expect 80 - 20 * 0.5 = 70%
    const est = cal.estimate({
      totalSteps: 1060,
      totalRuns: 3,
      now: Date.parse('2026-12-10T09:30:00.000Z'),
    });

    assert.equal(est.fiveHour.pctPerStep, 0.5);
    assert.equal(est.fiveHour.samplesCount, 1);
    assert.equal(est.fiveHour.estimatedDrop, 10);
    assert.equal(est.fiveHour.remainingPct, 70);
    assert.equal(est.fiveHour.basis, 'steps');

    // Weekly: 4% over 40 steps = 0.1% / step -> 86 - 20 * 0.1 = 84%
    assert.equal(est.weekly.pctPerStep, 0.1);
    assert.equal(est.weekly.remainingPct, 84);
  });

  it('accepts instant user correction (including reset jumps back to 100%) without corrupting learned burn rate', () => {
    const entries = [
      {
        timestamp: '2026-12-10T05:00:00.000Z',
        fiveHourRemainingPct: 100,
        totalSteps: 100,
        totalRuns: 0,
      },
      {
        timestamp: '2026-12-10T06:00:00.000Z',
        fiveHourRemainingPct: 60,
        totalSteps: 180,
        totalRuns: 4,
      },
      // Window reset jump: user corrects back to 100% at step 200
      {
        timestamp: '2026-12-10T10:30:00.000Z',
        fiveHourRemainingPct: 100,
        totalSteps: 200,
        totalRuns: 5,
      },
    ];

    // 20 steps after reset correction -> learned rate 40/80 = 0.5%/step -> 100 - 10 = 90%
    const est = computeAgyEstimate(
      entries,
      { totalSteps: 220, totalRuns: 6 },
      { now: Date.parse('2026-12-10T11:00:00.000Z') }
    );

    assert.equal(est.fiveHour.pctPerStep, 0.5);
    assert.equal(est.fiveHour.samplesCount, 1);
    assert.equal(est.fiveHour.remainingPct, 90);
  });

  it('falls back to per-run burn rate when step counts are unchanged', () => {
    const entries = [
      {
        timestamp: '2026-12-10T08:00:00.000Z',
        fiveHourRemainingPct: 100,
        totalSteps: 500,
        totalRuns: 10,
      },
      {
        timestamp: '2026-12-10T09:00:00.000Z',
        fiveHourRemainingPct: 75,
        totalSteps: 500,
        totalRuns: 15,
      },
    ];

    // 25% over 5 runs = 5%/run; 2 more runs -> 75 - 10 = 65%
    const est = computeAgyEstimate(
      entries,
      { totalSteps: 500, totalRuns: 17 },
      { now: Date.parse('2026-12-10T09:30:00.000Z') }
    );

    assert.equal(est.fiveHour.pctPerRun, 5);
    assert.equal(est.fiveHour.basis, 'runs');
    assert.equal(est.fiveHour.remainingPct, 65);
  });
});
