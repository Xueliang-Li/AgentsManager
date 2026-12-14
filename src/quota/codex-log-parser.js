'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { normalizeProjectPath } = require('../store/repository');

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_FULL_READ_BYTES = 4 * 1024 * 1024; // 4 MB
const DEFAULT_HEAD_BYTES = 512 * 1024; // 512 KB
const DEFAULT_TAIL_BYTES = 1024 * 1024; // 1 MB

const parseCache = new Map();

function getDefaultCodexHome() {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

function getDefaultCodexSessionsDir() {
  return path.join(getDefaultCodexHome(), 'sessions');
}

function loadCodexSessionIndex(codexHome) {
  const threadNames = new Map();
  const projectByRoot = new Map();
  const projectsList = [];

  if (!codexHome) {
    return { threadNames, projectByRoot, projectsList };
  }

  // 1. Read ~/.codex/state_5.sqlite (read-only) for renamed projects + thread names
  const stateDbPath = path.join(codexHome, 'state_5.sqlite');
  if (fs.existsSync(stateDbPath)) {
    let sdb;
    try {
      sdb = new DatabaseSync(stateDbPath, { readOnly: true });
      try {
        const rows = sdb
          .prepare('SELECT id, name, updated_at FROM threads WHERE name IS NOT NULL AND name != ""')
          .all();
        for (const row of rows) {
          if (row.id && row.name) {
            threadNames.set(row.id, {
              threadName: String(row.name).trim(),
              updatedAt: toIsoTimestamp(row.updated_at),
            });
          }
        }
      } catch {
        // Older Codex SQLite schema may not have threads.name.
      }

      try {
        const projRows = sdb
          .prepare('SELECT id, name, position, updated_at_ms FROM projects ORDER BY position ASC')
          .all();
        const rootRows = sdb
          .prepare('SELECT project_id, position, path FROM project_roots ORDER BY project_id, position ASC')
          .all();
        const rootsByProj = new Map();
        for (const r of rootRows) {
          const norm = normalizeProjectPath(r.path);
          if (!norm) continue;
          if (!rootsByProj.has(r.project_id)) rootsByProj.set(r.project_id, []);
          rootsByProj.get(r.project_id).push(norm);
        }
        for (const proj of projRows) {
          const roots = rootsByProj.get(proj.id) || [];
          if (roots.length === 0) continue;
          const primaryPath = roots[0];
          const updatedAt = toIsoTimestamp(proj.updated_at_ms) || new Date().toISOString();
          const entry = {
            codexProjectId: proj.id,
            name: String(proj.name || path.basename(primaryPath) || primaryPath).trim(),
            path: primaryPath,
            aliasPaths: roots,
            lastUsedAt: updatedAt,
            agent: 'codex',
          };
          projectsList.push(entry);
          for (const rootPath of roots) {
            projectByRoot.set(rootPath.toLowerCase(), entry);
          }
        }
      } catch {
        // Older Codex SQLite schema may not have projects/project_roots tables.
      }
    } catch {
      // Ignore locked or unreadable state_5.sqlite.
    } finally {
      if (sdb) {
        try {
          sdb.close();
        } catch {
          // Ignore close error.
        }
      }
    }
  }

  // 2. Read ~/.codex/session_index.jsonl (append-only; later entries override earlier ones)
  const indexPath = path.join(codexHome, 'session_index.jsonl');
  if (fs.existsSync(indexPath)) {
    try {
      const lines = fs.readFileSync(indexPath, 'utf8').split(/\r?\n/);
      for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        let obj;
        try {
          obj = JSON.parse(trimmed);
        } catch {
          continue;
        }
        if (obj && obj.id && typeof obj.thread_name === 'string' && obj.thread_name.trim()) {
          threadNames.set(obj.id, {
            threadName: obj.thread_name.trim(),
            updatedAt: toIsoTimestamp(obj.updated_at),
          });
        }
      }
    } catch {
      // Ignore unreadable session_index.jsonl.
    }
  }

  return { threadNames, projectByRoot, projectsList };
}

function readGlobalStateSettings(codexHome) {
  const result = {
    localProjects: null,
    threadAssignments: {},
    projectlessThreadIds: new Set(),
  };
  if (!codexHome) return result;

  const globalDbPath = path.join(codexHome, '.codex-global-state.sqlite');
  if (fs.existsSync(globalDbPath)) {
    let gdb;
    try {
      gdb = new DatabaseSync(globalDbPath, { readOnly: true });
      const readKey = (key) => {
        try {
          const row = gdb.prepare('SELECT value FROM settings WHERE key = ? LIMIT 1').get(key);
          return row ? JSON.parse(row.value) : null;
        } catch {
          return null;
        }
      };
      const lp = readKey('local-projects');
      if (lp && typeof lp === 'object') result.localProjects = lp;
      const ta = readKey('thread-project-assignments');
      if (ta && typeof ta === 'object') result.threadAssignments = ta;
      const pl = readKey('projectless-thread-ids');
      if (Array.isArray(pl)) {
        for (const id of pl) result.projectlessThreadIds.add(String(id));
      }
    } catch {
      // Ignore locked or unreadable .codex-global-state.sqlite.
    } finally {
      if (gdb) {
        try {
          gdb.close();
        } catch {
          // Ignore close error.
        }
      }
    }
  }

  return result;
}

function loadCodexCatalog(codexHome = getDefaultCodexHome(), options = {}) {
  const includeArchived = Boolean(options.includeArchived);
  const includeUnassigned = Boolean(options.includeUnassigned);
  const includeSubagents = Boolean(options.includeSubagents);
  const includeExec = Boolean(options.includeExec);
  const limit = options.limit ? Number(options.limit) : 100;

  const stateDbPath = codexHome ? path.join(codexHome, 'state_5.sqlite') : null;
  if (!stateDbPath || !fs.existsSync(stateDbPath)) {
    return null;
  }

  const indexMeta = loadCodexSessionIndex(codexHome);
  const globalMeta = readGlobalStateSettings(codexHome);

  // Build canonical project list matching Codex Desktop sidebar order
  const projects = [];
  const projectById = new Map();
  const projectByRoot = new Map();

  // Prefer state_5.sqlite ordering (position ASC) while enriching with local-projects IDs
  const localByName = new Map();
  const localByRoot = new Map();
  if (globalMeta.localProjects) {
    for (const lp of Object.values(globalMeta.localProjects)) {
      if (!lp || !lp.id) continue;
      const roots = (Array.isArray(lp.rootPaths) ? lp.rootPaths : [])
        .map((p) => normalizeProjectPath(p))
        .filter(Boolean);
      const item = {
        localProjectId: lp.id,
        name: String(lp.name || (roots[0] ? path.basename(roots[0]) : lp.id)).trim(),
        roots,
        updatedAt: toIsoTimestamp(lp.updatedAt),
      };
      localByName.set(item.name.toLowerCase(), item);
      for (const r of roots) localByRoot.set(r.toLowerCase(), item);
    }
  }

  if (indexMeta.projectsList.length > 0) {
    for (const sp of indexMeta.projectsList) {
      const matchedLocal =
        localByRoot.get(sp.path.toLowerCase()) || localByName.get(sp.name.toLowerCase()) || null;
      const mergedRoots = [];
      const seenRoots = new Set();
      for (const r of [...(sp.aliasPaths || [sp.path]), ...(matchedLocal ? matchedLocal.roots : [])]) {
        const norm = normalizeProjectPath(r);
        if (norm && !seenRoots.has(norm.toLowerCase())) {
          seenRoots.add(norm.toLowerCase());
          mergedRoots.push(norm);
        }
      }
      const entry = {
        codexProjectId: sp.codexProjectId,
        localProjectId: matchedLocal ? matchedLocal.localProjectId : null,
        name: sp.name,
        path: mergedRoots[0] || sp.path,
        aliasPaths: mergedRoots,
        lastUsedAt: sp.lastUsedAt,
        agent: 'codex',
      };
      projects.push(entry);
      if (entry.codexProjectId) projectById.set(entry.codexProjectId, entry);
      if (entry.localProjectId) projectById.set(entry.localProjectId, entry);
      for (const r of entry.aliasPaths) projectByRoot.set(r.toLowerCase(), entry);
    }
  } else if (globalMeta.localProjects) {
    for (const lp of Object.values(globalMeta.localProjects)) {
      const roots = (Array.isArray(lp.rootPaths) ? lp.rootPaths : [])
        .map((p) => normalizeProjectPath(p))
        .filter(Boolean);
      if (roots.length === 0) continue;
      const entry = {
        codexProjectId: lp.id,
        localProjectId: lp.id,
        name: String(lp.name || path.basename(roots[0]) || roots[0]).trim(),
        path: roots[0],
        aliasPaths: roots,
        lastUsedAt: toIsoTimestamp(lp.updatedAt) || new Date().toISOString(),
        agent: 'codex',
      };
      projects.push(entry);
      projectById.set(lp.id, entry);
      for (const r of entry.aliasPaths) projectByRoot.set(r.toLowerCase(), entry);
    }
  }

  // Filter target project if requested
  const filterPathNorm = options.projectPath ? normalizeProjectPath(options.projectPath).toLowerCase() : null;
  const filterTargetProj = filterPathNorm ? projectByRoot.get(filterPathNorm) || null : null;

  const sessions = [];
  let sdb;
  try {
    sdb = new DatabaseSync(stateDbPath, { readOnly: true });
    const rows = sdb
      .prepare(
        `SELECT id, name, title, cwd, source, archived, updated_at, model, reasoning_effort
         FROM threads
         ORDER BY updated_at DESC`
      )
      .all();

    for (const row of rows) {
      const rawSource = String(row.source || '').trim();
      const isSubagent = Boolean(rawSource && rawSource.includes('subagent'));
      if (!includeSubagents && isSubagent) continue;

      const isExec = rawSource.toLowerCase() === 'exec';
      if (!includeExec && isExec) continue;

      const isArchived = Boolean(row.archived);
      if (!includeArchived && isArchived) continue;

      const rawCwd = normalizeProjectPath(row.cwd || '');
      const assigned = globalMeta.threadAssignments[row.id];
      let resolvedProj = null;

      if (assigned && assigned.projectId && projectById.has(assigned.projectId)) {
        resolvedProj = projectById.get(assigned.projectId);
      } else if (!globalMeta.projectlessThreadIds.has(row.id) && rawCwd) {
        resolvedProj = projectByRoot.get(rawCwd.toLowerCase()) || null;
      }

      if (!resolvedProj && projects.length > 0 && !includeUnassigned) {
        continue;
      }

      if (filterPathNorm) {
        if (filterTargetProj) {
          if (!resolvedProj || resolvedProj.path.toLowerCase() !== filterTargetProj.path.toLowerCase()) {
            continue;
          }
        } else if (rawCwd.toLowerCase() !== filterPathNorm) {
          continue;
        }
      }

      const indexed = indexMeta.threadNames.get(row.id);
      const rawTitle =
        (indexed && indexed.threadName) ||
        (row.name && String(row.name).trim()) ||
        extractTitleCandidate(row.title) ||
        `Codex 会话 ${String(row.id).slice(0, 8)}`;

      sessions.push({
        sessionId: String(row.id),
        codexProjectId: resolvedProj ? resolvedProj.codexProjectId : null,
        projectPath: resolvedProj ? resolvedProj.path : rawCwd,
        projectName: resolvedProj ? resolvedProj.name : rawCwd ? path.basename(rawCwd) : '未归类',
        cwd: rawCwd,
        title: rawTitle,
        archived: isArchived,
        model: row.model || null,
        reasoningEffort: row.reasoning_effort || null,
        updatedAt: toIsoTimestamp(row.updated_at) || new Date().toISOString(),
        source: 'codex_state',
      });
    }
  } catch {
    return null;
  } finally {
    if (sdb) {
      try {
        sdb.close();
      } catch {
        // Ignore close error.
      }
    }
  }

  return {
    projects,
    sessions: sessions.slice(0, limit),
  };
}

function listCodexModels(codexHome = getDefaultCodexHome()) {
  let defaultModel = null;
  let defaultReasoning = null;

  if (codexHome) {
    const configPath = path.join(codexHome, 'config.toml');
    if (fs.existsSync(configPath)) {
      try {
        const text = fs.readFileSync(configPath, 'utf8');
        const modelMatch = text.match(/^\s*model\s*=\s*"([^"]+)"/m);
        if (modelMatch) defaultModel = modelMatch[1].trim();
        const reasonMatch = text.match(/^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m);
        if (reasonMatch) defaultReasoning = reasonMatch[1].trim();
      } catch {
        // Ignore unreadable config.toml.
      }
    }

    const cachePath = path.join(codexHome, 'models_cache.json');
    if (fs.existsSync(cachePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
        const rawList = Array.isArray(parsed.models)
          ? parsed.models
          : Array.isArray(parsed)
          ? parsed
          : [];
        const visible = rawList
          .filter((m) => m && (m.slug || m.id) && m.visibility !== 'hide')
          .map((m) => {
            const levels = Array.isArray(m.supported_reasoning_levels)
              ? m.supported_reasoning_levels
                  .map((x) => (typeof x === 'string' ? x : x && x.effort))
                  .filter(Boolean)
              : ['low', 'medium', 'high', 'xhigh'];
            return {
              id: m.slug || m.id,
              label: m.display_name || m.name || m.slug || m.id,
              defaultReasoning: m.default_reasoning_level || null,
              reasoningLevels: levels.length > 0 ? levels : ['low', 'medium', 'high', 'xhigh'],
            };
          });
        if (visible.length > 0) {
          if (defaultModel && !visible.some((m) => m.id === defaultModel)) {
            visible.unshift({
              id: defaultModel,
              label: defaultModel,
              defaultReasoning,
              reasoningLevels: ['low', 'medium', 'high', 'xhigh'],
            });
          }
          return {
            defaultModel: defaultModel || visible[0].id,
            defaultReasoning: defaultReasoning || visible[0].defaultReasoning || 'medium',
            models: visible,
          };
        }
      } catch {
        // Ignore malformed models_cache.json.
      }
    }
  }

  const fallbackModels = [
    {
      id: defaultModel || 'gpt-5-codex',
      label: defaultModel || 'GPT-5-Codex (默认)',
      defaultReasoning: defaultReasoning || 'medium',
      reasoningLevels: ['low', 'medium', 'high', 'xhigh'],
    },
    {
      id: 'o3',
      label: 'o3',
      defaultReasoning: 'medium',
      reasoningLevels: ['low', 'medium', 'high'],
    },
  ];
  const deduped = [];
  const seen = new Set();
  for (const m of fallbackModels) {
    if (!seen.has(m.id)) {
      seen.add(m.id);
      deduped.push(m);
    }
  }
  return {
    defaultModel: defaultModel || deduped[0].id,
    defaultReasoning: defaultReasoning || 'medium',
    models: deduped,
  };
}

function clampPct(value) {
  if (typeof value !== 'number' || Number.isNaN(value)) return null;
  return Math.max(0, Math.min(100, Math.round(value * 100) / 100));
}

function toIsoTimestamp(value) {
  if (value == null) return null;
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : new Date(ms).toISOString();
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value < 1e12 ? value * 1000 : value;
    return new Date(ms).toISOString();
  }
  return null;
}

function normalizeWindow(rawWindow, defaultMinutes) {
  if (!rawWindow || typeof rawWindow !== 'object') return null;
  const usedPercent = Number(rawWindow.used_percent);
  if (Number.isNaN(usedPercent)) return null;
  return {
    usedPercent: clampPct(usedPercent),
    remainingPct: clampPct(100 - usedPercent),
    windowMinutes: Number(rawWindow.window_minutes || defaultMinutes),
    resetAt: toIsoTimestamp(rawWindow.resets_at),
  };
}

function normalizeRateLimits(raw, eventTimestamp) {
  if (!raw || typeof raw !== 'object') return null;
  const primary = normalizeWindow(raw.primary, 300);
  const secondary = normalizeWindow(raw.secondary, 10080);
  if (!primary && !secondary) return null;
  return {
    timestamp: toIsoTimestamp(eventTimestamp),
    limitId: raw.limit_id || 'codex',
    limitName: raw.limit_name || null,
    planType: raw.plan_type || null,
    rateLimitReachedType: raw.rate_limit_reached_type || null,
    primary,
    secondary,
    credits: raw.credits || null,
  };
}

function isBoilerplateText(text) {
  const trimmed = text.trim();
  if (!trimmed) return true;
  const boilerplatePrefixes = [
    '<environment_context',
    '<AGENTS',
    '<INSTRUCTIONS',
    '<user_instructions',
    '<permissions',
    '# AGENTS.md',
  ];
  return boilerplatePrefixes.some((prefix) => trimmed.startsWith(prefix));
}

function extractTitleCandidate(text) {
  if (typeof text !== 'string') return null;
  if (isBoilerplateText(text)) return null;
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !isBoilerplateText(line));
  if (!firstLine) return null;
  return firstLine.length > 100 ? `${firstLine.slice(0, 97)}...` : firstLine;
}

function extractTextFromMessageContent(content) {
  if (typeof content === 'string') {
    return extractTitleCandidate(content);
  }
  if (!Array.isArray(content)) return null;
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const text = typeof part.text === 'string' ? part.text : null;
    if (text) {
      const candidate = extractTitleCandidate(text);
      if (candidate) return candidate;
    }
  }
  return null;
}

function readLinesFromFile(filePath, options = {}) {
  const stat = fs.statSync(filePath);
  const maxFullReadBytes = options.maxFullReadBytes || DEFAULT_MAX_FULL_READ_BYTES;
  const headBytes = options.headBytes || DEFAULT_HEAD_BYTES;
  const tailBytes = options.tailBytes || DEFAULT_TAIL_BYTES;

  if (stat.size <= maxFullReadBytes) {
    const content = fs.readFileSync(filePath, 'utf8');
    return { stat, lines: content.split(/\r?\n/), sliced: false };
  }

  const fd = fs.openSync(filePath, 'r');
  try {
    const headLen = Math.min(headBytes, stat.size);
    const headBuf = Buffer.allocUnsafe(headLen);
    const headRead = fs.readSync(fd, headBuf, 0, headLen, 0);
    let headLines = headBuf.subarray(0, headRead).toString('utf8').split(/\r?\n/);
    if (headRead < stat.size && headLines.length > 1) {
      headLines = headLines.slice(0, -1);
    }

    const tailOffset = Math.max(0, stat.size - tailBytes);
    const tailLen = stat.size - tailOffset;
    const tailBuf = Buffer.allocUnsafe(tailLen);
    const tailRead = fs.readSync(fd, tailBuf, 0, tailLen, tailOffset);
    let tailLines = tailBuf.subarray(0, tailRead).toString('utf8').split(/\r?\n/);
    if (tailOffset > 0 && tailLines.length > 1) {
      tailLines = tailLines.slice(1);
    }

    return { stat, lines: [...headLines, ...tailLines], sliced: true };
  } finally {
    fs.closeSync(fd);
  }
}

function fallbackSessionIdFromFilename(filePath) {
  const base = path.basename(filePath, '.jsonl');
  const uuidMatch = base.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  return uuidMatch ? uuidMatch[0] : base;
}

function parseCodexSessionFile(filePath, options = {}) {
  const { stat, lines, sliced } = readLinesFromFile(filePath, options);

  let sessionId = null;
  let projectPath = '';
  let title = '';
  let originator = null;
  let source = null;
  let isSubagent = false;
  let latestTimestamp = null;
  let rateLimits = null;

  const seenTurnKeys = new Set();
  const turnTimestamps = [];
  const fallbackTurnTimestamps = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;

    const ts = toIsoTimestamp(obj.timestamp);
    if (ts && (!latestTimestamp || ts > latestTimestamp)) {
      latestTimestamp = ts;
    }

    const payload = obj.payload && typeof obj.payload === 'object' ? obj.payload : null;

    if (obj.type === 'session_meta' && payload) {
      if (!sessionId) {
        sessionId = payload.id || payload.session_id || null;
      }
      if (!projectPath && typeof payload.cwd === 'string') {
        projectPath = normalizeProjectPath(payload.cwd);
      }
      if (!originator && payload.originator) {
        originator = payload.originator;
      }
      if (source === null && payload.source !== undefined) {
        source = payload.source;
        if (payload.source && typeof payload.source === 'object' && payload.source.subagent) {
          isSubagent = true;
        }
      }
      const metaTs = toIsoTimestamp(payload.timestamp);
      if (metaTs && (!latestTimestamp || metaTs > latestTimestamp)) {
        latestTimestamp = metaTs;
      }
    }

    if (obj.type === 'event_msg' && payload) {
      if (payload.type === 'user_message') {
        if (!title) {
          const candidate = extractTitleCandidate(payload.message);
          if (candidate) title = candidate;
        }
        if (ts) {
          const key = `um:${ts}`;
          if (!seenTurnKeys.has(key)) {
            seenTurnKeys.add(key);
            turnTimestamps.push(ts);
          }
        }
      } else if (payload.type === 'task_started') {
        if (ts) {
          const key = payload.turn_id ? `turn:${payload.turn_id}` : `ts:${ts}`;
          if (!seenTurnKeys.has(key)) {
            seenTurnKeys.add(key);
            turnTimestamps.push(ts);
          }
        }
      } else if (payload.type === 'token_count' && payload.rate_limits) {
        const normalized = normalizeRateLimits(payload.rate_limits, ts);
        if (normalized) {
          if (!rateLimits || !rateLimits.timestamp || (normalized.timestamp && normalized.timestamp >= rateLimits.timestamp)) {
            rateLimits = normalized;
          }
        }
      }
    }

    if (obj.rate_limits) {
      const normalized = normalizeRateLimits(obj.rate_limits, ts);
      if (normalized) {
        if (!rateLimits || !rateLimits.timestamp || (normalized.timestamp && normalized.timestamp >= rateLimits.timestamp)) {
          rateLimits = normalized;
        }
      }
    }

    if (!title && obj.type === 'response_item' && payload && payload.type === 'message' && payload.role === 'user') {
      const candidate = extractTextFromMessageContent(payload.content);
      if (candidate) title = candidate;
    }

    if (obj.type === 'turn_context' && ts) {
      const key = payload && payload.turn_id ? `tc:${payload.turn_id}` : `tc:${ts}`;
      if (!seenTurnKeys.has(key)) {
        seenTurnKeys.add(key);
        fallbackTurnTimestamps.push(ts);
      }
    }
  }

  const finalTurns = turnTimestamps.length > 0 ? turnTimestamps : fallbackTurnTimestamps;
  const resolvedId = sessionId || fallbackSessionIdFromFilename(filePath);
  const updatedAt = latestTimestamp || stat.mtime.toISOString();

  return {
    sessionId: resolvedId,
    projectPath,
    title: title || `Codex Session ${resolvedId.slice(0, 8)}`,
    updatedAt,
    originator,
    source,
    isSubagent,
    rateLimits,
    turnTimestamps: finalTurns,
    filePath,
    fileSize: stat.size,
    sliced,
  };
}

function collectJsonlFiles(dirPath, out = []) {
  if (!dirPath || !fs.existsSync(dirPath)) return out;
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return out;
  }

  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collectJsonlFiles(fullPath, out);
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      try {
        const stat = fs.statSync(fullPath);
        out.push({ filePath: fullPath, mtimeMs: stat.mtimeMs, size: stat.size });
      } catch {
        // Ignore transient or unreadable files.
      }
    }
  }
  return out;
}

function scanCodexSessions(sessionsDir = getDefaultCodexSessionsDir(), options = {}) {
  const now = typeof options.now === 'number' ? options.now : Date.now();
  const limit = options.limit ? Number(options.limit) : 100;
  const maxFiles = options.maxFiles ? Number(options.maxFiles) : 200;
  const includeSubagents = Boolean(options.includeSubagents);
  const disableCache = Boolean(options.disableCache);
  const codexHome = options.codexHome || (sessionsDir ? path.dirname(sessionsDir) : null);
  const indexMeta = loadCodexSessionIndex(codexHome);

  const filterProject = options.projectPath ? normalizeProjectPath(options.projectPath).toLowerCase() : null;
  const filterProjectSet = new Set();
  if (filterProject) {
    filterProjectSet.add(filterProject);
    const matchedProj = indexMeta.projectByRoot.get(filterProject);
    if (matchedProj && Array.isArray(matchedProj.aliasPaths)) {
      for (const alias of matchedProj.aliasPaths) {
        filterProjectSet.add(alias.toLowerCase());
      }
    }
  }

  const files = collectJsonlFiles(sessionsDir);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const selectedFiles = files.slice(0, maxFiles);
  const sessions = [];
  let latestRateLimits = null;
  let fiveHourCount = 0;
  let weeklyCount = 0;
  const projectMap = new Map();

  for (const proj of indexMeta.projectsList) {
    projectMap.set(proj.path.toLowerCase(), { ...proj });
  }

  for (const fileInfo of selectedFiles) {
    let parsed;
    const cached = !disableCache ? parseCache.get(fileInfo.filePath) : null;
    if (cached && cached.mtimeMs === fileInfo.mtimeMs && cached.size === fileInfo.size) {
      parsed = cached.parsed;
    } else {
      try {
        parsed = parseCodexSessionFile(fileInfo.filePath, options);
        if (!disableCache) {
          if (parseCache.size > 500) parseCache.clear();
          parseCache.set(fileInfo.filePath, {
            mtimeMs: fileInfo.mtimeMs,
            size: fileInfo.size,
            parsed,
          });
        }
      } catch {
        continue;
      }
    }

    if (parsed.rateLimits) {
      const candidateTs = parsed.rateLimits.timestamp || parsed.updatedAt || '';
      const currentTs = latestRateLimits ? latestRateLimits.timestamp || '' : '';
      if (!latestRateLimits || candidateTs > currentTs) {
        latestRateLimits = {
          ...parsed.rateLimits,
          timestamp: candidateTs || null,
          sessionId: parsed.sessionId,
        };
      }
    }

    if (!parsed.isSubagent) {
      for (const turnTs of parsed.turnTimestamps) {
        const ms = Date.parse(turnTs);
        if (Number.isNaN(ms) || ms > now + 60000) continue;
        const age = now - ms;
        if (age <= FIVE_HOURS_MS) fiveHourCount += 1;
        if (age <= SEVEN_DAYS_MS) weeklyCount += 1;
      }
    }

    const mappedProject = parsed.projectPath
      ? indexMeta.projectByRoot.get(parsed.projectPath.toLowerCase()) || null
      : null;

    if (parsed.projectPath) {
      const canonicalPath = mappedProject ? mappedProject.path : parsed.projectPath;
      const key = canonicalPath.toLowerCase();
      const prev = projectMap.get(key);
      if (!prev || parsed.updatedAt > prev.lastUsedAt) {
        projectMap.set(key, {
          path: canonicalPath,
          name:
            (mappedProject && mappedProject.name) ||
            (prev && prev.name) ||
            path.basename(canonicalPath) ||
            canonicalPath,
          aliasPaths: mappedProject ? mappedProject.aliasPaths : [canonicalPath],
          codexProjectId: mappedProject ? mappedProject.codexProjectId : null,
          lastUsedAt: parsed.updatedAt,
          agent: 'codex',
        });
      }
    }

    if (!includeSubagents && parsed.isSubagent) continue;
    if (filterProject && !filterProjectSet.has(parsed.projectPath.toLowerCase())) continue;

    const indexed = indexMeta.threadNames.get(parsed.sessionId);
    const resolvedTitle = (indexed && indexed.threadName) || parsed.title;

    sessions.push({
      sessionId: parsed.sessionId,
      projectPath: mappedProject ? mappedProject.path : parsed.projectPath,
      projectName: mappedProject ? mappedProject.name : path.basename(parsed.projectPath) || parsed.projectPath,
      title: resolvedTitle,
      updatedAt: parsed.updatedAt,
      originator: parsed.originator,
      isSubagent: parsed.isSubagent,
      turnCount: parsed.turnTimestamps.length,
    });
  }

  sessions.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  const discoveredProjects = Array.from(projectMap.values()).sort((a, b) =>
    (b.lastUsedAt || '').localeCompare(a.lastUsedAt || '')
  );

  return {
    sessions: sessions.slice(0, limit),
    latestRateLimits,
    rollingCounts: {
      fiveHour: fiveHourCount,
      weekly: weeklyCount,
    },
    discoveredProjects,
  };
}

module.exports = {
  getDefaultCodexHome,
  getDefaultCodexSessionsDir,
  loadCodexSessionIndex,
  loadCodexCatalog,
  listCodexModels,
  parseCodexSessionFile,
  scanCodexSessions,
  FIVE_HOURS_MS,
  SEVEN_DAYS_MS,
};
