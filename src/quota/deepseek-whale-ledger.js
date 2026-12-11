'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const MONEY_SCALE = 100_000_000;
const LEDGER_LIMIT_BYTES = 8 * 1024 * 1024;
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
const TRACKED_MODELS = new Set([
  'deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp', 'deepseek-v4-pro',
]);

// Official DeepSeek pricing uses Beijing weekday hours, excluding Chinese public holidays.
// https://api-docs.deepseek.com/quick_start/pricing/
const HOLIDAYS = {
  '2026': ['01-01/01-03', '02-15/02-23', '04-04/04-06', '05-01/05-05', '06-19/06-21', '09-25/09-27', '10-01/10-07'],
  '2027': ['01-01/01-03', '02-05/02-13', '04-03/04-05', '05-01/05-05', '06-09/06-09', '09-15/09-15', '10-01/10-07'],
};

function beijingTime(timestamp) {
  return new Date(timestamp + BEIJING_OFFSET_MS);
}

function getPricingPeriod(time) {
  const hour = time.getUTCHours();
  const weekday = time.getUTCDay();
  if (weekday === 0 || weekday === 6 || !((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18))) {
    return 'offPeak';
  }
  const date = time.toISOString().slice(0, 10);
  const holidays = HOLIDAYS[date.slice(0, 4)];
  if (!holidays) return 'unknown';
  const monthDay = date.slice(5);
  return holidays.some((range) => {
    const [start, end] = range.split('/');
    return monthDay >= start && monthDay <= end;
  }) ? 'offPeak' : 'peak';
}

async function readWhaleLedger(dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')) {
  for (const relativePath of ['.dshw-usage.json', 'profiles/web/.dshw-usage.json']) {
    let handle;
    try {
      handle = await fs.open(path.join(dshHome, relativePath), 'r');
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > LEDGER_LIMIT_BYTES) continue;
      const ledger = JSON.parse(await handle.readFile('utf8'));
      if (ledger?.accounting?.version === 1 || Array.isArray(ledger?.events)) return ledger;
    } catch {
      // The widget is optional and the ledger may not have been initialized yet.
    } finally {
      await handle?.close().catch(() => {});
    }
  }
  return null;
}

function summarizeWhaleLedger(ledger, now = Date.now()) {
  const localNow = beijingTime(now);
  const day = localNow.toISOString().slice(0, 10);
  const pricingPeriod = getPricingPeriod(localNow);

  let balance = null;
  const accounting = ledger?.accounting;
  const book = accounting?.version === 1 && accounting.books?.[accounting.active];
  if (book && ['CNY', 'USD'].includes(book.currency) && Number.isSafeInteger(book.lastAt) &&
      book.lastAt > 0 && book.lastAt <= now) {
    const lastDate = beijingTime(book.lastAt).toISOString().slice(0, 10);
    const row = book.days?.[lastDate];
    if (row?.lastAt === book.lastAt && Number.isSafeInteger(row.lastUnits)) {
      balance = {
        status: 'cached', source: 'whale_ledger', updatedAt: new Date(book.lastAt).toISOString(),
        balances: [{ currency: book.currency, totalBalance: (row.lastUnits / MONEY_SCALE).toFixed(8).replace(/0+$/, '').replace(/\.$/, '') }],
      };
    }
  }

  // Widget event costs are estimates in CNY, attributed to the end of each recorded turn.
  const totals = { peak: 0, offPeak: 0, unknown: 0 };
  let eventsCount = 0;
  for (const event of Array.isArray(ledger?.events) ? ledger.events : []) {
    if (typeof event?.model !== 'string' || !TRACKED_MODELS.has(event.model.toLowerCase()) ||
        !Number.isSafeInteger(event.ts) || event.ts <= 0 || event.ts > now ||
        !Number.isFinite(event.cost) || event.cost < 0) continue;
    const units = Math.round(event.cost * MONEY_SCALE);
    if (!Number.isSafeInteger(units)) continue;
    const time = beijingTime(event.ts);
    if (time.toISOString().slice(0, 10) !== day) continue;
    totals[getPricingPeriod(time)] += units;
    eventsCount += 1;
  }
  const usage = eventsCount ? {
    currency: 'CNY', peak: totals.peak / MONEY_SCALE, offPeak: totals.offPeak / MONEY_SCALE,
    unknown: totals.unknown / MONEY_SCALE,
  } : null;
  return { balance, pricingPeriod, usage };
}

module.exports = { readWhaleLedger, summarizeWhaleLedger };
