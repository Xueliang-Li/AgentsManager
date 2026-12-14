'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { DatabaseSync } = require('node:sqlite');
const { normalizeProjectPath } = require('../store/repository');
const { buildAgyQuotaSnapshot } = require('../quota/quota-advisor');
const { findAgyCli, createAgyCliQueries } = require('./agy-cli');
const { readAgySessionHistory } = require('./session-history');

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

const LEGACY_DESKTOP_MODELS = new Set(['pro', 'flash', 'flash_lite']);
const DESKTOP_CONVERSATIONS = 'product.v1.ConversationService';
const DESKTOP_LANGUAGE_SERVER = 'exa.language_server_pb.LanguageServerService';
const HUB_SESSION_SETTINGS = JSON.stringify({
  permissions: { allow: ['mcp(agents-manager/hub_dispatch)', 'mcp(agents-manager/hub_get_quota)'] },
});

function getDefaultAgyDataDir() {
  return process.env.AGY_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity');
}

function parseWorkspaceUri(uri) {
  if (!uri || typeof uri !== 'string') return '';
  const trimmed = uri.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('file://')) {
    try {
      return normalizeProjectPath(fileURLToPath(trimmed));
    } catch {
      const decoded = decodeURIComponent(trimmed.replace(/^file:\/\/\/?/i, ''));
      return normalizeProjectPath(decoded);
    }
  }
  return normalizeProjectPath(trimmed);
}

function parseWorkspaceUrisJson(raw) {
  if (!raw || typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set();
    const out = [];
    for (const uri of parsed) {
      const p = parseWorkspaceUri(uri);
      if (p && !seen.has(p.toLowerCase())) {
        seen.add(p.toLowerCase());
        out.push(p);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function normalizeTimestamp(raw) {
  if (!raw) return null;
  const s = String(raw).trim().replace(' ', 'T');
  const ms = Date.parse(s);
  return Number.isNaN(ms) ? String(raw) : new Date(ms).toISOString();
}

function resolveAgentApiBinary(agyDataDir, explicitBin) {
  if (explicitBin) return explicitBin;
  if (process.env.AGY_AGENTAPI_BIN) return process.env.AGY_AGENTAPI_BIN;

  if (agyDataDir) {
    const batPath = path.join(agyDataDir, 'bin', 'agentapi.bat');
    if (fs.existsSync(batPath)) {
      try {
        const text = fs.readFileSync(batPath, 'utf8');
        const match = text.match(/"([^"]+language_server(?:\.exe)?)"/i);
        if (match && fs.existsSync(match[1])) {
          return match[1];
        }
      } catch {
        // Ignore parse error.
      }
    }
  }

  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const candidate = path.join(
      process.env.LOCALAPPDATA,
      'Programs',
      'antigravity',
      'resources',
      'bin',
      'language_server.exe'
    );
    if (fs.existsSync(candidate)) return candidate;
  }

  return null;
}

function readAgyAnnotations(agyDataDir) {
  const annotations = new Map();
  if (!agyDataDir) return annotations;
  const annDir = path.join(agyDataDir, 'annotations');
  if (!fs.existsSync(annDir)) return annotations;
  try {
    for (const file of fs.readdirSync(annDir)) {
      if (!file.endsWith('.pbtxt')) continue;
      const convId = file.slice(0, -'.pbtxt'.length);
      try {
        const text = fs.readFileSync(path.join(annDir, file), 'utf8');
        const archived = /\barchived\s*:\s*true\b/i.test(text);
        const titleMatch = text.match(/\btitle\s*:\s*"((?:[^"\\]|\\.)*)"/);
        const title = titleMatch ? titleMatch[1].replace(/\\"/g, '"') : null;
        annotations.set(convId, { archived, title });
      } catch {
        // Ignore unreadable annotation file.
      }
    }
  } catch {
    // Ignore unreadable annotations directory.
  }
  return annotations;
}

function readAgyConfiguredProjects(agyDataDir) {
  const projects = [];
  const projectById = new Map();
  const projectByPath = new Map();

  if (!agyDataDir) {
    return { projects, projectById, projectByPath };
  }

  // ~/.gemini/antigravity -> sibling ~/.gemini/config/projects
  const geminiRoot = path.dirname(agyDataDir);
  const projectsDir = path.join(geminiRoot, 'config', 'projects');
  if (!fs.existsSync(projectsDir)) {
    return { projects, projectById, projectByPath };
  }

  try {
    for (const file of fs.readdirSync(projectsDir)) {
      if (!file.endsWith('.json')) continue;
      let obj;
      try {
        obj = JSON.parse(fs.readFileSync(path.join(projectsDir, file), 'utf8'));
      } catch {
        continue;
      }
      if (!obj || !obj.id || obj.sidecar) continue;
      const resources = obj.projectResources && Array.isArray(obj.projectResources.resources)
        ? obj.projectResources.resources
        : [];
      const aliasPaths = [];
      const seen = new Set();
      for (const r of resources) {
        const uri = (r && r.folderUri) || (r && r.gitFolder && r.gitFolder.folderUri) || null;
        const p = parseWorkspaceUri(uri);
        if (p && !seen.has(p.toLowerCase())) {
          seen.add(p.toLowerCase());
          aliasPaths.push(p);
        }
      }
      if (aliasPaths.length === 0) continue;
      const entry = {
        agyProjectId: String(obj.id),
        name: String(obj.name || path.basename(aliasPaths[0]) || aliasPaths[0]).trim(),
        path: aliasPaths[0],
        aliasPaths,
        lastUsedAt: new Date(0).toISOString(),
        agent: 'agy',
      };
      projects.push(entry);
      projectById.set(entry.agyProjectId, entry);
      for (const ap of aliasPaths) {
        projectByPath.set(ap.toLowerCase(), entry);
      }
    }
  } catch {
    // Ignore unreadable config/projects dir.
  }

  return { projects, projectById, projectByPath };
}

function readAgyLocalCatalog(agyDataDir = getDefaultAgyDataDir(), { includeArchived = false } = {}) {
  const configured = readAgyConfiguredProjects(agyDataDir);
  const sessions = [];
  const projects = [...configured.projects];
  const projectById = new Map(configured.projectById);
  const projectByPath = new Map(configured.projectByPath);

  if (!agyDataDir) {
    return { sessions, projects, projectById, projectByPath };
  }

  const summaryDbPath = path.join(agyDataDir, 'conversation_summaries.db');
  if (!fs.existsSync(summaryDbPath)) {
    return { sessions, projects, projectById, projectByPath };
  }

  const annotations = readAgyAnnotations(agyDataDir);
  const convDir = path.join(agyDataDir, 'conversations');
  const hasConvDir = fs.existsSync(convDir);

  let sdb;
  try {
    sdb = new DatabaseSync(summaryDbPath, { readOnly: true });
    const rows = sdb
      .prepare(
        `SELECT conversation_id, title, preview, last_modified_time, workspace_uris, project_id, parent_conversation_id
         FROM conversation_summaries
         ORDER BY last_modified_time DESC`
      )
      .all();

    for (const row of rows) {
      // Skip child/subagent conversations
      if (row.parent_conversation_id && String(row.parent_conversation_id).trim()) {
        continue;
      }

      const convId = String(row.conversation_id);
      // Skip conversations whose backing .db / .pb file was deleted from disk
      if (
        hasConvDir &&
        !fs.existsSync(path.join(convDir, `${convId}.db`)) &&
        !fs.existsSync(path.join(convDir, `${convId}.pb`))
      ) {
        continue;
      }
      const ann = annotations.get(convId);
      const isArchived = Boolean(ann && ann.archived);
      if (!includeArchived && isArchived) {
        continue;
      }

      const workspacePaths = parseWorkspaceUrisJson(row.workspace_uris);
      const primaryPath = workspacePaths[0] || '';
      const updatedAt = normalizeTimestamp(row.last_modified_time) || new Date().toISOString();
      const projectId = row.project_id ? String(row.project_id).trim() : '';
      const title =
        (ann && ann.title && ann.title.trim()) ||
        (row.title && String(row.title).trim()) ||
        (row.preview && String(row.preview).trim().slice(0, 80)) ||
        `AGY 会话 ${convId.slice(0, 8)}`;

      // Register project entry keyed by project_id (or primaryPath fallback)
      const projKey = projectId || primaryPath.toLowerCase();
      if (projKey && primaryPath) {
        let proj = projectById.get(projKey);
        if (!proj) {
          proj = {
            agyProjectId: projectId || null,
            name: path.basename(primaryPath) || primaryPath,
            path: primaryPath,
            aliasPaths: [...workspacePaths],
            lastUsedAt: updatedAt,
            agent: 'agy',
          };
          projectById.set(projKey, proj);
          projects.push(proj);
        } else {
          for (const wp of workspacePaths) {
            if (!proj.aliasPaths.some((p) => p.toLowerCase() === wp.toLowerCase())) {
              proj.aliasPaths.push(wp);
            }
          }
          if (updatedAt > proj.lastUsedAt) {
            proj.lastUsedAt = updatedAt;
            proj.path = primaryPath;
            proj.name = path.basename(primaryPath) || primaryPath;
          }
        }
        for (const wp of proj.aliasPaths) {
          projectByPath.set(wp.toLowerCase(), proj);
        }
      }

      const resolvedProj = (projKey && projectById.get(projKey)) || null;
      sessions.push({
        sessionId: convId,
        projectId: projectId || null,
        projectPath: resolvedProj ? resolvedProj.path : primaryPath,
        projectName: resolvedProj ? resolvedProj.name : path.basename(primaryPath) || primaryPath,
        workspacePaths,
        title,
        archived: isArchived,
        updatedAt,
        source: 'agy_local',
      });
    }
  } catch {
    // Ignore missing/locked/incompatible summary DB gracefully.
  } finally {
    if (sdb) {
      try {
        sdb.close();
      } catch {
        // Ignore close error.
      }
    }
  }

  projects.sort((a, b) => (b.lastUsedAt || '').localeCompare(a.lastUsedAt || ''));
  return { sessions, projects, projectById, projectByPath };
}

function createAgyAdapter({
  repo,
  agyDataDir = getDefaultAgyDataDir(),
  agyBin = process.env.AGY_CLI_PATH || findAgyCli(),
  agentApiBin = process.env.AGY_AGENTAPI_BIN || null,
  lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || null,
  csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || null,
  serviceUrl = process.env.AGY_CONVERSATION_SERVICE_URL || null,
  isSidecar = Boolean(
    process.env.AGENTS_MANAGER_SIDECAR === '1' ||
      process.env.ANTIGRAVITY_SIDECAR_ID ||
      process.env.SIDECAR_ID
  ),
  fetchFn = global.fetch,
  execCli,
  spawnFn = spawn,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  let asUserSupport = null; // null = unprobed, true = sidecar --as-user works, false = sidecar-only rejected
  const { getModels, getUsage } = createAgyCliQueries({ command: agyBin, execCli });
  const activeDesktopTurns = new Set();

  function getConnectBaseUrl() {
    if (serviceUrl) return serviceUrl.replace(/\/+$/, '');
    if (lsAddress) {
      const addr = lsAddress.trim();
      return /^https?:\/\//i.test(addr) ? addr.replace(/\/+$/, '') : `http://${addr}`;
    }
    return null;
  }

  function hasOfficialConversationService() {
    return Boolean(getConnectBaseUrl() && csrfToken && typeof fetchFn === 'function');
  }

  function getConnectionStatus() {
    const connected = hasOfficialConversationService();
    const canResume = Boolean(connected && resolveAgentApiBinary(agyDataDir, agentApiBin));
    return {
      connected,
      canResume,
      isSidecar: Boolean(isSidecar || asUserSupport === true),
      asUserSupported: asUserSupport,
      cliAvailable: Boolean(agyBin),
      mode: connected ? 'conversation_service' : agyBin ? 'cli' : 'inbox_fallback',
      lsAddressPresent: Boolean(getConnectBaseUrl()),
    };
  }

  async function callDesktopService(service, method, payload, signal) {
    const base = getConnectBaseUrl();
    const timeout = AbortSignal.timeout(8000);
    const res = await fetchFn(`${base}/${service}/${method}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrfToken,
        'x-codeium-csrf-token': csrfToken,
      },
      body: JSON.stringify(payload || {}),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!res.ok) {
      throw new Error(`${method} HTTP ${res.status}`);
    }
    return res.json();
  }

  function callConversationService(method, payload, signal) {
    return callDesktopService(DESKTOP_CONVERSATIONS, method, payload, signal);
  }

  function discoverProjects() {
    return readAgyLocalCatalog(agyDataDir).projects;
  }

  async function listModels() {
    const { data, status } = await getModels();
    return {
      defaultModel: null,
      models: data,
      cliStatus: status,
    };
  }

  async function listSessions({
    projectPath,
    projectId,
    includeArchived = false,
    includeUnassigned = false,
    limit = 50,
  } = {}) {
    const catalog = readAgyLocalCatalog(agyDataDir, { includeArchived });
    const bySession = new Map();
    let liveCatalogLoaded = false;
    const enforceProjectBinding = !includeUnassigned && catalog.projects.length > 0;

    // Determine target project match criteria (handles multi-path AGY projects seamlessly)
    const normalizedFilterPath = projectPath ? normalizeProjectPath(projectPath).toLowerCase() : null;
    const matchedProj =
      (projectId && catalog.projectById.get(projectId)) ||
      (normalizedFilterPath && catalog.projectByPath.get(normalizedFilterPath)) ||
      null;
    const targetProjectId = projectId || (matchedProj && matchedProj.agyProjectId) || null;
    const targetPathSet = new Set();
    if (normalizedFilterPath) targetPathSet.add(normalizedFilterPath);
    if (matchedProj && Array.isArray(matchedProj.aliasPaths)) {
      for (const alias of matchedProj.aliasPaths) targetPathSet.add(alias.toLowerCase());
    }

    const matchesFilter = (entry) => {
      if (!normalizedFilterPath && !projectId) return true;
      if (targetProjectId && entry.projectId && entry.projectId === targetProjectId) return true;
      if (entry.projectPath && targetPathSet.has(normalizeProjectPath(entry.projectPath).toLowerCase())) {
        return true;
      }
      if (Array.isArray(entry.workspacePaths)) {
        for (const wp of entry.workspacePaths) {
          if (targetPathSet.has(normalizeProjectPath(wp).toLowerCase())) return true;
        }
      }
      return false;
    };

    // 1. Official live ConversationService when env is connected (authoritative source!)
    if (hasOfficialConversationService()) {
      try {
        const body = { pageSize: Math.min(Number(limit) || 50, 100), includeArchived: Boolean(includeArchived) };
        if (targetProjectId) body.projectId = targetProjectId;
        const data = await callConversationService('ListConversations', body);
        for (const conv of data.conversations || []) {
          const cid = conv.id;
          if (!cid) continue;
          const isArchived = Boolean(conv.annotations && conv.annotations.archived);
          if (!includeArchived && isArchived) continue;
          const convProjId = conv.metadata && conv.metadata.projectId ? conv.metadata.projectId : null;
          const projMeta = (convProjId && catalog.projectById.get(convProjId)) || null;
          const entry = {
            sessionId: cid,
            projectId: convProjId,
            projectPath: projMeta ? projMeta.path : '',
            projectName: projMeta ? projMeta.name : '',
            workspacePaths: projMeta ? projMeta.aliasPaths : [],
            title:
              (conv.annotations && conv.annotations.title) ||
              (conv.state && conv.state.summary ? String(conv.state.summary).slice(0, 80) : '') ||
              `AGY 会话 ${cid.slice(0, 8)}`,
            archived: isArchived,
            updatedAt: (conv.state && conv.state.updateTime) || (conv.metadata && conv.metadata.createTime) || null,
            source: 'agy_service',
          };
          if (enforceProjectBinding && !entry.projectId && !entry.projectPath) {
            continue;
          }
          if (matchesFilter(entry)) {
            bySession.set(cid, entry);
          }
        }
        liveCatalogLoaded = true;
      } catch {
        // Fall through cleanly to local catalog + repo runs when live service unreachable.
      }
    }

    // 2. Local Antigravity conversation_summaries.db
    if (!liveCatalogLoaded) {
      for (const s of catalog.sessions) {
        if (enforceProjectBinding && !s.projectId && !s.projectPath) continue;
        if (!matchesFilter(s)) continue;
        bySession.set(s.sessionId, s);
      }
    }

    // 3. AgentsManager SQLite runs for AGY (only when live ConversationService wasn't loaded,
    //    or caller explicitly asked for includeUnassigned so deleted/headless CLI tests never
    //    pollute the live Antigravity Desktop sidebar!)
    if (repo && (!liveCatalogLoaded || includeUnassigned)) {
      const runs = repo.listRuns({ agent: 'agy', limit: Math.max((Number(limit) || 50) * 3, 100) });
      for (const run of runs) {
        const fromCli = run.meta?.delivery === 'agy_cli';
        if (fromCli && run.status !== 'succeeded') continue;
        if (liveCatalogLoaded && !fromCli) continue;
        if (!run.sessionId || bySession.has(run.sessionId)) continue;
        const normRunPath = run.projectPath ? normalizeProjectPath(run.projectPath).toLowerCase() : '';
        const runProjMeta = normRunPath ? catalog.projectByPath.get(normRunPath) || null : null;
        const entry = {
          sessionId: run.sessionId,
          projectId: runProjMeta ? runProjMeta.agyProjectId : null,
          projectPath: runProjMeta ? runProjMeta.path : run.projectPath,
          projectName: runProjMeta
            ? runProjMeta.name
            : run.projectPath
            ? path.basename(run.projectPath)
            : '',
          workspacePaths: runProjMeta
            ? runProjMeta.aliasPaths
            : run.projectPath
            ? [run.projectPath]
            : [],
          title:
            (run.prompt || '').split(/\r?\n/)[0].trim().slice(0, 80) ||
            `AGY 会话 ${run.sessionId}`,
          updatedAt: run.finishedAt || run.startedAt,
          source: fromCli ? 'agy_cli' : 'local_run',
        };
        if (enforceProjectBinding && !entry.projectId && !entry.projectPath) continue;
        if (matchesFilter(entry)) {
          bySession.set(run.sessionId, entry);
        }
      }
    }

    return Array.from(bySession.values())
      .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))
      .slice(0, Number(limit) || 50);
  }

  function getActivityMetrics() {
    let totalSteps = 0;
    let activeConversations = 0;
    if (agyDataDir) {
      const summaryDbPath = path.join(agyDataDir, 'conversation_summaries.db');
      if (fs.existsSync(summaryDbPath)) {
        let sdb;
        try {
          sdb = new DatabaseSync(summaryDbPath, { readOnly: true });
          const row = sdb
            .prepare(
              'SELECT COALESCE(SUM(step_count), 0) AS total_steps, COUNT(*) AS conv_count FROM conversation_summaries'
            )
            .get();
          if (row) {
            totalSteps = Number(row.total_steps || 0);
            activeConversations = Number(row.conv_count || 0);
          }
        } catch {
          // Ignore missing/locked DB.
        } finally {
          if (sdb) {
            try {
              sdb.close();
            } catch {
              // Ignore.
            }
          }
        }
      }
    }
    const totalRuns = repo ? repo.listRuns({ agent: 'agy', limit: 10000 }).length : 0;
    return { totalSteps, totalRuns, activeConversations };
  }

  async function getQuotaSnapshot({ settings = {}, localRuns = [], calibrationEstimate = null, now = Date.now() } = {}) {
    const usage = await getUsage();
    if (usage.status === 'available') {
      const buckets = usage.data.flatMap((group) => group.buckets);
      const window = (id) => {
        const bucket = buckets.find((entry) => entry.id === id);
        return {
          used: null,
          limit: null,
          remainingPct: bucket?.remainingPct ?? null,
          usedPct: bucket ? Math.round((100 - bucket.remainingPct) * 100) / 100 : null,
          resetAt: bucket?.resetAt ?? null,
          windowReset: false,
        };
      };
      return {
        agent: 'agy', source: 'agy_cli', planType: null, cliStatus: usage.status,
        fiveHour: window('gemini-5h'), weekly: window('gemini-weekly'),
        groups: usage.data, updatedAt: usage.updatedAt,
      };
    }
    const runs = localRuns.length > 0 ? localRuns : repo ? repo.listRuns({ agent: 'agy', limit: 500 }) : [];
    const base = { ...buildAgyQuotaSnapshot({ settings, localRuns: runs, now }), cliStatus: usage.status };

    if (calibrationEstimate && (calibrationEstimate.fiveHour || calibrationEstimate.weekly)) {
      const hasEstimateDrop =
        (calibrationEstimate.fiveHour && calibrationEstimate.fiveHour.estimatedDrop > 0) ||
        (calibrationEstimate.weekly && calibrationEstimate.weekly.estimatedDrop > 0);
      const next = {
        ...base,
        source: hasEstimateDrop ? 'calibrated_estimate' : 'manual_calibrated',
        fiveHour: { ...base.fiveHour },
        weekly: { ...base.weekly },
        calibration: calibrationEstimate,
        updatedAt: calibrationEstimate.latestTimestamp || base.updatedAt,
      };
      if (calibrationEstimate.fiveHour) {
        next.fiveHour.remainingPct = calibrationEstimate.fiveHour.remainingPct;
        next.fiveHour.usedPct = calibrationEstimate.fiveHour.usedPct;
        next.fiveHour.resetAt = calibrationEstimate.fiveHour.resetAt || next.fiveHour.resetAt;
        next.fiveHour.windowReset = Boolean(calibrationEstimate.fiveHour.windowReset);
      }
      if (calibrationEstimate.weekly) {
        next.weekly.remainingPct = calibrationEstimate.weekly.remainingPct;
        next.weekly.usedPct = calibrationEstimate.weekly.usedPct;
        next.weekly.resetAt = calibrationEstimate.weekly.resetAt || next.weekly.resetAt;
        next.weekly.windowReset = Boolean(calibrationEstimate.weekly.windowReset);
      }
      return next;
    }

    return base;
  }

  function listInboxRuns({ projectPath, limit = 50 } = {}) {
    if (!repo) return [];
    return repo.listRuns({ agent: 'agy', status: 'inbox_pending', projectPath, limit });
  }

  function completeInboxRun(runId, { outputText = '', sessionId, status = 'succeeded', errorMessage = null } = {}) {
    if (!repo) throw new Error('Repository is required to complete AGY inbox runs');
    const existing = repo.getRun(runId);
    if (!existing) throw new Error(`Run not found: ${runId}`);
    if (existing.agent !== 'agy') {
      throw new Error(`Run ${runId} belongs to agent "${existing.agent}", not "agy"`);
    }
    const finalStatus = status === 'failed' ? 'failed' : 'succeeded';
    const updated = repo.updateRun(runId, {
      status: finalStatus,
      outputText: String(outputText || ''),
      sessionId: sessionId || existing.sessionId,
      finishedAt: new Date().toISOString(),
      errorMessage: finalStatus === 'failed' ? errorMessage || 'Marked failed by AGY' : null,
    });
    return updated;
  }

  function execAgentApi(bin, args, { signal, turnTimeoutMs }) {
    return new Promise((resolve) => {
      const env = { ...process.env };
      if (lsAddress) env.ANTIGRAVITY_LS_ADDRESS = lsAddress;
      if (csrfToken) env.ANTIGRAVITY_CSRF_TOKEN = csrfToken;

      let child;
      try {
        child = spawnFn(bin, args, {
          shell: false,
          windowsHide: true,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        resolve({ code: 1, stdout: '', stderr: err.message });
        return;
      }

      let stdout = '';
      let stderr = '';
      let settled = false;
      const onAbort = () => {
        try {
          child.kill('SIGTERM');
        } catch {
          // Ignore.
        }
      };
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
      const timer =
        turnTimeoutMs > 0
          ? setTimeout(() => {
              try {
                child.kill('SIGTERM');
              } catch {
                // Ignore.
              }
            }, turnTimeoutMs)
          : null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
      };

      if (child.stdout) child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
      if (child.stderr) child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ code: 1, stdout, stderr: stderr || err.message });
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ code: code == null ? 1 : code, stdout: stdout.trim(), stderr: stderr.trim() });
      });
    });
  }

  async function sendToExistingConversation({
    runId,
    sessionId,
    model,
    prompt,
    onEvent,
    signal,
    turnTimeoutMs,
    requireUserDelivery = false,
  }) {
    const bin = resolveAgentApiBinary(agyDataDir, agentApiBin);
    if (!bin) {
      throw new Error('未找到 Antigravity 官方 agentapi 可执行文件');
    }

    const requestedModel = model && String(model).trim() ? String(model).trim() : null;
    let first = null;

    // Attempt 1: send as user (supports model selection when running with sidecar privilege)
    if (asUserSupport !== false) {
      const userArgs = ['agentapi', 'send-message', '--as-user'];
      if (requestedModel) {
        userArgs.push(`--model=${requestedModel}`);
      }
      userArgs.push(String(sessionId), String(prompt || ''));

      first = await execAgentApi(bin, userArgs, { signal, turnTimeoutMs });
      if (first.code === 0) {
        asUserSupport = true;
        if (typeof onEvent === 'function') {
          onEvent({
            runId,
            agent: 'agy',
            type: 'agy_service',
            data: { sessionId, mode: 'as-user', model: requestedModel, stdout: first.stdout },
          });
        }
        return {
          sessionId,
          outputText: `已以用户身份向 Antigravity 已有对话 (${sessionId})${
            requestedModel ? `（模型档位：${requestedModel}）` : ''
          } 发送消息，请直接在 Antigravity 客户端该对话窗口查看回复。${
            first.stdout ? `\n${first.stdout}` : ''
          }`,
          rawEvents: [{ mode: 'as-user', model: requestedModel, stdout: first.stdout }],
          status: 'succeeded',
          errorMessage: null,
        };
      }

      if (/sidecar|as-user/i.test(first.stderr || '')) {
        asUserSupport = false;
      }
    }

    if (requireUserDelivery) {
      throw new Error(first?.stderr || '当前 AGY 连接无法以用户身份向桌面会话发送。');
    }

    // Attempt 2: fallback to standard agentapi send-message (works from agent-hosted daemon too!)
    const fallbackArgs = [
      'agentapi',
      'send-message',
      '--title=AgentsManager',
      String(sessionId),
      String(prompt || ''),
    ];
    const second = await execAgentApi(bin, fallbackArgs, { signal, turnTimeoutMs });
    if (second.code === 0) {
      const modelNotice = requestedModel
        ? `（注：当前非 Sidecar 模式，无法在旧对话切换模型「${requestedModel}」，将沿用该对话原模型；启用 AgentsManager 插件 Sidecar 后可解锁旧对话切模型）`
        : '';
      if (typeof onEvent === 'function') {
        onEvent({
          runId,
          agent: 'agy',
          type: 'agy_service',
          data: {
            sessionId,
            mode: 'agent-message',
            modelIgnored: Boolean(requestedModel),
            stdout: second.stdout,
          },
        });
      }
      return {
        sessionId,
        outputText: `已将消息送达 Antigravity 已有对话 (${sessionId})${modelNotice}，请直接在 Antigravity 客户端该对话窗口查看回复。${
          second.stdout ? `\n${second.stdout}` : ''
        }`,
        rawEvents: [{ mode: 'agent-message', modelIgnored: Boolean(requestedModel), stdout: second.stdout }],
        status: 'succeeded',
        errorMessage: null,
      };
    }

    throw new Error(second.stderr || (first && first.stderr) || 'agentapi send-message 调用失败');
  }

  async function runDesktopTurn({ runId, sessionId, model, prompt, onEvent, signal, turnTimeoutMs }) {
    if (activeDesktopTurns.has(sessionId)) throw new Error('该 AGY 会话已有 AgentsManager 任务在运行。');
    activeDesktopTurns.add(sessionId);
    const signals = signal ? [signal] : [];
    if (turnTimeoutMs > 0) signals.push(AbortSignal.timeout(turnTimeoutMs));
    const turnSignal = AbortSignal.any(signals);
    const ls = (method, payload) => callDesktopService(DESKTOP_LANGUAGE_SERVER, method, payload, turnSignal);
    const readState = async () => (await callConversationService('GetConversation', { conversationId: sessionId }, turnSignal)).state?.runState;
    const readMetadata = () => ls('GetConversationMetadata', { conversationId: sessionId });
    let delivered = false;

    try {
      const [state, metadata, modelList] = await Promise.all([
        readState(), readMetadata(), model ? ls('GetAvailableModels', {}) : null,
      ]);
      if (state !== 'RUN_STATE_IDLE') throw new Error('该 AGY 会话尚未空闲。');
      let expectedModel;
      if (model) {
        const catalog = modelList?.response;
        const offered = catalog?.models?.[model];
        const selectable = catalog?.agentModelSorts?.some((sort) =>
          sort.groups?.some((group) => group.modelIds?.includes(model)));
        if (!selectable || !offered?.model || offered.disabled) {
          throw new Error(`当前 AGY 桌面账号未提供模型「${model}」。`);
        }
        expectedModel = offered.model;
      }

      const firstNewStep = Number(metadata.numSteps ?? 0);
      turnSignal.throwIfAborted();
      const receipt = await sendToExistingConversation({
        runId, sessionId, model, prompt, onEvent, signal: turnSignal, turnTimeoutMs, requireUserDelivery: true,
      });
      delivered = true;
      let lastReadCount = firstNewStep;

      while (!turnSignal.aborted) {
        if (await readState() === 'RUN_STATE_IDLE') {
          const { numSteps } = await readMetadata();
          if (Number(numSteps) > lastReadCount) {
            const { steps } = await ls('GetCascadeTrajectorySteps', { cascadeId: sessionId });
            if (!Array.isArray(steps)) throw new Error('AGY 桌面端未返回有效的会话记录。');
            const newSteps = steps.slice(firstNewStep);
            const input = newSteps.find((step) => step.userInput?.items?.map((item) => item.text || '').join('') === prompt);
            if (!input) {
              lastReadCount = steps.length;
            } else {
              const executionId = input.metadata?.executionId;
              const turnSteps = newSteps.slice(newSteps.indexOf(input) + 1).filter((step) =>
                executionId && step.metadata?.executionId === executionId);
              const reply = turnSteps.findLast((step) =>
                step.status === 'CORTEX_STEP_STATUS_DONE' &&
                step.plannerResponse?.response?.trim());
              if (reply) {
                if (expectedModel && reply.metadata?.generatorModel !== expectedModel) {
                  throw new Error(`AGY 回读记录的生成模型与「${model}」不一致。`);
                }
                return {
                  ...receipt,
                  outputText: reply.plannerResponse.response.trim(),
                  rawEvents: [...receipt.rawEvents, { type: 'agy_desktop_reply', model: model || null, executionId }],
                };
              }
              if (turnSteps.some((step) => step.status === 'CORTEX_STEP_STATUS_ERROR')) {
                throw new Error('AGY 桌面会话本轮生成失败。');
              }
            }
          }
        }
        await delay(1000, undefined, { signal: turnSignal });
      }
      turnSignal.throwIfAborted();
    } catch (error) {
      if (turnSignal.aborted) {
        const status = signal?.aborted ? 'cancelled' : 'failed';
        const reason = status === 'cancelled' ? '已停止等待 AGY' : '等待 AGY 超时';
        return {
          sessionId, outputText: '', rawEvents: [], status,
          errorMessage: delivered ? `${reason}，提示词已送达桌面会话。` : reason,
        };
      }
      throw error;
    } finally {
      activeDesktopTurns.delete(sessionId);
    }
  }

  async function tryConversationService({ projectPath, projectId, sessionId, model, prompt, onEvent }) {
    const catalog = readAgyLocalCatalog(agyDataDir);
    const normalizedPath = projectPath ? normalizeProjectPath(projectPath).toLowerCase() : null;
    const resolvedProjectId =
      projectId ||
      (normalizedPath && catalog.projectByPath.get(normalizedPath)?.agyProjectId) ||
      undefined;

    const data = await callConversationService('CreateConversation', {
      projectId: resolvedProjectId,
      model: model || undefined,
      prompt: prompt ? [{ text: String(prompt) }] : undefined,
      tags: ['agents-manager'],
    });
    const conv = data.conversation || data;
    if (typeof onEvent === 'function') {
      onEvent({ type: 'agy_service', data: conv });
    }
    return {
      sessionId: conv.id || sessionId || null,
      outputText: `已在 Antigravity 左侧新建并启动对话 (${conv.id || ''})，请直接在 Antigravity 客户端查看实时执行过程。`.trim(),
      rawEvents: [conv],
      status: 'succeeded',
      errorMessage: null,
    };
  }

  function runViaCli({ runId, projectPath, sessionId, model, reasoningEffort, prompt, sandbox, onEvent, signal, turnTimeoutMs }) {
    return new Promise((resolve) => {
      const args = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
      if (runId) args.push('--settings', HUB_SESSION_SETTINGS);
      if (sessionId) args.push('--conversation', sessionId);
      if (model) args.push('--model', model);
      if (reasoningEffort) args.push('--effort', reasoningEffort);
      if (sandbox !== 'danger-full-access') args.push('--sandbox');
      if (sandbox === 'read-only') args.push('--mode', 'plan');

      let child;
      try {
        child = spawnFn(agyBin, args, {
          cwd: projectPath || undefined,
          env: runId ? { ...process.env, AGENTS_MANAGER_MCP_PARENT_RUN_ID: runId } : process.env,
          shell: false,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        resolve({
          sessionId: sessionId || null,
          outputText: '',
          rawEvents: [],
          status: 'failed',
          errorMessage: `Failed to spawn AGY CLI: ${err.message}`,
        });
        return;
      }

      let stdoutBuffer = '';
      let stderr = '';
      let settled = false;
      let aborted = false;
      let timedOut = false;
      let result = null;
      let activeSessionId = sessionId || null;

      const emit = (event) => {
        if (typeof onEvent === 'function') onEvent({ runId, agent: 'agy', ...event });
      };

      const handleLine = (line) => {
        if (!line.trim()) return;
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          emit({ type: 'stdout', text: line });
          return;
        }
        if (event?.event === 'init') activeSessionId = event.conversation_id || activeSessionId;
        if (event?.event === 'result') result = event.result;
        const delta = event?.step_update?.text_delta;
        if (typeof delta === 'string' && delta) emit({ type: 'stdout', text: delta });
      };

      const onAbort = () => {
        aborted = true;
        try {
          child.kill('SIGTERM');
        } catch {
          // Ignore.
        }
      };

      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }

      const timer =
        turnTimeoutMs > 0
          ? setTimeout(() => {
              timedOut = true;
              try {
                child.kill('SIGTERM');
              } catch {
                // Ignore.
              }
            }, turnTimeoutMs)
          : null;

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
      };

      if (child.stdout) {
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (text) => {
          stdoutBuffer += text;
          const lines = stdoutBuffer.split(/\r?\n/);
          stdoutBuffer = lines.pop();
          lines.forEach(handleLine);
        });
      }
      if (child.stderr) {
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (text) => {
          stderr += text;
          emit({ type: 'stderr', text });
        });
      }
      if (child.stdin) {
        child.stdin.on('error', () => {});
        if (!aborted) {
          child.stdin.end(`${JSON.stringify({ event: 'user', message: { content: String(prompt || '') } })}\n`);
        }
      }

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({
          sessionId: activeSessionId,
          outputText: '',
          rawEvents: [],
          status: 'failed',
          errorMessage: err.message,
        });
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        handleLine(stdoutBuffer);
        const denied = result?.denied_actions?.length > 0 || /was auto-denied/i.test(stderr);
        const succeeded = !aborted && !timedOut && !denied && code === 0 && result?.status === 'SUCCESS';
        let errorMessage = null;
        if (aborted) errorMessage = 'Run cancelled by user';
        else if (timedOut) errorMessage = `AGY CLI run timed out after ${turnTimeoutMs}ms`;
        else if (denied) errorMessage = stderr.trim() || 'AGY CLI denied a tool call';
        else if (!succeeded) errorMessage = result?.error || stderr.trim() || 'AGY CLI did not return a successful result';
        resolve({
          sessionId: result?.conversation_id || activeSessionId,
          outputText: result?.response?.trim() || '',
          rawEvents: result ? [result] : [],
          status: aborted ? 'cancelled' : succeeded ? 'succeeded' : 'failed',
          errorMessage,
        });
      });
    });
  }

  async function runTurn({
    runId,
    projectPath,
    projectId,
    sessionId,
    model,
    reasoningEffort,
    prompt,
    mode = 'ask',
    sandbox = 'read-only',
    onEvent,
    signal,
    requireReply = false,
    timeoutMs: turnTimeoutMs = timeoutMs,
  } = {}) {
    const requestedModel = String(model || '').trim();
    const explicitCliModel = requestedModel && !LEGACY_DESKTOP_MODELS.has(requestedModel);
    const previousRun = sessionId && repo?.listRuns({ agent: 'agy', sessionId, status: 'succeeded', limit: 1 })[0];
    const cliSession = previousRun?.meta?.delivery === 'agy_cli';
    const stop = (errorMessage, status = 'failed') => ({
      sessionId: sessionId || null, outputText: '', rawEvents: [], status, errorMessage,
    });
    if (signal?.aborted) return stop('Run cancelled by user', 'cancelled');

    if (sessionId && !cliSession && (explicitCliModel || requireReply)) {
      if (!hasOfficialConversationService() || !(isSidecar || asUserSupport === true)) {
        return stop(explicitCliModel ? '为 AGY 桌面旧会话指定模型需要已连接的 AgentsManager Sidecar。' :
          'AGY 桌面会话未连接。启动 AgentsManager Sidecar 后可续聊，或选择新建 AGY CLI 会话。');
      }
      try {
        return await runDesktopTurn({
          runId, sessionId: String(sessionId).trim(), model: explicitCliModel ? requestedModel : undefined, prompt: String(prompt || ''),
          onEvent, signal, turnTimeoutMs,
        });
      } catch (error) {
        return stop(error.message);
      }
    }
    if (cliSession || explicitCliModel || (agyBin && !sessionId && (requireReply || !hasOfficialConversationService()))) {
      const catalog = await getModels();
      if (signal?.aborted) return stop('Run cancelled by user', 'cancelled');
      if (catalog.status === 'available') {
        if (requestedModel && !catalog.data.some((entry) => entry.id === requestedModel)) {
          return stop(`当前 AGY CLI 账号未提供模型「${requestedModel}」。`);
        }
        const run = runId && repo?.getRun(runId);
        if (run) repo.updateRun(run.id, { meta: { ...run.meta, delivery: 'agy_cli' } });
        return runViaCli({
          runId, projectPath, sessionId, model: requestedModel, reasoningEffort, prompt,
          sandbox: mode === 'review' ? 'read-only' : sandbox, onEvent, signal, turnTimeoutMs,
        });
      }
      if (cliSession || explicitCliModel || requireReply) {
        return stop('无法读取 AGY CLI 的可用模型。请检查 agy models 并确认 CLI 登录状态。');
      }
    }

    if (requireReply) {
      return stop('实时提问需要可用的 AGY CLI，请检查安装与登录状态。');
    }

    if (hasOfficialConversationService()) {
      if (sessionId && String(sessionId).trim()) {
        try {
          return await sendToExistingConversation({
            runId,
            sessionId: String(sessionId).trim(),
            model,
            prompt,
            onEvent,
            signal,
            turnTimeoutMs,
          });
        } catch (err) {
          if (typeof onEvent === 'function') {
            onEvent({
              runId,
              agent: 'agy',
              type: 'fallback',
              message: `向已有 AGY 对话发送失败 (${err.message})，改入 AGY 收件箱。`,
            });
          }
        }
      } else {
        try {
          return await tryConversationService({ projectPath, projectId, sessionId, model, prompt, onEvent });
        } catch (err) {
          if (typeof onEvent === 'function') {
            onEvent({
              runId,
              agent: 'agy',
              type: 'fallback',
              message: `ConversationService unavailable (${err.message}), queueing in AGY Inbox.`,
            });
          }
        }
      }
    }

    // Default safe fallback: queue into local AGY Inbox so the active Antigravity conversation
    // can pull via hub_list_inbox and complete via hub_complete_inbox_run.
    if (repo && runId && repo.getRun(runId)) {
      repo.updateRun(runId, {
        status: 'inbox_pending',
        sandbox,
        meta: {
          ...(repo.getRun(runId).meta || {}),
          delivery: 'agy_inbox',
          mode,
          model: model || null,
        },
      });
    }

    const event = {
      runId,
      agent: 'agy',
      type: 'inbox_pending',
      message: 'Queued in AGY Inbox. Active Antigravity session can claim via hub_list_inbox and complete via hub_complete_inbox_run.',
    };
    if (typeof onEvent === 'function') {
      onEvent(event);
    }

    return {
      sessionId: sessionId || null,
      outputText: '',
      rawEvents: [event],
      status: 'inbox_pending',
      sandbox,
      errorMessage: null,
    };
  }

  function getSessionHistory({ sessionId, limit = 60 } = {}) {
    return readAgySessionHistory({
      agyDataDir,
      sessionId,
      limit,
    });
  }

  return {
    id: 'agy',
    displayName: 'Antigravity (AGY)',
    getConnectionStatus,
    getActivityMetrics,
    discoverProjects,
    listModels,
    listSessions,
    getSessionHistory,
    getQuotaSnapshot,
    listInboxRuns,
    completeInboxRun,
    runTurn,
  };
}

module.exports = {
  getDefaultAgyDataDir,
  readAgyLocalCatalog,
  createAgyAdapter,
};
