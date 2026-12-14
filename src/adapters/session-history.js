'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { zstdDecompressSync } = require('node:zlib');

const DEFAULT_MAX_BYTES = 4 * 1024 * 1024; // 4 MB tail read
const MAX_DSH_ZSTD_FRAMES = 600;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

function toIsoTimestamp(value) {
  if (value == null) return null;
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? value : new Date(ms).toISOString();
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value < 1e12 ? value * 1000 : value;
    return new Date(ms).toISOString();
  }
  return null;
}

function readTailUtf8(filePath, maxBytes = DEFAULT_MAX_BYTES) {
  const stat = fs.statSync(filePath);
  if (stat.size <= maxBytes) {
    return fs.readFileSync(filePath, 'utf8');
  }
  const fd = fs.openSync(filePath, 'r');
  try {
    const start = Math.max(0, stat.size - maxBytes);
    const len = stat.size - start;
    const buf = Buffer.alloc(len);
    const read = fs.readSync(fd, buf, 0, len, start);
    const text = buf.subarray(0, read).toString('utf8');
    const nl = text.indexOf('\n');
    return nl >= 0 ? text.slice(nl + 1) : text;
  } finally {
    fs.closeSync(fd);
  }
}

function findCodexRolloutPath(codexHome, sessionsDir, sessionId) {
  if (!sessionId || typeof sessionId !== 'string') return null;
  const cleanId = sessionId.trim();
  if (!cleanId) return null;

  if (codexHome) {
    const stateDb = path.join(codexHome, 'state_5.sqlite');
    if (fs.existsSync(stateDb)) {
      let db;
      try {
        db = new DatabaseSync(stateDb, { readOnly: true });
        const row = db.prepare('SELECT rollout_path FROM threads WHERE id = ? LIMIT 1').get(cleanId);
        if (row && row.rollout_path && fs.existsSync(row.rollout_path)) {
          return row.rollout_path;
        }
      } catch {
        // Ignore locked or incompatible SQLite schema.
      } finally {
        if (db) {
          try {
            db.close();
          } catch {
            // Ignore close error.
          }
        }
      }
    }
  }

  const rootDir = sessionsDir || (codexHome ? path.join(codexHome, 'sessions') : null);
  if (!rootDir || !fs.existsSync(rootDir)) return null;

  const stack = [{ dir: rootDir, depth: 0 }];
  while (stack.length > 0) {
    const { dir, depth } = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory() && depth < 4) {
        stack.push({ dir: full, depth: depth + 1 });
      } else if (ent.isFile() && ent.name.endsWith('.jsonl') && ent.name.includes(cleanId)) {
        return full;
      }
    }
  }
  return null;
}

function cleanCodexQueuedPrompt(text) {
  return String(text || '')
    .replace(/\n*\s*\[AgentsManager 请求编号 [^\]]+\]\s*$/u, '')
    .trim();
}

function isCodexSystemXmlBlock(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return true;
  return /^<(?:environment_context|AGENTS|permissions\b|collaboration_mode|app-context|turn_aborted|INSTRUCTIONS|skill|system_reminder)\b/i.test(
    trimmed
  );
}

function extractCodexResponseItemText(contentArray) {
  if (!Array.isArray(contentArray)) return '';
  const parts = [];
  for (const part of contentArray) {
    if (!part || typeof part.text !== 'string') continue;
    const raw = part.text.trim();
    if (!raw || isCodexSystemXmlBlock(raw)) continue;
    parts.push(raw);
  }
  return cleanCodexQueuedPrompt(parts.join('\n\n'));
}

function readCodexSessionHistory({ codexHome, sessionsDir, sessionId, limit = 60 } = {}) {
  const safeLimit = Math.max(1, Math.min(Number(limit) || 60, 200));
  const rolloutPath = findCodexRolloutPath(codexHome, sessionsDir, sessionId);
  if (!rolloutPath || !fs.existsSync(rolloutPath)) {
    return { messages: [], truncated: false, totalParsed: 0, source: 'codex_rollout' };
  }

  const text = readTailUtf8(rolloutPath, DEFAULT_MAX_BYTES);
  const lines = text.split(/\r?\n/);
  const messages = [];
  let currentModel = null;
  let currentEffort = null;
  let idx = 0;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let evt;
    try {
      evt = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!evt || typeof evt !== 'object') continue;
    const payload = evt.payload;
    if (!payload || typeof payload !== 'object') continue;

    if (evt.type === 'turn_context') {
      if (payload.model) currentModel = String(payload.model);
      if (payload.effort) currentEffort = String(payload.effort);
      continue;
    }

    const ts = toIsoTimestamp(evt.timestamp);

    if (evt.type === 'response_item' && payload.type === 'message' && payload.role === 'user') {
      const content = extractCodexResponseItemText(payload.content);
      if (!content) continue;
      const prev = messages.at(-1);
      if (prev && prev.role === 'user' && prev.content === content) continue;
      messages.push({
        id: `codex_hist_${idx++}`,
        role: 'user',
        content,
        timestamp: ts,
        model: null,
        effort: null,
        source: 'codex_rollout',
      });
      continue;
    }

    if (evt.type !== 'event_msg') continue;

    if (payload.type === 'user_message' && typeof payload.message === 'string') {
      const content = cleanCodexQueuedPrompt(payload.message);
      if (!content) continue;
      const prev = messages.at(-1);
      if (prev && prev.role === 'user' && prev.content === content) continue;
      messages.push({
        id: `codex_hist_${idx++}`,
        role: 'user',
        content,
        timestamp: ts,
        model: null,
        effort: null,
        source: 'codex_rollout',
      });
      continue;
    }

    if (payload.type === 'agent_message' && typeof payload.message === 'string') {
      const content = payload.message.trim();
      if (!content) continue;
      messages.push({
        id: `codex_hist_${idx++}`,
        role: 'assistant',
        content,
        timestamp: ts,
        model: currentModel,
        effort: currentEffort,
        source: 'codex_rollout',
      });
      continue;
    }

    if (payload.type === 'task_complete' && typeof payload.last_agent_message === 'string') {
      const content = payload.last_agent_message.trim();
      if (!content) continue;
      const prev = messages.at(-1);
      if (prev && prev.role === 'assistant' && prev.content === content) {
        continue;
      }
      messages.push({
        id: `codex_hist_${idx++}`,
        role: 'assistant',
        content,
        timestamp: ts,
        model: currentModel,
        effort: currentEffort,
        source: 'codex_rollout',
      });
    }
  }

  const truncated = messages.length > safeLimit;
  return {
    messages: truncated ? messages.slice(-safeLimit) : messages,
    truncated,
    totalParsed: messages.length,
    source: 'codex_rollout',
  };
}

function cleanAgyUserContent(raw) {
  let text = String(raw || '').trim();
  if (!text) return '';
  const reqMatch = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (reqMatch) {
    text = reqMatch[1].trim();
  } else {
    text = text.replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, '').trim();
  }
  return text;
}

function readAgySessionHistory({ agyDataDir, sessionId, limit = 60 } = {}) {
  const safeLimit = Math.max(1, Math.min(Number(limit) || 60, 200));
  const cleanId = String(sessionId || '').trim();
  if (!agyDataDir || !cleanId || !SAFE_SEGMENT_RE.test(cleanId) || cleanId.includes('..')) {
    return { messages: [], truncated: false, totalParsed: 0, source: 'agy_transcript' };
  }

  const logsDir = path.join(agyDataDir, 'brain', cleanId, '.system_generated', 'logs');
  const fullPath = path.join(logsDir, 'transcript_full.jsonl');
  const compactPath = path.join(logsDir, 'transcript.jsonl');
  const targetPath = fs.existsSync(fullPath) ? fullPath : fs.existsSync(compactPath) ? compactPath : null;
  if (!targetPath) {
    return { messages: [], truncated: false, totalParsed: 0, source: 'agy_transcript' };
  }

  const text = readTailUtf8(targetPath, 6 * 1024 * 1024);
  const lines = text.split(/\r?\n/);
  const messages = [];
  let idx = 0;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const ts = toIsoTimestamp(entry.created_at);

    if (entry.type === 'USER_INPUT') {
      const content = cleanAgyUserContent(entry.content || entry.text || '');
      if (!content) continue;
      messages.push({
        id: `agy_hist_${entry.step_index != null ? entry.step_index : idx++}`,
        role: 'user',
        content,
        timestamp: ts,
        model: null,
        effort: null,
        source: 'agy_transcript',
      });
      continue;
    }

    if (entry.type === 'PLANNER_RESPONSE' && typeof entry.content === 'string') {
      const content = entry.content.trim();
      if (!content) continue;
      messages.push({
        id: `agy_hist_${entry.step_index != null ? entry.step_index : idx++}`,
        role: 'assistant',
        content,
        timestamp: ts,
        model: entry.model ? String(entry.model) : null,
        effort: null,
        source: 'agy_transcript',
      });
    }
  }

  const truncated = messages.length > safeLimit;
  return {
    messages: truncated ? messages.slice(-safeLimit) : messages,
    truncated,
    totalParsed: messages.length,
    source: 'agy_transcript',
  };
}

function findDeepSeekSessionFile(dshHome, sessionId) {
  if (!dshHome || !sessionId || typeof sessionId !== 'string') return null;
  const cleanId = sessionId.trim();
  if (!cleanId) return null;
  const encoded = encodeURIComponent(cleanId);
  if (!encoded || encoded === '.' || encoded === '..') return null;

  const root = path.join(dshHome, 'sessions');
  if (!fs.existsSync(root)) return null;

  let best = null;
  let workspaces;
  try {
    workspaces = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }

  for (const ws of workspaces) {
    if (!ws.isDirectory()) continue;
    const sessionDir = path.join(root, ws.name, encoded);
    if (!fs.existsSync(sessionDir)) continue;
    let files;
    try {
      files = fs.readdirSync(sessionDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.isFile() || !/^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/.test(file.name)) continue;
      const fullPath = path.join(sessionDir, file.name);
      try {
        const mtimeMs = fs.statSync(fullPath).mtimeMs;
        if (!best || mtimeMs > best.mtimeMs) {
          best = { fullPath, mtimeMs, compressed: file.name.endsWith('.zstd') };
        }
      } catch {
        // Ignore stat race.
      }
    }
  }
  return best;
}

function decompressMultiFrameZstdLines(buf) {
  const offsets = [];
  for (let i = 0; i <= buf.length - 4; i += 1) {
    if (buf[i] === 0x28 && buf[i + 1] === 0xb5 && buf[i + 2] === 0x2f && buf[i + 3] === 0xfd) {
      offsets.push(i);
    }
  }
  if (offsets.length === 0) return [];

  const startIdx = offsets.length > MAX_DSH_ZSTD_FRAMES ? offsets.length - MAX_DSH_ZSTD_FRAMES : 0;
  const lines = [];
  for (let i = startIdx; i < offsets.length; i += 1) {
    const slice = buf.subarray(offsets[i], offsets[i + 1] || buf.length);
    try {
      const text = zstdDecompressSync(slice).toString('utf8');
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) lines.push(line);
      }
    } catch {
      // Skip partial/corrupted frame safely.
    }
  }
  return lines;
}

function extractTextParts(contentArray) {
  if (!Array.isArray(contentArray)) return '';
  return contentArray
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim();
}

function readDeepSeekSessionHistory({ dshHome, sessionId, limit = 60 } = {}) {
  const safeLimit = Math.max(1, Math.min(Number(limit) || 60, 200));
  const match = findDeepSeekSessionFile(dshHome, sessionId);
  if (!match) {
    return { messages: [], truncated: false, totalParsed: 0, source: 'dsh_transcript' };
  }

  let lines;
  try {
    if (match.compressed) {
      const buf = fs.readFileSync(match.fullPath);
      lines = decompressMultiFrameZstdLines(buf);
    } else {
      lines = readTailUtf8(match.fullPath, DEFAULT_MAX_BYTES).split(/\r?\n/);
    }
  } catch {
    return { messages: [], truncated: false, totalParsed: 0, source: 'dsh_transcript' };
  }

  const messages = [];
  let currentModel = null;
  let idx = 0;

  for (const rawLine of lines) {
    const trimmed = String(rawLine || '').trim();
    if (!trimmed) continue;
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const ts = toIsoTimestamp(entry.time);

    if (entry.type === 'request/header' && entry.data?.header?.config?.model) {
      currentModel = String(entry.data.header.config.model);
      continue;
    }
    if (entry.type === 'request/context' && entry.data?.model) {
      currentModel = String(entry.data.model);
      continue;
    }

    if (entry.type === 'user/message') {
      const content = extractTextParts(entry.data?.content || entry.data?.message?.content);
      if (!content) continue;
      messages.push({
        id: `dsh_hist_${entry.seq != null ? entry.seq : idx++}`,
        role: 'user',
        content,
        timestamp: ts,
        model: null,
        effort: null,
        source: 'dsh_transcript',
      });
      continue;
    }

    if (entry.type === 'assistant/message') {
      const content = extractTextParts(entry.data?.message?.content || entry.data?.content);
      if (!content) continue;
      messages.push({
        id: `dsh_hist_${entry.seq != null ? entry.seq : idx++}`,
        role: 'assistant',
        content,
        timestamp: ts,
        model: currentModel,
        effort: null,
        source: 'dsh_transcript',
      });
    }
  }

  const truncated = messages.length > safeLimit;
  return {
    messages: truncated ? messages.slice(-safeLimit) : messages,
    truncated,
    totalParsed: messages.length,
    source: 'dsh_transcript',
  };
}

module.exports = {
  readCodexSessionHistory,
  readAgySessionHistory,
  readDeepSeekSessionHistory,
};
