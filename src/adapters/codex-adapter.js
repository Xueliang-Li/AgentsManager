'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const {
  getDefaultCodexHome,
  getDefaultCodexSessionsDir,
  scanCodexSessions,
  loadCodexCatalog,
  listCodexModels,
} = require('../quota/codex-log-parser');
const { buildCodexQuotaSnapshot } = require('../quota/quota-advisor');
const { runCodexSessionQueue } = require('./codex-session-queue');
const { readCodexSessionHistory } = require('./session-history');

const VALID_SANDBOXES = new Set(['read-only', 'workspace-write', 'danger-full-access']);
const FAST_MODE_DISABLED_FEATURES = ['plugins', 'apps', 'browser_use', 'computer_use'];
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const CODEX_SESSION_UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function isCodexSessionLockError(text) {
  return /already has an active writer|thread-store conflict/i.test(String(text || ''));
}

function listConfiguredCodexMcpServers(codexHome = getDefaultCodexHome()) {
  if (!codexHome) return [];
  const cfgPath = path.join(codexHome, 'config.toml');
  if (!fs.existsSync(cfgPath)) return [];
  const names = new Set();
  try {
    const content = fs.readFileSync(cfgPath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      // Match top-level [mcp_servers.<name>] tables only (exclude nested subtables like .env)
      const match = line.match(/^\[mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\]$/);
      if (match) {
        const name = (match[1] || match[2] || match[3] || '').trim();
        if (name && /^[A-Za-z0-9_-]+$/.test(name)) {
          names.add(name);
        }
      }
    }
  } catch {
    // Ignore read errors gracefully.
  }
  return Array.from(names);
}

function resolveEffectiveSandbox({ mode = 'ask', sandbox } = {}) {
  if (mode === 'review') {
    return 'read-only';
  }
  if (sandbox && VALID_SANDBOXES.has(sandbox)) {
    return sandbox;
  }
  if (mode === 'execute') {
    return 'workspace-write';
  }
  return 'read-only';
}

function buildCodexArgs({
  prompt,
  projectPath,
  sessionId,
  mode = 'ask',
  sandbox,
  model,
  reasoningEffort,
  fastMode = false,
  disableMcpServers = [],
  stdinPrompt = false,
} = {}) {
  const effectiveSandbox = resolveEffectiveSandbox({ mode, sandbox });
  const args = ['exec', '-s', effectiveSandbox];

  if (fastMode) {
    for (const feat of FAST_MODE_DISABLED_FEATURES) {
      args.push('--disable', feat);
    }
    for (const srv of disableMcpServers || []) {
      const clean = String(srv || '').trim();
      if (clean && /^[A-Za-z0-9_-]+$/.test(clean)) {
        args.push('-c', `mcp_servers.${clean}.enabled=false`);
      }
    }
  }

  if (reasoningEffort && String(reasoningEffort).trim()) {
    const effort = String(reasoningEffort).trim().replace(/"/g, '');
    args.push('-c', `model_reasoning_effort="${effort}"`);
  }

  if (projectPath && String(projectPath).trim()) {
    args.push('-C', String(projectPath).trim());
  }

  if (sessionId && String(sessionId).trim()) {
    args.push('resume', '--json', '--skip-git-repo-check');
    if (model && String(model).trim()) {
      args.push('-m', String(model).trim());
    }
    args.push(String(sessionId).trim());
  } else {
    args.push('--json', '--skip-git-repo-check');
    if (model && String(model).trim()) {
      args.push('-m', String(model).trim());
    }
  }

  if (stdinPrompt) {
    args.push('-');
  } else if (prompt != null) {
    args.push(String(prompt));
  }

  return args;
}

function extractMessageFromEvent(evt) {
  if (!evt || typeof evt !== 'object') return null;

  if (evt.type === 'item.completed' && evt.item) {
    const item = evt.item;
    if (item.type === 'agent_message' || (item.type === 'message' && item.role === 'assistant')) {
      if (typeof item.text === 'string' && item.text.trim()) {
        return item.text;
      }
      if (Array.isArray(item.content)) {
        const parts = item.content
          .filter((c) => c && typeof c.text === 'string')
          .map((c) => c.text);
        if (parts.length > 0) return parts.join('');
      }
    }
  }

  if (evt.type === 'event_msg' && evt.payload && evt.payload.type === 'agent_message') {
    if (typeof evt.payload.message === 'string' && evt.payload.message.trim()) {
      return evt.payload.message;
    }
  }

  if (evt.type === 'response_item' && evt.payload && evt.payload.type === 'message' && evt.payload.role === 'assistant') {
    if (Array.isArray(evt.payload.content)) {
      const parts = evt.payload.content
        .filter((c) => c && typeof c.text === 'string')
        .map((c) => c.text);
      if (parts.length > 0) return parts.join('');
    }
  }

  return null;
}

function extractSessionIdFromEvent(evt) {
  if (!evt || typeof evt !== 'object') return null;
  if (typeof evt.thread_id === 'string' && evt.thread_id) return evt.thread_id;
  if (typeof evt.session_id === 'string' && evt.session_id) return evt.session_id;
  if (evt.payload && typeof evt.payload === 'object') {
    if (typeof evt.payload.id === 'string' && evt.type === 'session_meta') return evt.payload.id;
    if (typeof evt.payload.session_id === 'string' && evt.payload.session_id) return evt.payload.session_id;
    if (typeof evt.payload.thread_id === 'string' && evt.payload.thread_id) return evt.payload.thread_id;
  }
  return null;
}

function extractErrorFromEvent(evt) {
  if (!evt || typeof evt !== 'object') return null;
  if (evt.type === 'turn.failed' || evt.type === 'error') {
    if (typeof evt.message === 'string') return evt.message;
    if (evt.error && typeof evt.error.message === 'string') return evt.error.message;
    if (typeof evt.error === 'string') return evt.error;
  }
  return null;
}

function parseCodexJsonlEvents(linesOrText) {
  const lines = Array.isArray(linesOrText)
    ? linesOrText
    : String(linesOrText || '').split(/\r?\n/);

  let sessionId = null;
  const messages = [];
  const deltas = [];
  const rawEvents = [];
  let errorMessage = null;
  let retryMessage = null;

  for (const rawLine of lines) {
    const trimmed = String(rawLine || '').trim();
    if (!trimmed) continue;
    let evt;
    try {
      evt = JSON.parse(trimmed);
    } catch {
      continue;
    }
    rawEvents.push(evt);

    const sid = extractSessionIdFromEvent(evt);
    if (sid) sessionId = sid;

    const msg = extractMessageFromEvent(evt);
    if (msg) messages.push(msg);

    if (evt.type === 'response.output_text.delta' && typeof evt.delta === 'string') {
      deltas.push(evt.delta);
    }

    const err = extractErrorFromEvent(evt);
    if (evt.type === 'turn.completed') retryMessage = null;
    if (err) {
      if (evt.type === 'error' && /^Reconnecting\.\.\.\s*\d+\/\d+\b/i.test(err)) retryMessage = err;
      else errorMessage = err;
    }
  }

  const outputText = messages.length > 0 ? messages.join('\n\n') : deltas.join('');
  return {
    sessionId,
    outputText,
    rawEvents,
    errorMessage: errorMessage || retryMessage,
  };
}

function tryResolveNpmCodexScript(cmdPath) {
  if (!cmdPath || !fs.existsSync(cmdPath)) return null;
  const dir = path.dirname(cmdPath);
  const directCandidate = path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  if (fs.existsSync(directCandidate)) return directCandidate;

  try {
    const content = fs.readFileSync(cmdPath, 'utf8');
    const match = content.match(/%dp0%\\([^\s"]+\.js)/i);
    if (match) {
      const target = path.join(dir, match[1]);
      if (fs.existsSync(target)) return target;
    }
  } catch {
    // Ignore parse error.
  }
  return null;
}

let cachedDesktopExe;

function findWindowsCodexDesktopExe() {
  if (cachedDesktopExe !== undefined) return cachedDesktopExe;
  if (process.platform !== 'win32') {
    cachedDesktopExe = null;
    return null;
  }
  try {
    const psCmd =
      "$running = Get-Process -Name 'codex' -ErrorAction SilentlyContinue | Where-Object { $_.Path -match '[\\\\/]WindowsApps[\\\\/]OpenAI\\.Codex(?:Beta)?_[^\\\\/]+[\\\\/]app[\\\\/]resources[\\\\/]codex\\.exe$' } | Select-Object -First 1; " +
      "if ($running) { $running.Path; return }; " +
      "$p = Get-AppxPackage -Name 'OpenAI.Codex' -ErrorAction SilentlyContinue | Sort-Object Version -Descending | Select-Object -First 1; " +
      "if (-not $p) { $p = Get-AppxPackage -Name 'OpenAI.CodexBeta' -ErrorAction SilentlyContinue | Sort-Object Version -Descending | Select-Object -First 1 }; " +
      "if ($p -and $p.InstallLocation) { Join-Path $p.InstallLocation 'app\\resources\\codex.exe' }";
    const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', psCmd], {
      encoding: 'utf8',
      timeout: 12000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (out && fs.existsSync(out)) {
      cachedDesktopExe = out;
      return cachedDesktopExe;
    }
  } catch {
    // Ignore PowerShell/Appx lookup failures and fall back to npm/PATH.
  }
  cachedDesktopExe = null;
  return null;
}

function resolveCodexInvocation(codexBin, options = {}) {
  const platform = options.platform || process.platform;
  const desktopExeResolver =
    typeof options.desktopExeResolver === 'function'
      ? options.desktopExeResolver
      : findWindowsCodexDesktopExe;

  if (codexBin) {
    if (/\.(c|m)?js$/i.test(codexBin)) {
      return { command: process.execPath, prefixArgs: [codexBin] };
    }
    if (/\.(cmd|bat)$/i.test(codexBin)) {
      const script = tryResolveNpmCodexScript(codexBin);
      if (script) {
        return { command: process.execPath, prefixArgs: [script] };
      }
    }
    return { command: codexBin, prefixArgs: [] };
  }

  if (platform === 'win32') {
    // The app supplies its own CLI path. Standalone launchers discover the installed package.
    const runtimeCliPath = options.runtimeCliPath === undefined
      ? process.env.CODEX_APP_RUNTIME_CLI_PATH
      : options.runtimeCliPath;
    if (runtimeCliPath && fs.existsSync(runtimeCliPath)) {
      return { command: runtimeCliPath, prefixArgs: [] };
    }
    const desktopExe = desktopExeResolver();
    if (desktopExe && fs.existsSync(desktopExe)) {
      return { command: desktopExe, prefixArgs: [] };
    }

    const candidates = [];
    if (process.env.APPDATA) {
      candidates.push(path.join(process.env.APPDATA, 'npm', 'codex.cmd'));
    }
    const pathEntries = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
    for (const entry of pathEntries) {
      candidates.push(path.join(entry, 'codex.cmd'));
      candidates.push(path.join(entry, 'codex.exe'));
    }

    for (const candidate of candidates) {
      if (!fs.existsSync(candidate)) continue;
      if (/\.cmd$/i.test(candidate)) {
        const script = tryResolveNpmCodexScript(candidate);
        if (script) {
          return { command: process.execPath, prefixArgs: [script] };
        }
      } else {
        return { command: candidate, prefixArgs: [] };
      }
    }
  }

  return { command: 'codex', prefixArgs: [] };
}

function createCodexAdapter({
  sessionsDir = getDefaultCodexSessionsDir(),
  codexHome = null,
  codexBin = process.env.CODEX_BIN || null,
  spawnFn = spawn,
  execQueue,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const resolvedCodexHome = codexHome || (sessionsDir ? path.dirname(sessionsDir) : getDefaultCodexHome());

  function listSessions({
    projectPath,
    includeArchived = false,
    includeUnassigned = false,
    includeExec = false,
    limit = 50,
  } = {}) {
    const catalog = loadCodexCatalog(resolvedCodexHome, {
      projectPath,
      includeArchived,
      includeUnassigned,
      includeExec,
      limit,
    });
    if (catalog) {
      return catalog.sessions;
    }
    const scan = scanCodexSessions(sessionsDir, { codexHome: resolvedCodexHome, projectPath, limit });
    return scan.sessions;
  }

  function listModels() {
    return listCodexModels(resolvedCodexHome);
  }

  function getQuotaSnapshot({ settings = {}, localRuns = [], now = Date.now() } = {}) {
    const scanResult = scanCodexSessions(sessionsDir, { codexHome: resolvedCodexHome, now });
    return buildCodexQuotaSnapshot({ scanResult, settings, localRuns, now });
  }

  function discoverProjects() {
    const catalog = loadCodexCatalog(resolvedCodexHome);
    if (catalog && catalog.projects.length > 0) {
      return catalog.projects;
    }
    const scan = scanCodexSessions(sessionsDir, { codexHome: resolvedCodexHome });
    return scan.discoveredProjects;
  }

  function runTurn({
    runId,
    projectPath,
    sessionId,
    prompt,
    mode = 'ask',
    sandbox,
    model,
    reasoningEffort,
    fastMode = false,
    useSessionQueue = false,
    onEvent,
    signal,
    timeoutMs: turnTimeoutMs = timeoutMs,
  } = {}) {
    if (useSessionQueue) {
      const validSession = CODEX_SESSION_UUID_RE.test(String(sessionId || ''));
      if (!validSession || mode !== 'ask' || model || reasoningEffort || fastMode || (sandbox && sandbox !== 'session-inherited')) {
        return Promise.resolve({
          sessionId, status: 'failed', outputText: '', rawEvents: [],
          errorMessage: 'Codex 会话队列仅支持向既有会话提问，并沿用会话的模型与权限。',
        });
      }
      return runCodexSessionQueue({
        ...resolveCodexInvocation(codexBin), codexHome: resolvedCodexHome, sessionId, prompt, runId,
        onEvent, signal, timeoutMs: turnTimeoutMs, execQueue,
      }).then((queueResult) => ({ ...queueResult, delivery: 'codex_session_queue' }));
    }
    const effectiveSandbox = resolveEffectiveSandbox({ mode, sandbox });
    const disableMcpServers = fastMode ? listConfiguredCodexMcpServers(resolvedCodexHome) : [];
    const cliArgs = buildCodexArgs({
      prompt,
      projectPath,
      sessionId,
      mode,
      sandbox: effectiveSandbox,
      model,
      reasoningEffort,
      fastMode: Boolean(fastMode),
      disableMcpServers,
      stdinPrompt: true,
    });
    const { command, prefixArgs } = resolveCodexInvocation(codexBin);
    const fullArgs = [...prefixArgs, ...cliArgs];

    return new Promise((resolve) => {
      let cwd;
      if (projectPath && fs.existsSync(projectPath)) {
        cwd = projectPath;
      }

      let child;
      try {
        child = spawnFn(command, fullArgs, {
          cwd,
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
          sandbox: effectiveSandbox,
          errorMessage: `Failed to spawn Codex CLI: ${err.message}`,
        });
        return;
      }

      let stdoutBuffer = '';
      const stdoutLines = [];
      let stderrText = '';
      let settled = false;
      let aborted = false;
      let timedOut = false;

      const emit = (payload) => {
        if (typeof onEvent === 'function') {
          try {
            onEvent({ runId, agent: 'codex', ...payload });
          } catch {
            // Do not crash run on listener error.
          }
        }
      };

      const onAbort = () => {
        aborted = true;
        try {
          child.kill('SIGTERM');
        } catch {
          // Ignore kill error.
        }
      };

      if (signal) {
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      const timer =
        turnTimeoutMs > 0
          ? setTimeout(() => {
              timedOut = true;
              try {
                child.kill('SIGTERM');
              } catch {
                // Ignore kill error.
              }
            }, turnTimeoutMs)
          : null;

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
      };

      const handleLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        stdoutLines.push(trimmed);
        try {
          const evt = JSON.parse(trimmed);
          emit({ type: 'codex_event', event: evt });
        } catch {
          emit({ type: 'stdout', text: trimmed });
        }
      };

      if (child.stdout) {
        child.stdout.on('data', (chunk) => {
          stdoutBuffer += chunk.toString('utf8');
          const parts = stdoutBuffer.split(/\r?\n/);
          stdoutBuffer = parts.pop() || '';
          for (const line of parts) handleLine(line);
        });
      }

      if (child.stderr) {
        child.stderr.on('data', (chunk) => {
          const text = chunk.toString('utf8');
          stderrText += text;
          emit({ type: 'stderr', text });
        });
      }

      if (child.stdin) {
        child.stdin.on('error', () => {
          // Ignore EPIPE when child exits early.
        });
        child.stdin.end(String(prompt || ''));
      }

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({
          sessionId: sessionId || null,
          outputText: '',
          rawEvents: [],
          status: 'failed',
          sandbox: effectiveSandbox,
          errorMessage: err.message,
        });
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        cleanup();

        if (stdoutBuffer.trim()) {
          handleLine(stdoutBuffer);
        }

        const parsed = parseCodexJsonlEvents(stdoutLines);
        const resolvedSessionId = parsed.sessionId || sessionId || null;

        if (aborted) {
          resolve({
            sessionId: resolvedSessionId,
            outputText: parsed.outputText,
            rawEvents: parsed.rawEvents,
            status: 'cancelled',
            exitCode: code,
            sandbox: effectiveSandbox,
            errorMessage: 'Run cancelled by user',
          });
          return;
        }

        if (timedOut) {
          resolve({
            sessionId: resolvedSessionId,
            outputText: parsed.outputText,
            rawEvents: parsed.rawEvents,
            status: 'failed',
            exitCode: code,
            sandbox: effectiveSandbox,
            errorMessage: `Codex run timed out after ${turnTimeoutMs}ms`,
          });
          return;
        }

        const ok = code === 0 && !parsed.errorMessage;
        const rawError = ok ? null : parsed.errorMessage || stderrText.trim() || `Codex exited with code ${code}`;

        if (!ok && isCodexSessionLockError(rawError)) {
          if (mode === 'review') {
            resolve({
              sessionId: resolvedSessionId,
              outputText: parsed.outputText,
              rawEvents: parsed.rawEvents,
              status: 'failed',
              exitCode: code,
              sandbox: effectiveSandbox,
              errorCode: 'CODEX_SESSION_LOCKED',
              errorMessage:
                '该 Codex 会话正由 Codex 桌面端打开（会话锁占用）。只读审阅模式为保障安全不会向已打开的可写桌面会话自动入队；请在 Codex 桌面端切换到其他会话后重试，或新建会话发起只读审阅。',
            });
            return;
          }

          if (resolvedSessionId && CODEX_SESSION_UUID_RE.test(String(resolvedSessionId))) {
            emit({
              type: 'codex_queue_fallback',
              text: '检测到该 Codex 会话正由桌面端打开（会话锁占用），已自动改用官方会话队列（codex queue）无缝投递并沿用桌面会话的模型与权限...',
            });
            runCodexSessionQueue({
              command,
              prefixArgs,
              codexHome: resolvedCodexHome,
              sessionId: resolvedSessionId,
              prompt,
              runId,
              onEvent,
              signal,
              timeoutMs: turnTimeoutMs,
              execQueue,
            }).then(
              (queueResult) =>
                resolve({
                  ...queueResult,
                  delivery: 'codex_session_queue',
                  lockFallback: true,
                }),
              (err) =>
                resolve({
                  sessionId: resolvedSessionId,
                  outputText: '',
                  rawEvents: parsed.rawEvents,
                  status: 'failed',
                  exitCode: code,
                  sandbox: effectiveSandbox,
                  errorCode: 'CODEX_SESSION_LOCKED',
                  errorMessage: `检测到会话锁后自动队列接管失败：${err.message}`,
                })
            );
            return;
          }

          resolve({
            sessionId: resolvedSessionId,
            outputText: parsed.outputText,
            rawEvents: parsed.rawEvents,
            status: 'failed',
            exitCode: code,
            sandbox: effectiveSandbox,
            errorCode: 'CODEX_SESSION_LOCKED',
            errorMessage: '该 Codex 会话正由桌面端或另一个任务占用（会话锁冲突）。请稍后重试或在该项目新建会话。',
          });
          return;
        }

        resolve({
          sessionId: resolvedSessionId,
          outputText: parsed.outputText,
          rawEvents: parsed.rawEvents,
          status: ok ? 'succeeded' : 'failed',
          exitCode: code,
          sandbox: effectiveSandbox,
          errorMessage: rawError,
        });
      });
    });
  }

  function getSessionHistory({ sessionId, limit = 60 } = {}) {
    return readCodexSessionHistory({
      codexHome: resolvedCodexHome,
      sessionsDir,
      sessionId,
      limit,
    });
  }

  return {
    id: 'codex',
    displayName: 'Codex CLI',
    listSessions,
    getSessionHistory,
    listModels,
    discoverProjects,
    getQuotaSnapshot,
    runTurn,
  };
}

module.exports = {
  resolveEffectiveSandbox,
  listConfiguredCodexMcpServers,
  buildCodexArgs,
  parseCodexJsonlEvents,
  resolveCodexInvocation,
  createCodexAdapter,
};
