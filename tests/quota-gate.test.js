'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  evaluateQuotaReadiness,
  isQuotaOrRateLimitError,
  resolveEffectiveTarget,
} = require('../src/scheduler/quota-gate');

describe('quota-gate', () => {
  const baseNow = Date.parse('2026-12-14T10:00:00.000Z');

  it('evaluates Codex and AGY 5h/weekly windows, honors expired resetAt, and computes nextCheckAt', () => {
    const report = {
      thresholdPct: 15,
      codex: {
        fiveHour: { remainingPct: 4, resetAt: '2026-12-14T12:00:00.000Z' },
        weekly: { remainingPct: 60, resetAt: '2026-12-20T00:00:00.000Z' },
      },
      agy: {
        fiveHour: { remainingPct: 0, resetAt: '2026-12-14T09:50:00.000Z' }, // already expired -> treated as reset (100%)
        weekly: { remainingPct: 80, resetAt: '2026-12-20T00:00:00.000Z' },
      },
      deepseek: {
        status: 'available',
        funded: true,
        balances: [{ currency: 'CNY', totalBalance: '12.50' }],
      },
    };

    const codexEval = evaluateQuotaReadiness({ agent: 'codex', quotaReport: report, now: baseNow });
    assert.equal(codexEval.ready, false);
    assert.equal(codexEval.resetAt, '2026-12-14T12:00:00.000Z');
    // 15s buffer after 5h resetAt
    assert.equal(codexEval.nextCheckAt, '2026-12-14T12:00:15.000Z');
    assert.match(codexEval.reason, /5h|5 小时/);

    const agyEval = evaluateQuotaReadiness({ agent: 'agy', quotaReport: report, now: baseNow });
    assert.equal(agyEval.ready, true);
    // 5h window reset from 0% -> 100%, so effective minimum across 5h & weekly is weekly 80%
    assert.equal(agyEval.remainingPct, 80);

    const dsEval = evaluateQuotaReadiness({ agent: 'deepseek', quotaReport: report, now: baseNow });
    assert.equal(dsEval.ready, true);
  });

  it('marks DeepSeek unavailable when balance is explicitly unfunded or zero', () => {
    const report = {
      thresholdPct: 15,
      deepseek: {
        status: 'available',
        funded: false,
        balances: [{ currency: 'CNY', totalBalance: '0.00' }],
      },
    };
    const evalRes = evaluateQuotaReadiness({ agent: 'deepseek', quotaReport: report, now: baseNow });
    assert.equal(evalRes.ready, false);
    assert.match(evalRes.reason, /余额/);
    assert.ok(Date.parse(evalRes.nextCheckAt) > baseNow);
  });

  it('classifies runtime quota / rate-limit errors while ignoring normal code errors', () => {
    assert.equal(
      isQuotaOrRateLimitError({ errorMessage: 'HTTP 429 RESOURCE_EXHAUSTED: quota exceeded' }).isQuotaError,
      true
    );
    assert.equal(
      isQuotaOrRateLimitError({ errorMessage: "You've hit your usage limit. Try again at 2026-12-14T13:30:00Z." }).isQuotaError,
      true
    );
    assert.equal(
      isQuotaOrRateLimitError({ errorMessage: "You've hit your usage limit. Try again at 2026-12-14T13:30:00Z." }).retryAfterIso,
      '2026-12-14T13:30:00.000Z'
    );
    assert.equal(
      isQuotaOrRateLimitError({ errorMessage: 'Insufficient Balance for DeepSeek API' }).isQuotaError,
      true
    );
    assert.equal(
      isQuotaOrRateLimitError({ errorMessage: 'SyntaxError: Unexpected token in src/app.js' }).isQuotaError,
      false
    );
  });

  it('resolves auto_fallback, wait_quota, and pause_confirm policies cleanly', () => {
    const lowCodexReport = {
      thresholdPct: 15,
      codex: {
        fiveHour: { remainingPct: 2, resetAt: '2026-12-14T12:00:00.000Z' },
        weekly: { remainingPct: 40 },
      },
      agy: {
        fiveHour: { remainingPct: 85, resetAt: '2026-12-14T14:00:00.000Z' },
        weekly: { remainingPct: 90 },
      },
    };
    const primary = { agent: 'codex', model: 'gpt-6.2-sol', reasoningEffort: 'xhigh', projectPath: 'D:\\P' };
    const fallback = { agent: 'agy', model: 'gemini-4-pro' };

    // 1. auto_fallback switches to ready fallback
    const autoRes = resolveEffectiveTarget({
      primary,
      fallback,
      quotaReport: lowCodexReport,
      onQuotaShortage: 'auto_fallback',
      now: baseNow,
    });
    assert.equal(autoRes.action, 'dispatch_fallback');
    assert.equal(autoRes.target.agent, 'agy');
    assert.equal(autoRes.target.model, 'gemini-4-pro');
    assert.equal(autoRes.target.projectPath, 'D:\\P');
    assert.equal(autoRes.usedFallback, true);

    // 2. wait_quota holds until resetAt
    const waitRes = resolveEffectiveTarget({
      primary,
      fallback,
      quotaReport: lowCodexReport,
      onQuotaShortage: 'wait_quota',
      now: baseNow,
    });
    assert.equal(waitRes.action, 'wait_quota');
    assert.equal(waitRes.nextCheckAt, '2026-12-14T12:00:15.000Z');

    // 3. pause_confirm waits for user approval
    const pauseRes = resolveEffectiveTarget({
      primary,
      fallback,
      quotaReport: lowCodexReport,
      onQuotaShortage: 'pause_confirm',
      now: baseNow,
    });
    assert.equal(pauseRes.action, 'pause_confirm');
    assert.match(pauseRes.waitReason, /Codex/i);

    // 4. Same-agent fallback (e.g. gpt-6.2-sol -> gpt-6.1-sol) is allowed when primary is low (not 0%)
    const sameAgentFallback = resolveEffectiveTarget({
      primary,
      fallback: { agent: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'medium' },
      quotaReport: lowCodexReport,
      onQuotaShortage: 'auto_fallback',
      now: baseNow,
    });
    assert.equal(sameAgentFallback.action, 'dispatch_fallback');
    assert.equal(sameAgentFallback.target.model, 'gpt-6.1-sol');

    // 5. When primary is completely exhausted (0%), same-agent fallback degrades to wait_quota
    const zeroCodexReport = {
      thresholdPct: 15,
      codex: {
        fiveHour: { remainingPct: 0, resetAt: '2026-12-14T12:00:00.000Z' },
        weekly: { remainingPct: 40 },
      },
    };
    const zeroSameAgent = resolveEffectiveTarget({
      primary,
      fallback: { agent: 'codex', model: 'gpt-6.1-sol' },
      quotaReport: zeroCodexReport,
      onQuotaShortage: 'auto_fallback',
      now: baseNow,
    });
    assert.equal(zeroSameAgent.action, 'wait_quota');
  });
});
