'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHubRuntime } = require('../src/runtime');
const { createAppServer } = require('../src/server');

describe('HTTP/SSE/MCP server', () => {
  let tmpDir;
  let runtime;
  let server;
  let baseUrl;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-manager-srv-'));
    runtime = createHubRuntime({
      dbPath: ':memory:',
      codexSessionsDir: tmpDir,
      agyDataDir: tmpDir,
      agyBin: null,
      agyLsAddress: null,
      agyCsrfToken: null,
      deepseekOptions: { apiKey: '', dshBin: null, dshHome: tmpDir, readUsageLedger: async () => null },
    });
    const app = createAppServer({ runtime, port: 0 });
    server = app.server;
    await app.listen();
    const addr = server.address();
    assert.equal(addr.address, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  it('rejects an offline AGY desktop ask that explicitly requires a reply', async () => {
    const response = await fetch(`${baseUrl}/api/dispatch`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent: 'agy', sessionId: 'desktop-fixture', prompt: 'Hello', requireReply: true }),
    });
    assert.equal(response.status, 200);
    const { run } = await response.json();
    assert.equal(run.status, 'failed');
    assert.match(run.errorMessage, /Sidecar/);
    assert.equal(runtime.agyAdapter.listInboxRuns().length, 0);
  });

  afterEach(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    if (runtime) runtime.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('serves static Web Console assets safely with Chinese UI and default light theme', async () => {
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get('content-type'), /text\/html/);
    const html = await htmlRes.text();
    assert.match(html, /AgentsManager/);
    assert.match(html, /data-theme="light"/);
    assert.match(html, /工作流审批台/);
    assert.match(html, /统一调度控制台/);
    assert.match(html, /共享产物缓存/);
    assert.match(html, /配额设置/);
    assert.match(html, /项目名称/);
    assert.match(html, /dispatchModelSelect/);
    assert.match(html, /dispatchReasoningSelect/);
    assert.match(html, /agyReadonlySessionsBox/);
    assert.match(html, /agyConnBadge/);
    assert.match(html, /agyCalibrateForm/);
    assert.match(html, /codexFastModeCheckbox/);
    assert.match(html, /sandboxHelpNote/);

    const cssRes = await fetch(`${baseUrl}/styles.css`);
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get('content-type'), /text\/css/);
    const css = await cssRes.text();
    assert.match(css, /\[data-theme="dark"\]/);

    const jsRes = await fetch(`${baseUrl}/app.js`);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get('content-type'), /javascript/);
    const js = await jsRes.text();
    assert.match(js, /'light'/);
    assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML/);
  });

  it('exposes quota, projects, artifacts, workflows, AGY inbox dispatch + SSE stream, and /mcp', async () => {
    // Quota GET & settings POST
    const q1 = await (await fetch(`${baseUrl}/api/quota`)).json();
    assert.ok(q1.codex);
    assert.ok(q1.agy);
    assert.equal(q1.deepseek.status, 'not_configured');
    assert.ok(q1.advisory);

    const qSetRes = await fetch(`${baseUrl}/api/quota/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agent: 'codex',
        warnThresholdPct: 20,
        manualOverride: { fiveHourRemainingPct: 10, weeklyRemainingPct: 50 },
      }),
    });
    assert.equal(qSetRes.status, 200);

    const q2 = await (await fetch(`${baseUrl}/api/quota`)).json();
    assert.equal(q2.advisory.level, 'warning');
    assert.equal(q2.advisory.recommendedExecutor, 'agy');

    // Projects POST & GET
    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'AgentsManager', path: 'C:\\Example\\Projects\\AgentsManager' }),
    });
    assert.equal(projRes.status, 201);
    const projects = await (await fetch(`${baseUrl}/api/projects`)).json();
    assert.equal(projects.projects.length, 1);

    // Artifacts POST & GET
    const artRes = await fetch(`${baseUrl}/api/artifacts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectPath: 'C:\\Example\\Projects\\AgentsManager',
        authorAgent: 'agy',
        kind: 'note',
        title: 'API Smoke Artifact',
        content: 'Shared blackboard content',
      }),
    });
    assert.equal(artRes.status, 201);
    const { artifact } = await artRes.json();
    const loadedArt = await (await fetch(`${baseUrl}/api/artifacts/${artifact.id}`)).json();
    assert.equal(loadedArt.artifact.title, 'API Smoke Artifact');

    // AGY dispatch -> inbox_pending + SSE stream replay
    const dispRes = await fetch(`${baseUrl}/api/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agent: 'agy',
        projectPath: 'C:\\Example\\Projects\\AgentsManager',
        mode: 'ask',
        prompt: 'Check status via inbox',
      }),
    });
    assert.equal(dispRes.status, 200);
    const dispData = await dispRes.json();
    assert.equal(dispData.run.status, 'inbox_pending');

    // SSE stream replays events and closes or streams cleanly when completed
    const sseController = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/runs/${dispData.run.id}/stream`, {
      signal: sseController.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type'), /text\/event-stream/);
    const reader = sseRes.body.getReader();
    const firstChunk = await reader.read();
    const chunkText = Buffer.from(firstChunk.value).toString('utf8');
    assert.match(chunkText, /data:/);
    sseController.abort();

    // Streamable HTTP MCP endpoint
    const mcpInit = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(mcpInit.status, 200);
    const initJson = await mcpInit.json();
    assert.equal(initJson.result.serverInfo.name, 'agents-manager');

    const mcpTools = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    const toolsJson = await mcpTools.json();
    assert.ok(toolsJson.result.tools.length >= 13);

    const mcpNotif = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(mcpNotif.status, 202);

    // Models API
    const codexModelsRes = await fetch(`${baseUrl}/api/models?agent=codex`);
    assert.equal(codexModelsRes.status, 200);
    const codexModels = await codexModelsRes.json();
    assert.ok(Array.isArray(codexModels.models));
    assert.ok(codexModels.models.length > 0);

    const agyModelsRes = await fetch(`${baseUrl}/api/models?agent=agy`);
    assert.equal(agyModelsRes.status, 200);
    const agyModels = await agyModelsRes.json();
    assert.deepEqual(agyModels.models, []);
    assert.equal(agyModels.cliStatus, 'cli_not_found');
    const deepseekModels = await (await fetch(`${baseUrl}/api/models?agent=deepseek`)).json();
    assert.equal(deepseekModels.defaultModel, 'deepseek-flash');

    // Health endpoint exposes AGY official ConversationService connection status
    const health = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.agyConnection.connected, false);
    assert.equal(health.agyConnection.mode, 'inbox_fallback');
    assert.equal(typeof health.agyConnection.isSidecar, 'boolean');
    assert.equal(health.agyConnection.asUserSupported, null);

    // AGY manual quota calibration log & estimation endpoints
    const calRes = await fetch(`${baseUrl}/api/quota/calibrate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fiveHourRemainingPct: 78,
        weeklyRemainingPct: 88,
        note: '手动标定测试',
      }),
    });
    assert.equal(calRes.status, 200);
    const calJson = await calRes.json();
    assert.equal(calJson.report.agy.fiveHour.remainingPct, 78);
    assert.equal(calJson.report.agy.weekly.remainingPct, 88);

    const calList = await (await fetch(`${baseUrl}/api/quota/calibrations`)).json();
    assert.equal(calList.entries.length, 1);
    assert.equal(calList.entries[0].note, '手动标定测试');
  });

  it('rejects browser requests from another origin', async () => {
    const response = await fetch(`${baseUrl}/api/health`, { headers: { Origin: 'https://example.invalid' } });
    assert.equal(response.status, 403);
  });

  it('does not leak Codex-only projects into AGY project list even after dispatching to that Codex project', async () => {
    const codexOnlyPath = 'C:\\Example\\Projects\\Codex';
    const agyOnlyPath = 'C:\\Example\\Projects\\Antigravity';

    // Simulate Codex discovering '其他' and AGY discovering 'Antigravity'
    runtime.codexAdapter.discoverProjects = () => [
      { name: '其他', path: codexOnlyPath, aliasPaths: [codexOnlyPath], lastUsedAt: '2026-12-10T10:00:00.000Z', agent: 'codex' },
    ];
    runtime.agyAdapter.discoverProjects = () => [
      { name: 'Antigravity', path: agyOnlyPath, aliasPaths: [agyOnlyPath], agyProjectId: 'p-agy', lastUsedAt: '2026-12-10T10:00:00.000Z', agent: 'agy' },
    ];
    runtime.codexAdapter.runTurn = async () => ({
      sessionId: 'c1',
      outputText: 'ok',
      rawEvents: [],
      status: 'succeeded',
      sandbox: 'read-only',
      errorMessage: null,
    });

    // Initial sync
    await fetch(`${baseUrl}/api/projects`);

    // Dispatch a Codex turn on '其他'
    await fetch(`${baseUrl}/api/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent: 'codex', projectPath: codexOnlyPath, prompt: 'ciallo' }),
    });

    const agyProjs = (await (await fetch(`${baseUrl}/api/projects?agent=agy`)).json()).projects;
    assert.deepEqual(agyProjs.map((p) => p.name), ['Antigravity']);
    assert.ok(!agyProjs.some((p) => p.name === '其他'));

    const codexProjs = (await (await fetch(`${baseUrl}/api/projects?agent=codex`)).json()).projects;
    assert.deepEqual(codexProjs.map((p) => p.name), ['其他']);
  });
});
