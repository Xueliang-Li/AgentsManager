'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFileSync, spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { readWhaleLedger, summarizeWhaleLedger } = require('../quota/deepseek-whale-ledger');
const { normalizeProjectPath } = require('../store/repository');
const { readDshSessionCatalog, readDshWorkspaceStore, isExistingDirectory } = require('./dsh-session-catalog');
const { runDshSdkTurn } = require('./dsh-sdk-turn');
const { createDshDesktopClient } = require('./dsh-desktop-client');
const { readDeepSeekSessionHistory } = require('./session-history');

const MODELS = [
  { id: 'deepseek-flash', label: 'DeepSeek Flash' },
  { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' },
];
const BALANCE_URL = 'https://api.deepseek.com/user/balance';
const DSH_ACCOUNT_NOT_SIGNED_IN = 'ACCOUNT_SIGN_IN_REQUIRED';
const SDK_PRESETS = new Set(['standard', 'minimal', 'ptc']);

function resolveDesktopDshCommand(executable) {
  const asar = path.join(path.dirname(executable), 'resources', 'app.asar');
  if (!fs.existsSync(executable) || !fs.existsSync(asar)) return null;
  const entry = path.join(asar, 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');
  return { command: executable, prefix: ['--expose-internals', entry], env: { ELECTRON_RUN_AS_NODE: '1' } };
}

function resolveDshCommand(bin) {
  if (!bin) return null;
  if (/^DeepSeek Harness\.exe$/i.test(path.basename(bin))) return resolveDesktopDshCommand(bin);
  if (/\.[cm]?js$/i.test(bin)) return { command: process.execPath, prefix: [bin] };
  if (!/\.(cmd|bat)$/i.test(bin)) return { command: bin, prefix: [] };

  const dir = path.dirname(bin);
  const npmEntry = path.join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
  if (fs.existsSync(npmEntry)) return { command: process.execPath, prefix: [npmEntry] };

  const desktop = path.resolve(dir, '../../../..');
  return resolveDesktopDshCommand(path.join(desktop, 'DeepSeek Harness.exe'));
}

function resolveBuiltInPreset(cli, preset) {
  if (!SDK_PRESETS.has(preset)) return null;
  const filename = `${preset}.patch.yml`;
  const entry = cli.prefix.at(-1) || cli.command;
  if (cli.env?.ELECTRON_RUN_AS_NODE) {
    return path.resolve(path.dirname(entry), '../..', 'dsh-web-app', 'presets', filename);
  }
  try {
    const dir = path.dirname(fs.realpathSync(entry));
    const adjacent = path.resolve(dir, '../..', 'dsh-web-app', 'presets', filename);
    return fs.existsSync(adjacent) ? adjacent : require.resolve(`@deepseek-ai/dsh-web-app/presets/${filename}`, { paths: [dir] });
  } catch {
    return null;
  }
}

function findDshCommand() {
  const windows = process.platform === 'win32';
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  if (windows && process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, 'npm'));
  dirs.push(path.join(os.homedir(), '.local', 'bin'));
  for (const dir of dirs) {
    for (const name of windows ? ['dsh.exe', 'dsh.cmd'] : ['dsh']) {
      const candidate = path.resolve(dir.replace(/^"|"$/g, ''), name);
      if (fs.existsSync(candidate)) {
        const invocation = resolveDshCommand(candidate);
        if (invocation) return invocation;
      }
    }
  }
  if (!windows) return null;
  try {
    const candidates = execFileSync('powershell.exe', ['-NoProfile', '-Command', [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      "Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Path -Unique",
      "$registrations = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', 'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'",
      "Get-ItemProperty -Path $registrations -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -eq 'DeepSeek Harness' -and $_.InstallLocation } | ForEach-Object { Join-Path $_.InstallLocation 'DeepSeek Harness.exe' }",
    ].join('\n')],
    { encoding: 'utf8', timeout: 9000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    for (const executable of candidates.split(/\r?\n/)) {
      if (!path.isAbsolute(executable)) continue;
      const invocation = resolveDesktopDshCommand(executable);
      if (invocation) return invocation;
    }
  } catch {
    // Windows installation metadata is optional when using the npm CLI.
  }
  return null;
}

function createDeepSeekAdapter({ repo, apiKey = process.env.DEEPSEEK_API_KEY, dshBin = process.env.DSH_CLI_PATH,
  dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh'),
  fetchFn = global.fetch, spawnFn = spawn, timeoutMs = 10 * 60_000, readUsageLedger = () => readWhaleLedger(dshHome),
  desktop = createDshDesktopClient(dshHome) } = {}) {
  let invocation;
  let pendingBalance;
  let balanceCache;
  let balanceExpiry = 0;
  let catalog = [];
  let catalogExpiry = 0;
  const key = apiKey?.trim();

  function getInvocation() {
    invocation ??= dshBin === undefined ? findDshCommand() : resolveDshCommand(dshBin);
    return invocation;
  }

  function listModels() {
    return { defaultModel: MODELS[0].id, models: MODELS };
  }

  function getCatalog() {
    if (Date.now() >= catalogExpiry) {
      catalog = readDshSessionCatalog(dshHome);
      catalogExpiry = Date.now() + 2000;
    }
    return catalog;
  }

  function formatFallbackDshTitle(sessionId) {
    const clean = String(sessionId || '').replace(/^session-/i, '').trim();
    return clean ? `新会话 (${clean.slice(0, 6)})` : '新会话';
  }

  async function discoverProjects() {
    const projects = new Map();
    const liveWorkspaces = await desktop.catalog();
    const workspaceStore = readDshWorkspaceStore(dshHome);

    if (Array.isArray(liveWorkspaces) && liveWorkspaces.length > 0) {
      // Preserve live DSH Desktop sidebar ordering and keep moved-folder workspaces visible too
      for (const workspace of liveWorkspaces) {
        const normPath = normalizeProjectPath(workspace.path);
        const key = normPath.toLowerCase();
        if (!key) continue;
        projects.set(key, {
          path: normPath,
          name: workspace.name || path.basename(normPath) || normPath,
          projectAvailable: isExistingDirectory(normPath),
          deepseekDesktop: true,
        });
      }
      // Keep any additional local catalog projects only if no workspace.json exists (back-compat for tests)
      if (!workspaceStore) {
        for (const session of getCatalog()) {
          const key = session.projectPath.toLowerCase();
          if (session.projectAvailable && !projects.has(key)) {
            projects.set(key, {
              name: session.projectName,
              path: session.projectPath,
              projectAvailable: true,
              lastUsedAt: session.updatedAt,
            });
          }
        }
      }
      return [...projects.values()];
    }

    if (workspaceStore && workspaceStore.workspaces.length > 0) {
      for (const ws of workspaceStore.workspaces) {
        const key = ws.path.toLowerCase();
        if (!projects.has(key)) {
          projects.set(key, {
            name: ws.name,
            path: ws.path,
            projectAvailable: ws.available,
            lastUsedAt: ws.updatedAt,
          });
        }
      }
    } else {
      for (const session of getCatalog()) {
        const key = session.projectPath.toLowerCase();
        if (session.projectAvailable && !projects.has(key)) {
          projects.set(key, {
            name: session.projectName,
            path: session.projectPath,
            projectAvailable: true,
            lastUsedAt: session.updatedAt,
          });
        }
      }
    }
    return [...projects.values()];
  }

  function resolveSessionProjectPath(sessionId) {
    const session = getCatalog().find((entry) => entry.sessionId === sessionId);
    const run = !session && repo?.listRuns({ agent: 'deepseek', sessionId, status: 'succeeded', limit: 1 })[0];
    return session?.projectPath || run?.projectPath || '';
  }

  function listSessions({
    projectPath,
    limit = 50,
    includeArchived = false,
    hideUntitled = false,
    onlyAvailable = false,
    workspaceOnly = false,
  } = {}) {
    const sessions = new Map(getCatalog().map((entry) => [entry.sessionId, entry]));
    const runs = repo?.listRuns({ agent: 'deepseek', status: 'succeeded', limit: Math.max(100, limit * 3) }) || [];
    for (const run of runs) {
      if (!run.sessionId) continue;
      const existing = sessions.get(run.sessionId);
      if (existing?.title || existing?.source === 'deepseek_managed') continue;
      sessions.set(run.sessionId, {
        sessionId: run.sessionId, projectPath: run.projectPath,
        projectAvailable: isExistingDirectory(run.projectPath),
        updatedAt: run.finishedAt || run.startedAt, source: 'deepseek_managed',
        ...existing,
        title: run.prompt?.split(/\r?\n/, 1)[0].slice(0, 100) || '',
      });
    }
    const filter = normalizeProjectPath(projectPath).toLowerCase();
    const workspaceStore = readDshWorkspaceStore(dshHome);

    if (workspaceOnly && workspaceStore && workspaceStore.workspaces.length > 0) {
      const list = [];
      for (const ws of workspaceStore.workspaces) {
        if (onlyAvailable && !ws.available) continue;
        if (filter && ws.path.toLowerCase() !== filter) continue;
        for (const sid of ws.sessionIds) {
          const archived = workspaceStore.archivedSessionIds.has(sid);
          if (!includeArchived && archived) continue;
          const cat = sessions.get(sid);
          const title = cat?.title || '';
          if (hideUntitled && !String(title).trim()) continue;
          list.push({
            ...cat,
            sessionId: sid,
            projectPath: ws.path,
            projectName: ws.name,
            projectAvailable: ws.available,
            archived,
            title: title || formatFallbackDshTitle(sid),
            updatedAt: cat?.updatedAt || ws.updatedAt || null,
            source: 'deepseek_workspace',
            requiresDesktop: Boolean(cat?.agentPreset && !SDK_PRESETS.has(cat.agentPreset)),
          });
        }
      }
      return list
        .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
        .slice(0, limit);
    }

    return [...sessions.values()]
      .filter((session) => !filter || session.projectPath.toLowerCase() === filter)
      .filter((session) => !onlyAvailable || session.projectAvailable !== false)
      .filter((session) => !hideUntitled || Boolean(session.title && String(session.title).trim()))
      .filter((session) => includeArchived || !workspaceStore?.archivedSessionIds?.has(session.sessionId))
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))).slice(0, limit)
      .map((session) => ({
        ...session,
        archived: Boolean(workspaceStore?.archivedSessionIds?.has(session.sessionId)),
        requiresDesktop: Boolean(session.agentPreset && !SDK_PRESETS.has(session.agentPreset)),
      }));
  }

  async function listDesktopSessions({ projectPath, includeArchived = false, limit = 50 } = {}) {
    const catalog = await desktop.catalog();
    if (!catalog) return [];
    const workspaceStore = readDshWorkspaceStore(dshHome);
    const filter = normalizeProjectPath(projectPath).toLowerCase();
    const sessions = new Map(listSessions({ includeArchived: true, limit: 1000 }).map((row) => [row.sessionId, row]));
    return catalog
      .filter((workspace) => !filter || normalizeProjectPath(workspace.path).toLowerCase() === filter)
      .flatMap((workspace) => {
        const normPath = normalizeProjectPath(workspace.path);
        const avail = isExistingDirectory(normPath);
        return (workspace.sessionIds || [])
          .filter((sessionId) => includeArchived || !workspaceStore?.archivedSessionIds?.has(sessionId))
          .map((sessionId) => {
            const existing = sessions.get(sessionId);
            return {
              ...existing,
              sessionId,
              projectPath: normPath,
              projectName: workspace.name,
              title: existing?.title || formatFallbackDshTitle(sessionId),
              archived: Boolean(workspaceStore?.archivedSessionIds?.has(sessionId)),
              source: 'deepseek_desktop',
              projectAvailable: avail,
              requiresDesktop: false,
            };
          });
      })
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
      .slice(0, limit);
  }

  async function getDesktopStatus() {
    return { connected: Boolean(await desktop.catalog()) };
  }

  async function queryBalance() {
    try {
      const response = await fetchFn(BALANCE_URL, {
        headers: { Authorization: `Bearer ${key}` }, redirect: 'error', signal: AbortSignal.timeout(6500),
      });
      if (response.status === 401 || response.status === 403) return { status: 'unauthorized' };
      if (!response.ok) return { status: 'unavailable' };
      const { is_available: funded, balance_infos: info } = await response.json();
      if (typeof funded !== 'boolean' || !Array.isArray(info)) return { status: 'unavailable' };
      const balances = info.filter((row) => row && ['CNY', 'USD'].includes(row.currency) &&
        [row.total_balance, row.granted_balance, row.topped_up_balance].every((v) => typeof v === 'string' && /^\d+(?:\.\d+)?$/.test(v)))
        .map((row) => ({ currency: row.currency, totalBalance: row.total_balance,
          grantedBalance: row.granted_balance, toppedUpBalance: row.topped_up_balance }));
      if (!balances.length && info.length) return { status: 'unavailable' };
      return { status: 'available', source: 'api', funded, balances, updatedAt: new Date().toISOString() };
    } catch {
      return { status: 'unavailable' };
    }
  }

  async function collectBalance() {
    const [official, ledger] = await Promise.all([
      key ? queryBalance() : { status: 'not_configured' },
      readUsageLedger(),
    ]);
    const { balance, pricingPeriod, usage } = summarizeWhaleLedger(ledger);
    const snapshot = official.status === 'available' ? official : balance || official;
    return { ...snapshot, pricingPeriod, usage };
  }

  async function getBalance() {
    if (Date.now() < balanceExpiry) return balanceCache;
    if (!pendingBalance) {
      pendingBalance = collectBalance().then((snapshot) => {
        balanceCache = snapshot;
        balanceExpiry = Date.now() + (snapshot.status === 'available' ? 30_000 : 5000);
        return snapshot;
      }).finally(() => {
        pendingBalance = null;
      });
    }
    return pendingBalance;
  }

  async function runHarness({ runId, prompt, projectPath, sessionId, model, mode = 'ask', sandbox, signal, onEvent }, provider) {
    const permission = mode === 'review' ? 'read-only' : sandbox || (mode === 'execute' ? 'workspace-write' : 'read-only');
    const result = (status, errorMessage, outputText = '', errorCode = null) => ({
      sessionId: sessionId || null, sandbox: permission, status, outputText, errorMessage, errorCode, rawEvents: [],
    });
    const failure = (detail, code) => {
      const diagnostic = String(detail || '');
      if (/already owned by an active write handle/i.test(diagnostic)) {
        return result('failed', '这个 DeepSeek 会话正由 DSH 桌面端或另一个任务打开（会话锁占用）。可打开 DSH 桌面桥接自动接管、释放原会话后重试，或在同项目另开会话。', '', 'DSH_SESSION_BUSY');
      }
      if (/one-shot runner does not compose|unknown agent preset|preset.+patch\.yml.+(?:not found|ENOENT)/i.test(diagnostic)) {
        return result('failed', '当前 DSH 运行时无法加载原会话预设。可在 DSH 桌面端续聊，或在同项目另开会话。', '', 'DSH_PRESET_UNAVAILABLE');
      }
      const errorCode = code || diagnostic.match(/(?:^|\n)(?:dsh:\s+)?([A-Z][A-Z_0-9]+):/)?.[1];
      if (errorCode === 'MISSING_CREDENTIAL' || errorCode === DSH_ACCOUNT_NOT_SIGNED_IN) {
        return result('failed', 'DeepSeek Harness 缺少登录凭据。请在 DSH 登录 DeepSeek 账号，或配置 DEEPSEEK_API_KEY。', '', errorCode);
      }
      if (errorCode === 'ACCOUNT_TOKEN_INVALID') {
        return result('failed', 'DeepSeek Harness 的账号登录已失效。请在 DSH 重新登录。', '', errorCode);
      }
      let message = diagnostic.trim().replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[已隐藏]');
      if (key) message = message.replaceAll(key, '[已隐藏]');
      return result('failed', message.slice(0, 4096) || 'DeepSeek Harness 未完成任务。', '', errorCode);
    };
    if (signal?.aborted) return result('cancelled', '任务已取消。');
    if (!['read-only', 'workspace-write'].includes(permission)) {
      return result('failed', 'DeepSeek Harness 支持只读和工作区写入。');
    }
    const selected = model || MODELS[0].id;
    if (!MODELS.some((entry) => entry.id === selected)) return result('failed', 'DeepSeek 模型不在受支持的列表中。');
    const cli = getInvocation();
    if (!cli) return result('failed', '未找到 DeepSeek Harness CLI。请安装 @deepseek-ai/dsh 或设置 DSH_CLI_PATH。');
    const nativePreset = sessionId && getCatalog().find((entry) => entry.sessionId === sessionId)?.agentPreset;
    const presetPatch = nativePreset && resolveBuiltInPreset(cli, nativePreset);
    if (nativePreset && !presetPatch) {
      return result('failed', '当前 DSH 运行时无法加载此会话的预设。可在 DSH 桌面端续聊，或在同项目另开会话。', '', 'DSH_PRESET_UNAVAILABLE');
    }
    const cwd = (sessionId && resolveSessionProjectPath(sessionId)) || projectPath || undefined;
    if (cwd && !isExistingDirectory(cwd)) return result('failed', 'DeepSeek 会话对应的项目目录已不可用。');
    const overlayPath = path.join(os.tmpdir(), `agents-manager-dsh-${randomUUID()}.json`);
    const timeout = AbortSignal.timeout(timeoutMs);
    const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;

    try {
      const overlay = [
        { id: 'agent-default-model', config: { provider, model: selected } },
        { id: 'session-log-deepseek', config: { enabled: false } },
      ];
      if (provider === 'deepseek-account') {
        for (const id of ['credentials', 'authorization', 'deepseek-account']) overlay.push({ id, disabled: false });
      }
      if (presetPatch) {
        const presets = Object.fromEntries(['read-only', 'workspace-write'].map((mode) =>
          [mode, { name: mode, sandbox: mode, approval: 'never' }]));
        overlay.push({ id: 'permission', config: { defaultPreset: permission, presets } },
          { id: 'schedule', disabled: true }, { id: 'tool-schedule', disabled: true });
        if (key) overlay.push({ id: 'credentials', disabled: true }, { id: 'authorization', disabled: true }, { id: 'deepseek-account', disabled: true });
      }
      await fs.promises.writeFile(overlayPath, JSON.stringify(overlay), { flag: 'wx' });
      stop.throwIfAborted();
      const spawnOptions = {
        cwd, shell: false, windowsHide: true,
        env: { ...process.env, ...cli.env, DSH_HOME: dshHome, ...(key ? { DEEPSEEK_API_KEY: key } : {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
      };
      const emit = (event) => onEvent?.({ runId, agent: 'deepseek', ...event });
      if (presetPatch) {
        const child = spawnFn(cli.command, [...cli.prefix, '--profile', 'sdk', '--patch', presetPatch, '--patch', overlayPath], spawnOptions);
        const output = await runDshSdkTurn(child, {
          cwd: cwd || process.cwd(), provider, model: selected, sessionId, permission, prompt: String(prompt || ''), signal: stop,
          onText: (text) => emit({ type: 'stdout', text }),
        });
        catalogExpiry = 0;
        return result('succeeded', null, output);
      }

      const args = [...cli.prefix, '--profile', 'headless', '--patch', overlayPath, '--json',
        '--permission-mode', permission, '--approval-policy', 'never'];
      if (sessionId) args.push('--session-id', sessionId);
      const child = spawnFn(cli.command, [...args, '-'], spawnOptions);
      let last;
      let eventError;
      let stderr = '';
      const lines = createInterface({ input: child.stdout });
      lines.on('line', (line) => {
        let event;
        try { event = JSON.parse(line); } catch { return; }
        sessionId = event.sessionId || sessionId;
        if (event.type === 'final') last = event;
        if (event.type === 'error') eventError = event.message;
        if (event.type === 'text' && typeof event.text === 'string') {
          emit({ type: 'stdout', text: event.text });
        }
      });
      child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-4096); });
      child.stdin.on('error', () => {});
      const abort = () => child.kill();
      try {
        const code = await new Promise((resolve, reject) => {
          child.once('error', reject);
          child.once('close', resolve);
          stop.addEventListener('abort', abort, { once: true });
          if (stop.aborted) abort();
          else child.stdin.end(String(prompt || ''));
        });
        stop.throwIfAborted();
        if (code !== 0 || last?.reason?.kind !== 'completed' || typeof last.text !== 'string') {
          const finalError = last?.reason?.error;
          const stderrCode = stderr.match(/^dsh:\s+([A-Z][A-Z_0-9]+):/m)?.[1];
          return failure(eventError || finalError?.message || stderr, finalError?.code || last?.reason?.code || stderrCode);
        }
        catalogExpiry = 0;
        return result('succeeded', null, last.text);
      } finally {
        stop.removeEventListener('abort', abort);
        lines.close();
      }
    } catch (error) {
      if (signal?.aborted) return result('cancelled', '任务已取消。');
      if (timeout.aborted) return result('failed', 'DeepSeek Harness 运行超时。');
      if (presetPatch) return failure(error.message, typeof error.cause === 'string' ? error.cause : undefined);
      return result('failed', `DeepSeek Harness 启动失败${error.code ? ` (${error.code})` : ''}。`);
    } finally {
      await fs.promises.unlink(overlayPath).catch(() => {});
    }
  }

  async function runViaDesktop(request, { lockFallback = false } = {}) {
    const { runId, sessionId, projectPath, model, mode, sandbox, prompt, signal } = request;
    const permission = mode === 'review' ? 'read-only' : sandbox || (mode === 'execute' ? 'workspace-write' : 'read-only');
    const deadline = AbortSignal.timeout(timeoutMs);
    try {
      const result = await desktop.run(
        { runId, sessionId, projectPath, model, sandbox: permission, prompt },
        signal ? AbortSignal.any([signal, deadline]) : deadline
      );
      catalogExpiry = 0;
      return { ...result, sandbox: permission, delivery: 'deepseek_desktop', ...(lockFallback ? { lockFallback: true } : {}) };
    } catch (error) {
      return {
        status: signal?.aborted ? 'cancelled' : 'failed',
        sessionId,
        sandbox: permission,
        errorMessage: signal?.aborted ? '已停止等待 DSH 桌面回复。' : `DSH 桌面派发失败：${error.message}`,
      };
    }
  }

  async function tryDesktopLockFallback(request, harnessResult) {
    if (!request.sessionId || request.deepseekDesktop === false) return harnessResult;
    if (harnessResult.status !== 'failed' || !['DSH_SESSION_BUSY', 'DSH_PRESET_UNAVAILABLE'].includes(harnessResult.errorCode)) {
      return harnessResult;
    }
    const workspaces = await desktop.catalog().catch(() => null);
    if (!Array.isArray(workspaces)) return harnessResult;
    const ownedByDesktop = workspaces.some(
      (ws) => Array.isArray(ws?.sessionIds) && ws.sessionIds.includes(request.sessionId)
    );
    if (!ownedByDesktop) return harnessResult;
    request.onEvent?.({
      runId: request.runId,
      agent: 'deepseek',
      type: 'deepseek_desktop_fallback',
      text: '检测到该 DeepSeek 会话正由 DSH 桌面端打开（会话锁占用），已自动通过 DSH 桌面桥接无缝续聊...',
    });
    return runViaDesktop(request, { lockFallback: true });
  }

  async function runTurn(request = {}) {
    if (request.deepseekDesktop === true) {
      return runViaDesktop(request);
    }
    if (key) {
      const res = await runHarness(request, 'deepseek-official');
      return tryDesktopLockFallback(request, res);
    }
    const account = await runHarness(request, 'deepseek-account');
    if (!request.sessionId && account.errorCode === DSH_ACCOUNT_NOT_SIGNED_IN) {
      return runHarness(request, 'deepseek-official');
    }
    return tryDesktopLockFallback(request, account);
  }

  function getSessionHistory({ sessionId, limit = 60 } = {}) {
    return readDeepSeekSessionHistory({ dshHome, sessionId, limit });
  }

  return { id: 'deepseek', displayName: 'DeepSeek Harness', listModels, listSessions, getSessionHistory, discoverProjects,
    resolveSessionProjectPath, listDesktopSessions, getDesktopStatus, getBalance, runTurn };
}

module.exports = { createDeepSeekAdapter };
