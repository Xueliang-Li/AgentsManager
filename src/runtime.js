'use strict';

const path = require('node:path');
const { EventEmitter } = require('node:events');
const { openDatabase } = require('./store/db');
const { createRepository, normalizeProjectPath } = require('./store/repository');
const { createPlanScheduleRepo } = require('./store/plan-schedule-repo');
const { buildQuotaReport } = require('./quota/quota-advisor');
const { createAgyCalibrator } = require('./quota/agy-calibrator');
const { createAdapterRegistry } = require('./adapters/registry');
const { createCodexAdapter, resolveEffectiveSandbox } = require('./adapters/codex-adapter');
const { createAgyAdapter } = require('./adapters/agy-adapter');
const { createDeepSeekAdapter } = require('./adapters/deepseek-adapter');
const { createWorkflowService } = require('./workflows/workflow-service');
const { createSchedulerEngine } = require('./scheduler/scheduler-engine');
const { createPlanService } = require('./plans/plan-service');
const { createMcpHandler } = require('./mcp/tools');

function createHubRuntime({
  dbPath = process.env.AGENTS_MANAGER_DB || path.join(__dirname, '..', 'data', 'agents-manager.db'),
  codexSessionsDir = process.env.CODEX_SESSIONS_DIR || undefined,
  codexBin = process.env.CODEX_BIN || undefined,
  agyDataDir = process.env.AGY_DATA_DIR || undefined,
  agyCalibrationLogPath = undefined,
  agyBin = process.env.AGY_CLI_PATH || undefined,
  agyLsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || undefined,
  agyCsrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || undefined,
  agyServiceUrl = process.env.AGY_CONVERSATION_SERVICE_URL || undefined,
  deepseekOptions,
  mcpParentRunId,
  autoStartScheduler = false,
  schedulerPollIntervalMs,
  maxDepth = 3,
} = {}) {
  const db = openDatabase(dbPath);
  const repo = createRepository(db);
  const planScheduleRepo = createPlanScheduleRepo(db);

  const resolvedCalibrationLogPath =
    agyCalibrationLogPath !== undefined
      ? agyCalibrationLogPath
      : dbPath && dbPath !== ':memory:'
      ? path.join(path.dirname(dbPath), 'agy-quota-calibration.jsonl')
      : null;

  const agyCalibrator = createAgyCalibrator({ logPath: resolvedCalibrationLogPath });

  const codexAdapter = createCodexAdapter({
    sessionsDir: codexSessionsDir,
    codexBin,
  });
  const agyAdapter = createAgyAdapter({
    repo,
    agyDataDir,
    agyBin,
    lsAddress: agyLsAddress,
    csrfToken: agyCsrfToken,
    serviceUrl: agyServiceUrl,
  });

  const deepseekAdapter = createDeepSeekAdapter({ repo, ...deepseekOptions });
  const registry = createAdapterRegistry([codexAdapter, agyAdapter, deepseekAdapter]);

  const runEvents = new EventEmitter();
  runEvents.setMaxListeners(100);
  const runEventHistory = new Map();
  const activeControllers = new Map();

  function emitRunEvent(runId, evt) {
    const payload = {
      timestamp: new Date().toISOString(),
      ...evt,
      runId,
    };
    let history = runEventHistory.get(runId);
    if (!history) {
      history = [];
      runEventHistory.set(runId, history);
      if (runEventHistory.size > 200) {
        const oldestKey = runEventHistory.keys().next().value;
        runEventHistory.delete(oldestKey);
      }
    }
    history.push(payload);
    if (history.length > 500) history.shift();
    runEvents.emit(`run:${runId}`, payload);
  }

  function registerRunController(run, controller) {
    activeControllers.set(run.id, controller);
    emitRunEvent(run.id, { type: 'run_started', status: run.status, agent: run.agent, sandbox: run.sandbox });
  }

  function finishRunController(runId) {
    activeControllers.delete(runId);
    const latest = repo.getRun(runId);
    emitRunEvent(runId, {
      type: 'run_finished',
      status: latest ? latest.status : 'unknown',
      sessionId: latest ? latest.sessionId : null,
      outputText: latest ? latest.outputText : '',
      errorMessage: latest ? latest.errorMessage : null,
    });
  }

  function cancelRun(runId) {
    const controller = activeControllers.get(runId);
    if (controller) {
      controller.abort();
      return { runId, cancelled: true };
    }
    const existing = repo.getRun(runId);
    if (!existing) throw new Error(`Run not found: ${runId}`);
    if (existing.status === 'inbox_pending' || existing.status === 'queued') {
      const updated = repo.updateRun(runId, {
        status: 'cancelled',
        finishedAt: new Date().toISOString(),
        errorMessage: 'Cancelled by user',
      });
      workflowService.syncWorkflowFromRun(runId);
      emitRunEvent(runId, { type: 'run_finished', status: 'cancelled' });
      return { runId, cancelled: true, run: updated };
    }
    return { runId, cancelled: false, status: existing.status };
  }

  async function getQuotaReport() {
    const codexSettings = repo.getQuotaSettings('codex');
    const agySettings = repo.getQuotaSettings('agy');
    const codexRuns = repo.listRuns({ agent: 'codex', limit: 500 });
    const agyRuns = repo.listRuns({ agent: 'agy', limit: 500 });

    const codexSnapshot = codexAdapter.getQuotaSnapshot({
      settings: codexSettings,
      localRuns: codexRuns,
    });
    const agyMetrics = agyAdapter.getActivityMetrics();
    const calibrationEstimate = agyCalibrator.estimate({
      totalSteps: agyMetrics.totalSteps,
      totalRuns: agyMetrics.totalRuns,
    });
    const [agySnapshot, deepseek] = await Promise.all([
      agyAdapter.getQuotaSnapshot({ settings: agySettings, localRuns: agyRuns, calibrationEstimate }),
      deepseekAdapter.getBalance(),
    ]);

    return { ...buildQuotaReport({
      codexSnapshot,
      agySnapshot,
      settings: {
        codex: codexSettings,
        agy: agySettings,
        warnThresholdPct: codexSettings.warnThresholdPct,
      },
    }), deepseek };
  }

  async function calibrateAgyQuota({
    fiveHourRemainingPct,
    weeklyRemainingPct,
    fiveHourResetAt,
    weeklyResetAt,
    note,
  } = {}) {
    const metrics = agyAdapter.getActivityMetrics();
    const entry = agyCalibrator.recordCalibration({
      fiveHourRemainingPct,
      weeklyRemainingPct,
      fiveHourResetAt,
      weeklyResetAt,
      totalSteps: metrics.totalSteps,
      totalRuns: metrics.totalRuns,
      note,
    });
    const estimate = agyCalibrator.estimate({
      totalSteps: metrics.totalSteps,
      totalRuns: metrics.totalRuns,
    });
    const report = await getQuotaReport();
    return {
      entry,
      estimate,
      metrics,
      logPath: agyCalibrator.logPath,
      report,
    };
  }

  function getAgyCalibrations({ limit = 20 } = {}) {
    const metrics = agyAdapter.getActivityMetrics();
    return {
      logPath: agyCalibrator.logPath,
      metrics,
      entries: agyCalibrator.listCalibrations({ limit }),
      estimate: agyCalibrator.estimate({
        totalSteps: metrics.totalSteps,
        totalRuns: metrics.totalRuns,
      }),
    };
  }

  async function syncDiscoveredProjects({ agent } = {}) {
    const metaByPath = new Map();
    const activeDiscoveredPaths = [];

    const absorb = (adapterId, discoveredList) => {
      let orderIdx = 0;
      for (const proj of discoveredList || []) {
        if (!proj || !proj.path) continue;
        activeDiscoveredPaths.push(proj.path);
        const saved = repo.upsertProject({
          name: proj.name,
          path: proj.path,
          source: 'discovered',
          lastUsedAt: proj.lastUsedAt,
        });
        const key = saved.path.toLowerCase();
        const existingMeta = metaByPath.get(key) || {
          agents: new Set(),
          agentNames: {},
          agentOrder: {},
          agentAliasPaths: {},
          agyProjectId: null,
          codexProjectId: null,
          aliasPaths: new Set([saved.path]),
        };
        existingMeta.agents.add(adapterId);
        if (proj.name && String(proj.name).trim()) {
          existingMeta.agentNames[adapterId] = String(proj.name).trim();
        }
        if (existingMeta.agentOrder[adapterId] === undefined) {
          existingMeta.agentOrder[adapterId] = orderIdx;
        }
        orderIdx += 1;
        if (!existingMeta.agentAliasPaths[adapterId]) {
          existingMeta.agentAliasPaths[adapterId] = new Set([saved.path]);
        }
        if (proj.agyProjectId) existingMeta.agyProjectId = proj.agyProjectId;
        if (proj.codexProjectId) existingMeta.codexProjectId = proj.codexProjectId;
        if (proj.deepseekDesktop) existingMeta.deepseekDesktop = true;
        if (Array.isArray(proj.aliasPaths)) {
          for (const alias of proj.aliasPaths) {
            existingMeta.aliasPaths.add(alias);
            existingMeta.agentAliasPaths[adapterId].add(alias);
          }
        }
        metaByPath.set(key, existingMeta);
      }
    };

    for (const adapter of registry.list()) {
      if (typeof adapter.discoverProjects === 'function') {
        try {
          absorb(adapter.id, await adapter.discoverProjects());
        } catch {
          // Do not break listing if one adapter discovery fails.
        }
      }
    }

    if (activeDiscoveredPaths.length > 0 && typeof repo.pruneStaleDiscoveredProjects === 'function') {
      repo.pruneStaleDiscoveredProjects(activeDiscoveredPaths);
    }

    const enriched = repo.listProjects().map((proj) => {
      const m = metaByPath.get(proj.path.toLowerCase());
      const agentNames = m ? { ...m.agentNames } : {};
      const displayName = (agent && agentNames[agent]) || proj.name;
      return {
        ...proj,
        name: displayName,
        agentNames,
        agents: m ? Array.from(m.agents) : [],
        agyProjectId: m ? m.agyProjectId : null,
        codexProjectId: m ? m.codexProjectId : null,
        deepseekDesktop: Boolean(m?.deepseekDesktop),
        aliasPaths:
          agent && m && m.agentAliasPaths[agent]
            ? Array.from(m.agentAliasPaths[agent])
            : m
            ? Array.from(m.aliasPaths)
            : [proj.path],
        _agentOrder: agent && m && m.agentOrder[agent] !== undefined ? m.agentOrder[agent] : Number.MAX_SAFE_INTEGER,
      };
    });

    if (agent) {
      return enriched
        .filter((p) => {
          if (p.agents.length > 0) {
            return p.agents.includes(agent);
          }
          return p.source === 'manual';
        })
        .sort((a, b) => a._agentOrder - b._agentOrder)
        .map(({ _agentOrder, ...rest }) => rest);
    }
    return enriched.map(({ _agentOrder, ...rest }) => rest);
  }

  async function listModels(agent) {
    const adapter = registry.require(agent);
    if (typeof adapter.listModels === 'function') {
      const info = await adapter.listModels();
      return { agent, ...info };
    }
    return { agent, defaultModel: null, models: [] };
  }

  async function getSessionHistory({ agent, sessionId, limit = 60 } = {}) {
    const adapter = registry.require(agent);
    if (typeof adapter.getSessionHistory === 'function') {
      const data = await adapter.getSessionHistory({ sessionId, limit });
      return { agent, sessionId, ...data };
    }
    return { agent, sessionId, messages: [], truncated: false, totalParsed: 0, source: 'none' };
  }

  async function executeDispatchRun(
    run,
    adapter,
    { artifactTitle, model, reasoningEffort, projectId, fastMode = false, requireReply = false, deepseekDesktop = false, controller }
  ) {
    registerRunController(run, controller);
    try {
      const result = await adapter.runTurn({
        runId: run.id,
        projectPath: run.projectPath,
        projectId: projectId || undefined,
        sessionId: run.sessionId || undefined,
        mode: run.mode,
        sandbox: run.sandbox,
        model: model || undefined,
        reasoningEffort: reasoningEffort || undefined,
        fastMode: Boolean(fastMode),
        requireReply,
        deepseekDesktop,
        useSessionQueue: run.meta?.delivery === 'codex_session_queue',
        prompt: run.prompt,
        signal: controller.signal,
        onEvent: (evt) => emitRunEvent(run.id, evt),
      });

      const isTerminal = result.status !== 'inbox_pending' && result.status !== 'running';
      const metaPatch = {};
      if (result.errorCode) metaPatch.errorCode = result.errorCode;
      if (result.delivery) metaPatch.delivery = result.delivery;
      if (result.lockFallback) metaPatch.lockFallback = true;
      const updatedRun = repo.updateRun(run.id, {
        status: result.status,
        sessionId: result.sessionId || run.sessionId,
        outputText: result.outputText || '',
        sandbox: result.sandbox || run.sandbox,
        finishedAt: isTerminal ? new Date().toISOString() : null,
        errorMessage: result.errorMessage || null,
        ...(Object.keys(metaPatch).length > 0 ? { meta: { ...repo.getRun(run.id)?.meta, ...metaPatch } } : {}),
      });

      let artifact = null;
      if (updatedRun.status === 'succeeded' && updatedRun.outputText.trim()) {
        const kind =
          updatedRun.mode === 'review'
            ? 'review'
            : updatedRun.mode === 'execute'
            ? 'execution_result'
            : 'note';
        artifact = repo.saveArtifact({
          projectPath: updatedRun.projectPath,
          workflowId: updatedRun.workflowId,
          runId: updatedRun.id,
          authorAgent: updatedRun.agent,
          kind,
          title: artifactTitle || `${updatedRun.agent.toUpperCase()} ${updatedRun.mode} output (${updatedRun.id})`,
          content: updatedRun.outputText,
          tags: [updatedRun.agent, updatedRun.mode, updatedRun.sandbox],
        });
      }

      return { run: updatedRun, artifact };
    } catch (err) {
      const updatedRun = repo.updateRun(run.id, {
        status: 'failed',
        finishedAt: new Date().toISOString(),
        errorMessage: err.message,
      });
      return { run: updatedRun, artifact: null };
    } finally {
      finishRunController(run.id);
    }
  }

  function prepareDispatch({
    agent,
    projectPath = '',
    projectId = null,
    sessionId = null,
    mode = 'ask',
    sandbox,
    model = null,
    reasoningEffort = null,
    fastMode = false,
    useSessionQueue = false,
    requireReply = false,
    deepseekDesktop = false,
    prompt,
    depth = 0,
    parentRunId = null,
    workflowId = null,
    extraMeta = null,
  }) {
    if (!agent) throw new Error('agent is required');
    if (!prompt || !String(prompt).trim()) throw new Error('prompt is required');
    if (useSessionQueue && (agent !== 'codex' || !sessionId || mode !== 'ask' || sandbox || model || reasoningEffort || fastMode)) {
      throw new Error('useSessionQueue requires a Codex ask with an existing sessionId and its inherited model and permissions.');
    }

    let effectiveDepth = Number(depth || 0);
    if (parentRunId) {
      const parentRun = repo.getRun(parentRunId);
      if (parentRun) {
        effectiveDepth = Math.max(effectiveDepth, Number(parentRun.depth || 0) + 1);
      }
    }
    if (effectiveDepth >= maxDepth) {
      throw new Error(
        `Recursion depth guard triggered: effective depth ${effectiveDepth} >= maxDepth (${maxDepth}).`
      );
    }

    const adapter = registry.require(agent);
    const useDeepseekDesktop = agent === 'deepseek' && deepseekDesktop === true;
    if (sessionId && adapter.resolveSessionProjectPath && !useDeepseekDesktop) {
      const sessionPath = adapter.resolveSessionProjectPath(sessionId);
      if (sessionPath) {
        if (projectPath && normalizeProjectPath(projectPath).toLowerCase() !== sessionPath.toLowerCase()) {
          throw new Error('所选会话属于其他项目，请刷新会话列表后重新选择。');
        }
        projectPath = sessionPath;
      }
    }
    const effectiveSandbox =
      useSessionQueue
        ? 'session-inherited'
        : agent === 'codex'
        ? resolveEffectiveSandbox({ mode, sandbox })
        : mode === 'review'
        ? 'read-only'
        : sandbox || (mode === 'execute' ? 'workspace-write' : 'read-only');

    if (projectPath && String(projectPath).trim()) {
      repo.upsertProject({ path: projectPath, source: 'manual', preserveSource: true });
    }

    const run = repo.createRun({
      agent,
      projectPath,
      sessionId,
      mode,
      sandbox: effectiveSandbox,
      prompt: String(prompt),
      status: 'running',
      depth: effectiveDepth,
      parentRunId,
      workflowId,
      meta:
        model || reasoningEffort || projectId || fastMode || useSessionQueue || deepseekDesktop || extraMeta
          ? {
              ...(extraMeta && typeof extraMeta === 'object' ? extraMeta : {}),
              model: model || null,
              reasoningEffort: reasoningEffort || null,
              projectId: projectId || null,
              ...(fastMode ? { fastMode: true } : {}),
              ...(useSessionQueue ? { delivery: 'codex_session_queue' } : {}),
              ...(useDeepseekDesktop ? { delivery: 'deepseek_desktop' } : {}),
            }
          : null,
    });

    const controller = new AbortController();
    return { run, adapter, controller, model, reasoningEffort, projectId, fastMode: Boolean(fastMode),
      requireReply: requireReply === true, deepseekDesktop: useDeepseekDesktop };
  }

  async function dispatchTurn(params) {
    const { run, adapter, ...options } = prepareDispatch(params);
    return executeDispatchRun(run, adapter, {
      artifactTitle: params.artifactTitle,
      ...options,
    });
  }

  function dispatchTurnAsync(params) {
    const { run, adapter, ...options } = prepareDispatch(params);
    const promise = executeDispatchRun(run, adapter, {
      artifactTitle: params.artifactTitle,
      ...options,
    });
    return { run, promise };
  }

  const workflowService = createWorkflowService({
    repo,
    registry,
    getQuotaReport,
    onRunEvent: emitRunEvent,
    onRunStarted: registerRunController,
    onRunFinished: finishRunController,
  });

  const schedulerEngine = createSchedulerEngine({
    planScheduleRepo,
    getQuotaReport,
    dispatchTurn,
    pollIntervalMs: schedulerPollIntervalMs,
  });

  const planService = createPlanService({
    planScheduleRepo,
    schedulerEngine,
    getQuotaReport,
  });
  schedulerEngine.setPlanTicker((ctx) => planService.tickPlans(ctx));

  if (autoStartScheduler) {
    schedulerEngine.start();
  }

  const mcpHandler = createMcpHandler({
    repo,
    registry,
    workflowService,
    schedulerEngine,
    planService,
    getQuotaReport,
    dispatchTurn,
    mcpParentRunId,
    maxDepth,
  });

  function close() {
    schedulerEngine.stop();
    for (const controller of activeControllers.values()) {
      try {
        controller.abort();
      } catch {
        // Ignore.
      }
    }
    activeControllers.clear();
    db.close();
  }

  return {
    db,
    repo,
    planScheduleRepo,
    registry,
    codexAdapter,
    agyAdapter,
    workflowService,
    schedulerEngine,
    planService,
    mcpHandler,
    runEvents,
    runEventHistory,
    agyCalibrator,
    getQuotaReport,
    calibrateAgyQuota,
    getAgyCalibrations,
    syncDiscoveredProjects,
    listModels,
    getSessionHistory,
    dispatchTurn,
    dispatchTurnAsync,
    cancelRun,
    close,
  };
}

module.exports = {
  createHubRuntime,
};
