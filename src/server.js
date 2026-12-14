'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { createHubRuntime } = require('./runtime');
const { handleJsonRpcMessage } = require('./mcp/protocol');

const APP_ROOT = path.resolve(__dirname, '..');
const WEB_DIR = path.join(__dirname, 'web');
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const DEFAULT_PORT = 3847;
const LOOPBACK_HOST = '127.0.0.1';

const STATIC_ASSETS = new Map([
  ['/', { file: 'index.html', contentType: 'text/html; charset=utf-8' }],
  ['/index.html', { file: 'index.html', contentType: 'text/html; charset=utf-8' }],
  ['/styles.css', { file: 'styles.css', contentType: 'text/css; charset=utf-8' }],
  ['/app.js', { file: 'app.js', contentType: 'application/javascript; charset=utf-8' }],
  ['/planner.js', { file: 'planner.js', contentType: 'application/javascript; charset=utf-8' }],
]);

function sendJson(res, statusCode, data, extraHeaders = {}) {
  const payload = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;

    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(Object.assign(new Error(`Invalid JSON body: ${err.message}`), { statusCode: 400 }));
      }
    });

    req.on('error', (err) => reject(err));
  });
}

function createAppServer({ runtime, port = Number(process.env.PORT || DEFAULT_PORT), autoStartScheduler = false } = {}) {
  const hub = runtime || createHubRuntime({ autoStartScheduler });
  const ownsRuntime = !runtime;
  const mcpSessionId = crypto.randomUUID();

  async function handleRequest(req, res) {
    const host = String(req.headers.host || '').toLowerCase();
    const origin = req.headers.origin;
    if (!/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(host) ||
        (origin && origin !== `http://${host}`)) {
      sendJson(res, 403, { error: 'AgentsManager accepts requests from its local origin only.' });
      return;
    }
    const url = new URL(req.url || '/', `http://${LOOPBACK_HOST}`);
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    // Static Web Console assets
    if (method === 'GET' && STATIC_ASSETS.has(pathname)) {
      const asset = STATIC_ASSETS.get(pathname);
      const filePath = path.join(WEB_DIR, asset.file);
      if (!fs.existsSync(filePath)) {
        sendJson(res, 404, { error: `Static asset not found: ${asset.file}` });
        return;
      }
      const content = fs.readFileSync(filePath);
      res.writeHead(200, {
        'Content-Type': asset.contentType,
        'Cache-Control': 'no-cache',
      });
      res.end(content);
      return;
    }

    // Health check
    if (method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, {
        ok: true,
        host: LOOPBACK_HOST,
        appRoot: APP_ROOT,
        adapters: hub.registry.list().map((a) => ({ id: a.id, displayName: a.displayName })),
        agyConnection: hub.agyAdapter.getConnectionStatus(),
        deepseekDesktop: await hub.registry.require('deepseek').getDesktopStatus(),
        timestamp: new Date().toISOString(),
      });
      return;
    }

    // Streamable HTTP MCP endpoint
    if (pathname === '/mcp') {
      if (method === 'GET') {
        // Optional SSE stream notice for Streamable HTTP clients
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8', Allow: 'POST, DELETE' });
        res.end(JSON.stringify({ error: 'Use POST /mcp for JSON-RPC requests' }));
        return;
      }
      if (method === 'DELETE') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      const body = await readJsonBody(req);
      const rpcResponse = await handleJsonRpcMessage(body, hub.mcpHandler);
      const headers = { 'Mcp-Session-Id': req.headers['mcp-session-id'] || mcpSessionId };
      if (rpcResponse === null) {
        res.writeHead(202, headers);
        res.end();
        return;
      }
      sendJson(res, 200, rpcResponse, headers);
      return;
    }

    // Quota API
    if (method === 'GET' && pathname === '/api/quota') {
      const report = await hub.getQuotaReport();
      const settings = {
        codex: hub.repo.getQuotaSettings('codex'),
        agy: hub.repo.getQuotaSettings('agy'),
      };
      sendJson(res, 200, { ...report, settings });
      return;
    }

    if (method === 'POST' && pathname === '/api/quota/settings') {
      const body = await readJsonBody(req);
      if (!body.agent) {
        sendJson(res, 400, { error: 'agent is required' });
        return;
      }
      const updated = hub.repo.updateQuotaSettings(body.agent, body);
      const report = await hub.getQuotaReport();
      sendJson(res, 200, { settings: updated, report });
      return;
    }

    if (method === 'POST' && pathname === '/api/quota/calibrate') {
      const body = await readJsonBody(req);
      const result = await hub.calibrateAgyQuota({
        fiveHourRemainingPct: body.fiveHourRemainingPct,
        weeklyRemainingPct: body.weeklyRemainingPct,
        fiveHourResetAt: body.fiveHourResetAt,
        weeklyResetAt: body.weeklyResetAt,
        note: body.note,
      });
      sendJson(res, 200, result);
      return;
    }

    if (method === 'GET' && pathname === '/api/quota/calibrations') {
      const limit = Number(url.searchParams.get('limit') || 20);
      const result = hub.getAgyCalibrations({ limit });
      sendJson(res, 200, result);
      return;
    }

    // Projects API
    if (method === 'GET' && pathname === '/api/projects') {
      const agentFilter = url.searchParams.get('agent') || undefined;
      const projects = await hub.syncDiscoveredProjects({ agent: agentFilter });
      sendJson(res, 200, { projects });
      return;
    }

    if (method === 'POST' && pathname === '/api/projects') {
      const body = await readJsonBody(req);
      if (!body.path) {
        sendJson(res, 400, { error: 'path is required' });
        return;
      }
      const project = hub.repo.upsertProject({
        name: body.name,
        path: body.path,
        source: 'manual',
      });
      sendJson(res, 201, { project });
      return;
    }

    // Models API
    if (method === 'GET' && pathname === '/api/models') {
      const agent = url.searchParams.get('agent') || 'codex';
      const info = await hub.listModels(agent);
      sendJson(res, 200, info);
      return;
    }

    // Session native transcript history (read-only)
    if (method === 'GET' && pathname === '/api/sessions/history') {
      const agent = url.searchParams.get('agent') || 'codex';
      const sessionId = (url.searchParams.get('sessionId') || '').trim();
      const limit = Number(url.searchParams.get('limit') || 60);
      if (!sessionId) {
        sendJson(res, 400, { error: 'sessionId is required' });
        return;
      }
      const history = await hub.getSessionHistory({ agent, sessionId, limit });
      sendJson(res, 200, history);
      return;
    }

    // Sessions API
    if (method === 'GET' && pathname === '/api/sessions') {
      const agent = url.searchParams.get('agent') || 'codex';
      const projectPath = url.searchParams.get('projectPath') || undefined;
      const projectId = url.searchParams.get('projectId') || undefined;
      const includeArchived = url.searchParams.get('includeArchived') === 'true';
      const includeUnassigned = url.searchParams.get('includeUnassigned') === 'true';
      const includeExec = url.searchParams.get('includeExec') === 'true';
      const hideUntitled = url.searchParams.get('hideUntitled') === 'true';
      const onlyAvailable = url.searchParams.get('onlyAvailable') === 'true';
      const limit = Number(url.searchParams.get('limit') || 50);
      const adapter = hub.registry.require(agent);
      const desktopParam = url.searchParams.get('desktop');
      let useDesktop = agent === 'deepseek' && desktopParam === 'true';
      if (agent === 'deepseek' && desktopParam === 'auto' && typeof adapter.getDesktopStatus === 'function') {
        const status = await adapter.getDesktopStatus().catch(() => ({ connected: false }));
        useDesktop = Boolean(status && status.connected);
      }
      const listSessions = useDesktop ? adapter.listDesktopSessions : adapter.listSessions;
      const useDshWorkspace = agent === 'deepseek' && desktopParam === 'auto' && !useDesktop && !includeUnassigned;
      const sessions = await listSessions({
        projectPath,
        projectId,
        includeArchived,
        includeUnassigned,
        includeExec,
        workspaceOnly: useDshWorkspace,
        hideUntitled,
        onlyAvailable,
        limit,
      });
      sendJson(res, 200, { agent, desktop: useDesktop, sessions });
      return;
    }

    // Dispatch & Runs API
    if (method === 'POST' && pathname === '/api/dispatch') {
      const body = await readJsonBody(req);
      if (body.async) {
        const { run } = hub.dispatchTurnAsync(body);
        sendJson(res, 202, { run });
        return;
      }
      const result = await hub.dispatchTurn(body);
      sendJson(res, 200, result);
      return;
    }

    if (method === 'GET' && pathname === '/api/runs') {
      const runs = hub.repo.listRuns({
        agent: url.searchParams.get('agent') || undefined,
        projectPath: url.searchParams.get('projectPath') || undefined,
        sessionId: url.searchParams.get('sessionId') || undefined,
        status: url.searchParams.get('status') || undefined,
        workflowId: url.searchParams.get('workflowId') || undefined,
        limit: Number(url.searchParams.get('limit') || 100),
      });
      sendJson(res, 200, { runs });
      return;
    }

    const runStreamMatch = pathname.match(/^\/api\/runs\/([^/]+)\/stream$/);
    if (method === 'GET' && runStreamMatch) {
      const runId = decodeURIComponent(runStreamMatch[1]);
      const run = hub.repo.getRun(runId);
      if (!run) {
        sendJson(res, 404, { error: `Run not found: ${runId}` });
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });

      const sendEvent = (evt) => {
        res.write(`data: ${JSON.stringify(evt)}\n\n`);
      };

      const history = hub.runEventHistory.get(runId) || [];
      for (const evt of history) {
        sendEvent(evt);
      }

      if (history.length === 0) {
        sendEvent({
          type: 'run_snapshot',
          runId: run.id,
          status: run.status,
          agent: run.agent,
          sandbox: run.sandbox,
          sessionId: run.sessionId,
          outputText: run.outputText,
          errorMessage: run.errorMessage,
          timestamp: new Date().toISOString(),
        });
      }

      if (['succeeded', 'failed', 'cancelled'].includes(run.status)) {
        res.end();
        return;
      }

      const listener = (evt) => {
        sendEvent(evt);
        if (evt.type === 'run_finished' && ['succeeded', 'failed', 'cancelled'].includes(evt.status)) {
          cleanup();
          res.end();
        }
      };

      const heartbeat = setInterval(() => {
        res.write(': ping\n\n');
      }, 15000);

      const cleanup = () => {
        clearInterval(heartbeat);
        hub.runEvents.off(`run:${runId}`, listener);
      };

      hub.runEvents.on(`run:${runId}`, listener);
      req.on('close', cleanup);
      return;
    }

    const runCancelMatch = pathname.match(/^\/api\/runs\/([^/]+)\/cancel$/);
    if (method === 'POST' && runCancelMatch) {
      const runId = decodeURIComponent(runCancelMatch[1]);
      const result = hub.cancelRun(runId);
      sendJson(res, 200, result);
      return;
    }

    const runCompleteMatch = pathname.match(/^\/api\/runs\/([^/]+)\/complete$/);
    if (method === 'POST' && runCompleteMatch) {
      const runId = decodeURIComponent(runCompleteMatch[1]);
      const body = await readJsonBody(req);
      const run = hub.agyAdapter.completeInboxRun(runId, {
        outputText: body.outputText || '',
        sessionId: body.sessionId,
        status: body.status || 'succeeded',
        errorMessage: body.errorMessage || null,
      });
      const workflowSync = hub.workflowService.syncWorkflowFromRun(run.id);
      let artifact = workflowSync ? workflowSync.executionArtifact : null;
      if (!artifact && run.status === 'succeeded' && run.outputText.trim()) {
        artifact = hub.repo.saveArtifact({
          projectPath: run.projectPath,
          workflowId: run.workflowId,
          runId: run.id,
          authorAgent: 'agy',
          kind: run.mode === 'execute' ? 'execution_result' : 'note',
          title: `AGY ${run.mode} output (${run.id})`,
          content: run.outputText,
          tags: ['agy', run.mode, 'inbox'],
        });
      }
      hub.runEvents.emit(`run:${run.id}`, {
        type: 'run_finished',
        runId: run.id,
        status: run.status,
        sessionId: run.sessionId,
        outputText: run.outputText,
        errorMessage: run.errorMessage,
        timestamp: new Date().toISOString(),
      });
      sendJson(res, 200, { run, artifact, workflowSync });
      return;
    }

    const runGetMatch = pathname.match(/^\/api\/runs\/([^/]+)$/);
    if (method === 'GET' && runGetMatch) {
      const runId = decodeURIComponent(runGetMatch[1]);
      const run = hub.repo.getRun(runId);
      if (!run) {
        sendJson(res, 404, { error: `Run not found: ${runId}` });
        return;
      }
      sendJson(res, 200, { run });
      return;
    }

    // Artifacts API
    if (method === 'GET' && pathname === '/api/artifacts') {
      const artifacts = hub.repo.searchArtifacts({
        projectPath: url.searchParams.get('projectPath') || undefined,
        workflowId: url.searchParams.get('workflowId') || undefined,
        kind: url.searchParams.get('kind') || undefined,
        authorAgent: url.searchParams.get('authorAgent') || undefined,
        query: url.searchParams.get('query') || undefined,
        limit: Number(url.searchParams.get('limit') || 100),
      });
      sendJson(res, 200, { artifacts });
      return;
    }

    if (method === 'POST' && pathname === '/api/artifacts') {
      const body = await readJsonBody(req);
      const artifact = hub.repo.saveArtifact({
        projectPath: body.projectPath || '',
        workflowId: body.workflowId || null,
        runId: body.runId || null,
        authorAgent: body.authorAgent || 'user',
        kind: body.kind || 'note',
        title: body.title,
        content: body.content,
        tags: Array.isArray(body.tags) ? body.tags : [],
      });
      sendJson(res, 201, { artifact });
      return;
    }

    const artifactGetMatch = pathname.match(/^\/api\/artifacts\/([^/]+)$/);
    if (method === 'GET' && artifactGetMatch) {
      const id = decodeURIComponent(artifactGetMatch[1]);
      const artifact = hub.repo.getArtifact(id);
      if (!artifact) {
        sendJson(res, 404, { error: `Artifact not found: ${id}` });
        return;
      }
      sendJson(res, 200, { artifact });
      return;
    }

    // Workflows API
    if (method === 'GET' && pathname === '/api/workflows') {
      const workflows = hub.repo.listWorkflows({
        projectPath: url.searchParams.get('projectPath') || undefined,
        status: url.searchParams.get('status') || undefined,
        limit: Number(url.searchParams.get('limit') || 100),
      });
      sendJson(res, 200, { workflows });
      return;
    }

    if (method === 'POST' && pathname === '/api/workflows') {
      const body = await readJsonBody(req);
      const created = hub.workflowService.createPlanWorkflow({
        projectPath: body.projectPath,
        title: body.title,
        planContent: body.planContent,
        authorAgent: body.authorAgent || 'agy',
        tags: body.tags || [],
      });
      sendJson(res, 201, created);
      return;
    }

    const wfActionMatch = pathname.match(/^\/api\/workflows\/([^/]+)\/(review|revise|approve|reject)$/);
    if (method === 'POST' && wfActionMatch) {
      const wfId = decodeURIComponent(wfActionMatch[1]);
      const action = wfActionMatch[2];
      const body = await readJsonBody(req);

      if (action === 'review') {
        const result = await hub.workflowService.runCodexReview(wfId, {
          sessionId: body.sessionId,
          model: body.model,
          reasoningEffort: body.reasoningEffort,
          instructions: body.instructions,
        });
        sendJson(res, 200, result);
        return;
      }
      if (action === 'revise') {
        const result = await hub.workflowService.submitRevisedPlan(wfId, {
          revisedContent: body.revisedContent,
          title: body.title,
          authorAgent: body.authorAgent || 'agy',
          tags: body.tags || [],
        });
        sendJson(res, 200, result);
        return;
      }
      if (action === 'approve') {
        const result = await hub.workflowService.approveAndExecute(wfId, {
          executor: body.executor,
          sandbox: body.sandbox,
          sessionId: body.sessionId,
          model: body.model,
          reasoningEffort: body.reasoningEffort,
          note: body.note,
          instructions: body.instructions,
        });
        sendJson(res, 200, result);
        return;
      }
      if (action === 'reject') {
        const workflow = hub.workflowService.rejectToRevision(wfId, {
          note: body.note || '',
        });
        sendJson(res, 200, { workflow });
        return;
      }
    }

    const wfGetMatch = pathname.match(/^\/api\/workflows\/([^/]+)$/);
    if (method === 'GET' && wfGetMatch) {
      const wfId = decodeURIComponent(wfGetMatch[1]);
      const detail = await hub.workflowService.getWorkflowDetail(wfId);
      if (!detail) {
        sendJson(res, 404, { error: `Workflow not found: ${wfId}` });
        return;
      }
      sendJson(res, 200, detail);
      return;
    }

    // Scheduled Dispatch Jobs API
    if (method === 'GET' && pathname === '/api/schedules') {
      const jobs = hub.schedulerEngine.listJobs({
        status: url.searchParams.get('status') || undefined,
        agent: url.searchParams.get('agent') || undefined,
        limit: Number(url.searchParams.get('limit') || 100),
      });
      sendJson(res, 200, { jobs });
      return;
    }

    if (method === 'POST' && pathname === '/api/schedules') {
      const body = await readJsonBody(req);
      const job = hub.schedulerEngine.scheduleJob(body);
      sendJson(res, 201, { job });
      return;
    }

    const schedActionMatch = pathname.match(/^\/api\/schedules\/([^/]+)\/(run-now|confirm|cancel)$/);
    if (method === 'POST' && schedActionMatch) {
      const jobId = decodeURIComponent(schedActionMatch[1]);
      const action = schedActionMatch[2];
      const body = await readJsonBody(req);
      if (action === 'run-now') {
        const job = await hub.schedulerEngine.runJobNow(jobId, {
          useFallback: Boolean(body.useFallback),
          force: body.force !== false,
        });
        sendJson(res, 200, { job });
        return;
      }
      if (action === 'confirm') {
        const job = await hub.schedulerEngine.confirmJob(jobId, { action: body.action });
        sendJson(res, 200, { job });
        return;
      }
      if (action === 'cancel') {
        const job = hub.schedulerEngine.cancelJob(jobId);
        sendJson(res, 200, { job });
        return;
      }
    }

    const schedItemMatch = pathname.match(/^\/api\/schedules\/([^/]+)$/);
    if (schedItemMatch) {
      const jobId = decodeURIComponent(schedItemMatch[1]);
      if (method === 'GET') {
        const job = hub.schedulerEngine.getJob(jobId);
        if (!job) {
          sendJson(res, 404, { error: `Scheduled job not found: ${jobId}` });
          return;
        }
        sendJson(res, 200, { job });
        return;
      }
      if (method === 'PATCH') {
        const body = await readJsonBody(req);
        const job = hub.schedulerEngine.updateJob(jobId, body);
        sendJson(res, 200, { job });
        return;
      }
    }

    // Multi-task Plan Orchestration API
    if (method === 'GET' && pathname === '/api/plans') {
      const plans = hub.planService.listPlans({
        status: url.searchParams.get('status') || undefined,
        limit: Number(url.searchParams.get('limit') || 100),
      });
      sendJson(res, 200, { plans });
      return;
    }

    if (method === 'POST' && pathname === '/api/plans') {
      const body = await readJsonBody(req);
      const created = hub.planService.createPlan(body);
      if (body.autoStart) {
        const started = hub.planService.startPlan(created.plan.id);
        sendJson(res, 201, started);
        return;
      }
      sendJson(res, 201, created);
      return;
    }

    const planTaskActionMatch = pathname.match(/^\/api\/plans\/([^/]+)\/tasks\/([^/]+)\/action$/);
    if (method === 'POST' && planTaskActionMatch) {
      const planId = decodeURIComponent(planTaskActionMatch[1]);
      const taskId = decodeURIComponent(planTaskActionMatch[2]);
      const body = await readJsonBody(req);
      const result = await hub.planService.controlTask(planId, taskId, { action: body.action });
      sendJson(res, 200, result);
      return;
    }

    const planActionMatch = pathname.match(/^\/api\/plans\/([^/]+)\/(start|pause|cancel)$/);
    if (method === 'POST' && planActionMatch) {
      const planId = decodeURIComponent(planActionMatch[1]);
      const action = planActionMatch[2];
      if (action === 'start') {
        sendJson(res, 200, hub.planService.startPlan(planId));
        return;
      }
      if (action === 'pause') {
        sendJson(res, 200, hub.planService.pausePlan(planId));
        return;
      }
      if (action === 'cancel') {
        sendJson(res, 200, hub.planService.cancelPlan(planId));
        return;
      }
    }

    const planItemMatch = pathname.match(/^\/api\/plans\/([^/]+)$/);
    if (planItemMatch) {
      const planId = decodeURIComponent(planItemMatch[1]);
      if (method === 'GET') {
        const detail = await hub.planService.getPlanDetail(planId);
        if (!detail) {
          sendJson(res, 404, { error: `Plan not found: ${planId}` });
          return;
        }
        sendJson(res, 200, detail);
        return;
      }
      if (method === 'PATCH') {
        const body = await readJsonBody(req);
        const updated = hub.planService.updatePlan(planId, body);
        sendJson(res, 200, updated);
        return;
      }
    }

    sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      const status = err && err.statusCode ? err.statusCode : 400;
      if (!res.headersSent) {
        sendJson(res, status, { error: err && err.message ? err.message : 'Request failed' });
      } else {
        res.end();
      }
    });
  });

  function listen() {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, LOOPBACK_HOST, () => {
        server.removeListener('error', reject);
        resolve(server.address());
      });
    });
  }

  function close() {
    return new Promise((resolve) => {
      server.close(() => {
        if (ownsRuntime) hub.close();
        resolve();
      });
    });
  }

  return {
    server,
    runtime: hub,
    listen,
    close,
  };
}

if (require.main === module) {
  const port = Number(process.env.PORT || DEFAULT_PORT);
  const app = createAppServer({ port, autoStartScheduler: true });
  app
    .listen()
    .then((addr) => {
      const agyConn = app.runtime.agyAdapter.getConnectionStatus();
      console.log(`AgentsManager listening at http://${addr.address}:${addr.port}`);
      console.log(`Streamable HTTP MCP endpoint: http://${addr.address}:${addr.port}/mcp`);
      console.log('SchedulerEngine: active (15s tick + event wake)');
      console.log(
        `AGY ConversationService: ${
          agyConn.connected
            ? agyConn.isSidecar
              ? 'connected (Sidecar mode: live GUI creation + --as-user model switching)'
              : 'connected (live GUI creation + agentapi resume)'
            : 'standalone mode (enable AgentsManager plugin Sidecar for automatic live AGY access)'
        }`
      );
    })
    .catch((err) => {
      console.error(`Failed to start AgentsManager: ${err.message}`);
      process.exit(1);
    });

  const shutdown = () => {
    app.close().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = {
  createAppServer,
  DEFAULT_PORT,
  LOOPBACK_HOST,
};
