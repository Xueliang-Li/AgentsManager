'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { zstdCompressSync } = require('node:zlib');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { test } = require('node:test');
const { createDeepSeekAdapter } = require('../src/adapters/deepseek-adapter');
const { summarizeWhaleLedger } = require('../src/quota/deepseek-whale-ledger');
const { runDshSdkTurn } = require('../src/adapters/dsh-sdk-turn');

test('discovers native DSH projects and session titles from the recorded working directory', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'am-dsh-catalog-'));
  const project = path.join(home, 'DemoWorkspace');
  const cache = path.join(home, 'storages', 'session_projcache', 'sessions');
  fs.mkdirSync(project);
  fs.mkdirSync(cache, { recursive: true });

  const addSession = (id, cwd, origin) => {
    const dir = path.join(home, 'sessions', 'unrelated-disk-key', id);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'session.v4.jsonl.zstd');
    const header = { type: 'session', id, cwd, origin, version: 4, createdAt: 100 };
    fs.writeFileSync(file, zstdCompressSync(`${JSON.stringify(header)}\n`));
    t.after(() => fs.unlinkSync(file));
  };
  addSession('session-a', project);
  addSession('session-b', path.join(home, 'MissingWorkspace'));
  addSession('session-child', project, 'subagent');
  const projection = path.join(cache, 'session-a.json');
  fs.writeFileSync(projection, JSON.stringify({ record: { identity: { createdAt: 100 }, rows: {
    title: { val: 'Native DSH Title' }, agentPreset: { val: 'standard' },
  } } }));
  t.after(() => fs.unlinkSync(projection));

  const adapter = createDeepSeekAdapter({ dshHome: home });
  assert.deepEqual((await adapter.discoverProjects()).map((item) => item.path), [project]);
  assert.deepEqual(adapter.listSessions({ projectPath: project }).map((item) => item.title), ['Native DSH Title']);
  assert.equal(adapter.listSessions({ projectPath: project })[0].agentPreset, 'standard');
  assert.equal(adapter.resolveSessionProjectPath('session-a'), project);
  assert.equal(adapter.listSessions().find((item) => item.sessionId === 'session-b').projectAvailable, false);
  assert.equal(adapter.listSessions().length, 2);

  const desktopAdapter = createDeepSeekAdapter({ dshHome: home, desktop: { catalog: async () => [
    { name: 'Native Workspace', path: home, sessionIds: ['session-a', 'session-b'] },
  ] } });
  const desktopProjects = (await desktopAdapter.discoverProjects()).filter((item) => item.deepseekDesktop);
  assert.deepEqual(desktopProjects.map(({ name, path }) => ({ name, path })), [{ name: 'Native Workspace', path: home }]);
  assert.deepEqual((await desktopAdapter.listDesktopSessions({ projectPath: home })).map((session) => [
    session.sessionId, session.projectPath, session.projectAvailable,
  ]).sort((a, b) => a[0].localeCompare(b[0])), [['session-a', home, true], ['session-b', home, true]]);
  assert.deepEqual(await desktopAdapter.listDesktopSessions({ projectPath: project }), []);
});

test('reads the official DeepSeek balance without exposing credentials or provider data', async () => {
  const adapter = createDeepSeekAdapter({ apiKey: 'fixture-key', dshBin: null, readUsageLedger: async () => null, fetchFn: async (url, options) => {
    assert.equal(url, 'https://api.deepseek.com/user/balance');
    assert.equal(options.headers.Authorization, 'Bearer fixture-key');
    assert.equal(options.redirect, 'error');
    return { ok: true, json: async () => ({ is_available: true, balance_infos: [{
      currency: 'CNY', total_balance: '0.00', granted_balance: '0.00', topped_up_balance: '0.00', account_id: 'private',
    }] }) };
  } });
  const balance = await adapter.getBalance();
  assert.equal(balance.status, 'available');
  assert.equal(balance.source, 'api');
  assert.deepEqual(balance.balances, [{ currency: 'CNY', totalBalance: '0.00', grantedBalance: '0.00', toppedUpBalance: '0.00' }]);
});

test('uses the last observation from the active Whale account when the API key is rejected', async () => {
  const observedAt = Date.parse('2026-12-08T12:00:00+08:00');
  const ledger = { accounting: { version: 1, active: 'active-fixture', books: {
    'inactive-fixture': { currency: 'USD', lastAt: observedAt + 1, days: {} },
    'active-fixture': { currency: 'CNY', lastAt: observedAt, days: { '2026-12-08': { lastAt: observedAt, lastUnits: 986_000_000 } } },
  } } };
  const adapter = createDeepSeekAdapter({
    apiKey: 'fixture-key', fetchFn: async () => ({ status: 401 }), readUsageLedger: async () => ledger,
  });
  const report = await adapter.getBalance();
  assert.equal(report.status, 'cached');
  assert.equal(report.source, 'whale_ledger');
  assert.equal(report.updatedAt, new Date(observedAt).toISOString());
  assert.deepEqual(report.balances, [{ currency: 'CNY', totalBalance: '9.86' }]);
  assert.ok(!JSON.stringify(report).includes('fixture'));
});

test('splits Beijing-day Whale costs at peak boundaries and excludes other models and dates', () => {
  const event = (time, cost, model = 'deepseek-v4-pro') => ({ ts: Date.parse(time), cost, model });
  const ledger = { events: [
    event('2026-12-10T23:30:00+08:00', 1),
    event('2026-12-10T16:10:00Z', 0.01),
    event('2026-12-11T09:00:00+08:00', 0.02, 'deepseek-flash'),
    event('2026-12-11T12:00:00+08:00', 0.03),
    event('2026-12-11T14:00:00+08:00', 0.04),
    event('2026-12-11T18:00:00+08:00', 0.05),
    event('2026-12-11T18:00:00+08:00', 1, 'other-model'),
    event('2026-12-12T01:00:00+08:00', 1),
  ] };
  const report = summarizeWhaleLedger(ledger, Date.parse('2026-12-11T19:00:00+08:00'));
  assert.equal(report.pricingPeriod, 'offPeak');
  assert.deepEqual(report.usage, { currency: 'CNY', peak: 0.06, offPeak: 0.09, unknown: 0 });
  for (const [date, expected] of [['2026-12-11', 'peak'], ['2026-12-12', 'offPeak'],
    ['2027-01-01', 'offPeak'], ['2028-01-03', 'unknown']]) {
    assert.equal(summarizeWhaleLedger(null, Date.parse(`${date}T09:30:00+08:00`)).pricingPeriod, expected);
  }
  assert.equal(summarizeWhaleLedger(null).usage, null);
});

test('uses DeepSeek Harness stdin, read-only mode, and its complete final JSON event', async () => {
  let task = '';
  const adapter = createDeepSeekAdapter({
    dshBin: 'dsh-test.exe', apiKey: 'fixture-key',
    spawnFn: (_command, args, options) => {
      assert.equal(options.shell, false);
      assert.ok(args.includes('headless'));
      assert.ok(args.includes('read-only'));
      assert.equal(args.at(-1), '-');
      const patches = JSON.parse(fs.readFileSync(args[args.indexOf('--patch') + 1], 'utf8'));
      assert.deepEqual(patches.find((patch) => patch.id === 'session-log-deepseek').config, { enabled: false });
      assert.equal(patches.find((patch) => patch.id === 'agent-default-model').config.provider, 'deepseek-official');
      assert.ok(!patches.some((patch) => patch.id === 'credentials'));
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new PassThrough();
      child.stdin.on('data', (chunk) => { task += chunk.toString('utf8'); });
      child.stdin.on('end', () => {
        child.stdout.end('{"type":"session","sessionId":"dsh-fixture"}\n{"type":"final","sessionId":"dsh-fixture","reason":{"kind":"completed"},"text":"结果"}\n');
        child.emit('close', 0);
      });
      child.kill = () => child.emit('close', null);
      return child;
    },
  });
  const result = await adapter.runTurn({ mode: 'review', sandbox: 'workspace-write', model: 'deepseek-flash', prompt: '输入' });
  assert.equal(task, '输入');
  assert.equal(result.status, 'succeeded');
  assert.equal(result.outputText, '结果');
  assert.equal(result.sessionId, 'dsh-fixture');
  assert.equal(result.sandbox, 'read-only');
});

test('uses the native DeepSeek login when launched without an API key', async () => {
  let started = 0;
  const adapter = createDeepSeekAdapter({
    dshBin: 'dsh-test.exe', apiKey: '',
    spawnFn: (_command, args) => {
      started++;
      const patches = JSON.parse(fs.readFileSync(args[args.indexOf('--patch') + 1], 'utf8'));
      assert.equal(patches.find((patch) => patch.id === 'agent-default-model').config.provider, 'deepseek-account');
      for (const id of ['credentials', 'authorization', 'deepseek-account']) {
        assert.deepEqual(patches.find((patch) => patch.id === id), { id, disabled: false });
      }
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new PassThrough();
      child.stdin.resume();
      child.stdin.on('end', () => {
        child.stdout.end('{"type":"final","sessionId":"dsh-fixture","reason":{"kind":"error"},"text":"partial"}\n');
        child.emit('close', 0);
      });
      return child;
    },
  });
  const result = await adapter.runTurn({ prompt: 'Hello' });
  assert.equal(started, 1);
  assert.equal(result.status, 'failed');
  assert.equal(result.outputText, '');
});

test('reports a DSH session with an active writer without running the prompt in a new chat', async () => {
  let starts = 0;
  const adapter = createDeepSeekAdapter({
    dshBin: 'dsh-test.exe', apiKey: 'fixture-key',
    spawnFn: (_command, args) => {
      starts++;
      assert.equal(args[args.indexOf('--session-id') + 1], 'dsh-busy-fixture');
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new PassThrough();
      child.stdin.resume();
      child.stdin.on('end', () => {
        child.stderr.end('dsh: session "dsh-busy-fixture" is already owned by an active write handle');
        child.stdout.end();
        child.emit('close', 1);
      });
      return child;
    },
  });
  const result = await adapter.runTurn({ prompt: 'Hello', sessionId: 'dsh-busy-fixture' });
  assert.equal(result.status, 'failed');
  assert.equal(result.errorCode, 'DSH_SESSION_BUSY');
  assert.equal(starts, 1);
});

function mockSdk(permissionAccepted) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const requests = [];
  const send = (frame) => child.stdout.write(`${JSON.stringify(frame)}\n`);
  child.stdin.on('data', (bytes) => {
    const frame = JSON.parse(bytes.toString());
    requests.push(frame);
    const { id, method } = frame;
    const notify = (type, data) => send({ method: 'session.event', params: { sessionId: 'session-fixture-sdk', event: { type, data } } });
    const result = method === 'session/query' ? { kind: 'command', execution: { result: permissionAccepted ?
      { kind: 'success', text: 'preset read-only' } : { kind: 'error', text: 'permission unavailable' } } } :
      method === 'session/prompt' ? { messageId: 'prompt-fixture' } : {};
    if (method === 'session/wait') {
      notify('assistant/message', { message: { content: [{ type: 'text', text: 'Native reply' }] } });
      notify('turn/end', { reason: { kind: 'completed' } });
    }
    send({ id, result });
    if (method === 'shutdown') child.kill();
  });
  child.kill = () => { child.stdout.end(); child.stderr.end(); child.emit('close', 0); };
  return { child, requests };
}

const sdkOptions = {
  cwd: process.cwd(), provider: 'deepseek-account', model: 'deepseek-flash', sessionId: 'session-fixture-sdk',
  permission: 'read-only', prompt: 'Hello', signal: AbortSignal.timeout(2000), onText: () => {},
};

test('resumes a native SDK session, confirms the sandbox, and waits for the final reply', async () => {
  const { child, requests } = mockSdk(true);
  assert.equal(await runDshSdkTurn(child, sdkOptions), 'Native reply');
  assert.deepEqual(requests.map((frame) => frame.method), ['initialize', 'session/resume', 'session/query', 'session/prompt', 'session/wait', 'shutdown']);
  assert.deepEqual(requests[1].params, { sessionId: 'session-fixture-sdk', permissionMode: 'read-only' });
});

test('does not submit an SDK prompt unless the requested permission is confirmed', async () => {
  const { child, requests } = mockSdk(false);
  await assert.rejects(runDshSdkTurn(child, sdkOptions), /未确认所选沙箱权限/);
  assert.deepEqual(requests.map((frame) => frame.method), ['initialize', 'session/resume', 'session/query', 'shutdown']);
});

test('automatically falls back to DSH desktop bridge when a locked session is owned by the connected desktop', async () => {
  let desktopCalls = 0;
  const events = [];
  const adapter = createDeepSeekAdapter({
    dshBin: 'dsh-test.exe',
    apiKey: 'fixture-key',
    desktop: {
      catalog: async () => [{ name: 'Demo', path: 'D:\\Demo', sessionIds: ['dsh-busy-live'] }],
      run: async (body) => {
        desktopCalls += 1;
        assert.equal(body.sessionId, 'dsh-busy-live');
        assert.equal(body.sandbox, 'read-only');
        return { status: 'succeeded', sessionId: 'dsh-busy-live', outputText: 'Desktop bridge reply!' };
      },
    },
    spawnFn: () => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new PassThrough();
      child.stdin.resume();
      child.stdin.on('end', () => {
        child.stderr.end('dsh: session "dsh-busy-live" is already owned by an active write handle');
        child.stdout.end();
        child.emit('close', 1);
      });
      return child;
    },
  });

  const result = await adapter.runTurn({
    runId: 'run_dsh_lock_1',
    sessionId: 'dsh-busy-live',
    mode: 'ask',
    prompt: '继续讨论',
    onEvent: (evt) => events.push(evt),
  });
  assert.equal(desktopCalls, 1);
  assert.equal(result.status, 'succeeded');
  assert.equal(result.outputText, 'Desktop bridge reply!');
  assert.equal(result.delivery, 'deepseek_desktop');
  assert.equal(result.lockFallback, true);
  assert.ok(events.some((e) => e.type === 'deepseek_desktop_fallback'));
});

test('syncs DSH workspaces and hides orphan or archived sessions using storages/workspace.json', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'am-dsh-ws-'));
  const notesDir = path.join(home, 'Notes');
  const dshDir = path.join(home, 'DSH');
  const storagesDir = path.join(home, 'storages');
  const projCacheDir = path.join(storagesDir, 'session_projcache', 'sessions');
  fs.mkdirSync(notesDir, { recursive: true });
  fs.mkdirSync(dshDir, { recursive: true });
  fs.mkdirSync(projCacheDir, { recursive: true });
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const addSession = (id, cwd, title) => {
    const dir = path.join(home, 'sessions', 'ws-key', id);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'session.v4.jsonl.zstd');
    const header = { type: 'session', id, cwd, version: 4, createdAt: 100 };
    fs.writeFileSync(file, zstdCompressSync(`${JSON.stringify(header)}\n`));
    fs.writeFileSync(
      path.join(projCacheDir, `${encodeURIComponent(id)}.json`),
      JSON.stringify({ record: { identity: { createdAt: 100 }, rows: { title: { val: title } } } })
    );
  };

  addSession('sess-active', dshDir, '示例余额查询原理');
  addSession('sess-archived', dshDir, '旧归档对话');
  addSession('sess-orphan-test', dshDir, 'SDK_STANDARD_CONTEXT');
  addSession('sess-notes', notesDir, '示例对话');

  fs.writeFileSync(
    path.join(storagesDir, 'workspace.json'),
    JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: {
        workspaceIds: ['ws-dsh', 'ws-notes'],
        archivedSessionIds: ['sess-archived'],
      },
      tables: {
        workspaces: {
          'ws-notes': { path: notesDir, title: 'Dialogue', sessionIds: ['sess-notes'] },
          'ws-dsh': { path: dshDir, title: 'DSH', sessionIds: ['sess-active', 'sess-archived'] },
        },
      },
    })
  );

  const adapter = createDeepSeekAdapter({ dshHome: home, desktop: { catalog: async () => null } });
  const projects = await adapter.discoverProjects();
  assert.deepEqual(
    projects.map((p) => ({ name: p.name, path: p.path })),
    [
      { name: 'DSH', path: dshDir },
      { name: 'Dialogue', path: notesDir },
    ]
  );

  const activeOnly = adapter.listSessions({ workspaceOnly: true });
  assert.deepEqual(activeOnly.map((s) => s.sessionId).sort(), ['sess-active', 'sess-notes']);
  assert.equal(activeOnly.find((s) => s.sessionId === 'sess-notes').projectName, 'Dialogue');

  const withArchived = adapter.listSessions({ workspaceOnly: true, includeArchived: true });
  assert.ok(withArchived.some((s) => s.sessionId === 'sess-archived' && s.archived === true));
  assert.ok(!withArchived.some((s) => s.sessionId === 'sess-orphan-test'));
});

test('keeps explicit DSH desktop/workspace.json projects even when directory was moved and labels untitled drafts cleanly', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'am-dsh-moved-'));
  const existingDir = path.join(home, 'DSH');
  const movedDir = path.join(home, 'MovedWorkspace');
  const storagesDir = path.join(home, 'storages');
  fs.mkdirSync(existingDir, { recursive: true });
  fs.mkdirSync(storagesDir, { recursive: true });
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  fs.writeFileSync(
    path.join(storagesDir, 'workspace.json'),
    JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: { workspaceIds: ['ws-1', 'ws-moved'], archivedSessionIds: [] },
      tables: {
        workspaces: {
          'ws-1': { path: existingDir, title: 'DSH', sessionIds: ['session-11111111-aaaa'] },
          'ws-moved': { path: movedDir, title: 'MovedNotes', sessionIds: ['session-22222222-bbbb'] },
        },
      },
    })
  );

  const adapter = createDeepSeekAdapter({
    dshHome: home,
    desktop: {
      catalog: async () => [
        { name: 'DSH', path: existingDir, sessionIds: ['session-11111111-aaaa'] },
        { name: 'MovedNotes', path: movedDir, sessionIds: ['session-22222222-bbbb'] },
      ],
    },
  });

  const projects = await adapter.discoverProjects();
  assert.deepEqual(
    projects.map((p) => ({ name: p.name, path: p.path, available: p.projectAvailable })),
    [
      { name: 'DSH', path: existingDir, available: true },
      { name: 'MovedNotes', path: movedDir, available: false },
    ]
  );

  const desktopSessions = await adapter.listDesktopSessions();
  assert.equal(desktopSessions.length, 2);
  assert.ok(desktopSessions.every((s) => s.title && !s.title.startsWith('session-')));
});
