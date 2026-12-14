'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify, stripVTControlCharacters } = require('node:util');

const execFileAsync = promisify(execFile);

function findAgyCli() {
  const windows = process.platform === 'win32';
  const binary = windows ? 'agy.exe' : 'agy';
  const directories = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  if (windows && process.env.LOCALAPPDATA) {
    directories.push(path.join(process.env.LOCALAPPDATA, 'agy', 'bin'));
  }
  directories.push(path.join(os.homedir(), '.local', 'bin'));
  for (const directory of directories) {
    const candidate = path.resolve(directory.replace(/^"|"$/g, ''), binary);
    try {
      if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
    } catch {
      // An inaccessible PATH entry does not prevent checking the remaining locations.
    }
  }
  return null;
}

function parseModels(text) {
  const models = [];
  for (const line of stripVTControlCharacters(text).split(/\r?\n/)) {
    // agy models prints the exact dispatch ID and the display name, separated by a tab.
    const match = line.trim().match(/^([\w.-]+(?:\/[\w.-]+)?)\t+(.+)$/);
    if (match && !models.some((model) => model.id === match[1])) {
      models.push({ id: match[1], label: match[2].trim() });
    }
  }
  return models;
}

function parseUsage(text) {
  const result = JSON.parse(text);
  if (result.status !== 'SUCCESS') throw new Error(result.error || 'AGY usage failed');
  const groups = result.command?.data?.groups;
  if (!Array.isArray(groups)) return [];
  return groups.map((group) => ({
    name: group.name || '',
    buckets: (Array.isArray(group.buckets) ? group.buckets : []).flatMap((bucket) => {
      if (typeof bucket.id !== 'string' || !Number.isFinite(bucket.remaining_fraction) ||
          bucket.remaining_fraction < 0 || bucket.remaining_fraction > 1) return [];
      const reset = Date.parse(bucket.reset_time);
      return [{
        id: bucket.id,
        window: bucket.window || (bucket.id.endsWith('-5h') ? '5h' : bucket.id.endsWith('-weekly') ? 'weekly' : null),
        remainingPct: Math.round(bucket.remaining_fraction * 10_000) / 100,
        resetAt: reset > 0 ? new Date(reset).toISOString() : null,
      }];
    }),
  })).filter((group) => group.buckets.length > 0);
}

function createAgyCliQueries({ command, execCli = execFileAsync }) {
  function cachedQuery(args, parse, maxAgeMs) {
    let pending;
    let cached;
    let expiresAt = 0;
    return async () => {
      if (!command) return { status: 'cli_not_found', data: [] };
      if (Date.now() < expiresAt) return cached;
      if (!pending) {
        pending = (async () => {
          try {
            const { stdout } = await execCli(command, args, {
              encoding: 'utf8', timeout: 10000, maxBuffer: 512 * 1024, windowsHide: true,
            });
            const data = parse(stdout);
            return data.length
              ? { status: 'available', data, updatedAt: new Date().toISOString() }
              : { status: 'unavailable', data: [] };
          } catch (err) {
            const details = `${err.stderr || ''}\n${err.stdout || ''}\n${err.message || ''}`;
            let status = 'unavailable';
            if (err.code === 'ENOENT') status = 'cli_not_found';
            else if (/sign[ -]?in|not logged in|authentication required/i.test(details)) status = 'sign_in_required';
            else if (/unknown command|unrecognized command|unknown (flag|option)/i.test(details)) status = 'unsupported';
            return { status, data: [] };
          }
        })().then((result) => {
          cached = result;
          expiresAt = Date.now() + (result.status === 'available' ? maxAgeMs : 5000);
          pending = null;
          return result;
        });
      }
      return pending;
    };
  }

  return {
    getModels: cachedQuery(['models'], parseModels, 300_000),
    getUsage: cachedQuery(['usage', '--json'], parseUsage, 60_000),
  };
}

module.exports = { findAgyCli, createAgyCliQueries };
