'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  normalizeTimeText,
  splitDatetimeLocalValue,
  combineDateAndTimeValue,
  fromDatetimeLocalValue,
  toDatetimeLocalValue,
} = require('../src/web/planner');

describe('planner editable schedule time helpers', () => {
  it('normalizes flexible hand-typed 24h time inputs including full-width chars', () => {
    assert.equal(normalizeTimeText('12:00'), '12:00');
    assert.equal(normalizeTimeText('1200'), '12:00');
    assert.equal(normalizeTimeText('12：00'), '12:00');
    assert.equal(normalizeTimeText('１２：０５'), '12:05');
    assert.equal(normalizeTimeText('9:5'), '09:05');
    assert.equal(normalizeTimeText('930'), '09:30');
    assert.equal(normalizeTimeText('9.30'), '09:30');
    assert.equal(normalizeTimeText('12'), '12:00');
    assert.equal(normalizeTimeText('0'), '00:00');
    assert.equal(normalizeTimeText('23:59:10'), '23:59');
    assert.equal(normalizeTimeText(''), '');
  });

  it('rejects out-of-range or malformed time strings', () => {
    assert.equal(normalizeTimeText('24:00'), null);
    assert.equal(normalizeTimeText('12:60'), null);
    assert.equal(normalizeTimeText('9999'), null);
    assert.equal(normalizeTimeText('abc'), null);
  });

  it('auto-fills local today date when user types time directly without picking date', () => {
    const fixedNow = new Date(2026, 11, 14, 14, 23, 0);
    const res = combineDateAndTimeValue('', '12:00', { now: fixedNow });
    assert.equal(res.error, null);
    assert.equal(res.date, '2026-12-14');
    assert.equal(res.time, '12:00');
    assert.equal(res.value, '2026-12-14T12:00');
  });

  it('combines explicit date + flexible time and validates invalid dates/times', () => {
    const ok = combineDateAndTimeValue('2026-12-15', '930');
    assert.equal(ok.error, null);
    assert.equal(ok.value, '2026-12-15T09:30');

    const badTime = combineDateAndTimeValue('2026-12-15', '25:10');
    assert.ok(badTime.error);
    assert.equal(badTime.value, '');

    const badDate = combineDateAndTimeValue('2026-02-31', '12:00');
    assert.ok(badDate.error);
    assert.equal(badDate.value, '');
  });

  it('round-trips ISO -> split date/time -> ISO accurately', () => {
    const localDate = new Date(2026, 11, 14, 12, 0, 0, 0);
    const localStr = toDatetimeLocalValue(localDate.toISOString());
    assert.equal(localStr, '2026-12-14T12:00');

    const parts = splitDatetimeLocalValue(localStr);
    assert.deepEqual(parts, { date: '2026-12-14', time: '12:00' });

    const iso = fromDatetimeLocalValue(`${parts.date}T${parts.time}`);
    assert.equal(iso, localDate.toISOString());
  });

  it('exposes split date + hand-typed time inputs in index.html', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'web', 'index.html'), 'utf8');
    assert.ok(html.includes('id="dispatchRunAtDate" type="date"'));
    assert.ok(html.includes('id="dispatchRunAtTime" type="text"'));
    assert.ok(html.includes('id="commonTimePresets"'));
    assert.ok(!html.includes('id="dispatchRunAtInput" type="datetime-local"'));
  });
});
