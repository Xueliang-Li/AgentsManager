'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { DatabaseSync } = require('node:sqlite');
const { openDatabase } = require('../src/store/db');
const { createRepository } = require('../src/store/repository');
const { createAdapterRegistry } = require('../src/adapters/registry');
const {
  buildCodexArgs,
  resolveEffectiveSandbox,
  parseCodexJsonlEvents,
  resolveCodexInvocation,
  listConfiguredCodexMcpServers,
  createCodexAdapter,
} = require('../src/adapters/codex-adapter');
const { createAgyAdapter } = require('../src/adapters/agy-adapter');

function createFakeChildProcess({ stdoutLines = [], stderrText = '', exitCode = 0, delayMs = 5 } = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.stdinChunks = [];
  child.stdin.on('data', (chunk) => child.stdinChunks.push(chunk.toString('utf8')));
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    child.emit('close', null, 'SIGTERM');
  };

  setTimeout(() => {
    if (child.killed) return;
    for (const line of stdoutLines) {
      child.stdout.write(`${line}\n`);
    }
    child.stdout.end();
    if (stderrText) child.stderr.write(stderrText);
    child.stderr.end();
    child.emit('close', exitCode, null);
  }, delayMs);

  return child;
}

describe('codex-adapter & agy-adapter & registry', () => {
  it('queues a question in the owning Codex session and correlates the completed reply', async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'am-codex-queue-'));
    const stateFile = path.join(home, 'state_5.sqlite');
    const rollout = path.join(home, 'rollout.jsonl');
    t.after(() => fs.unlinkSync(rollout));
    t.after(() => fs.unlinkSync(stateFile));
    const sessionId = '00000000-0000-4000-8000-000000000001';
    const db = new DatabaseSync(stateFile);
    db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, archived INTEGER)');
    db.prepare('INSERT INTO threads VALUES (?, ?, 0)').run(sessionId, rollout);
    db.close();
    fs.writeFileSync(rollout, '{"type":"event_msg","payload":{"type":"task_complete","last_agent_message":"previous turn"}}\n');
    let injectConcurrentInput = false;
    const adapter = createCodexAdapter({
      codexHome: home, codexBin: 'codex.exe',
      execQueue: async (_bin, args) => {
        assert.deepEqual(args.slice(0, 4), ['queue', '--thread', sessionId, '--message']);
        assert.match(args[4], /^What model are you\?/);
        const events = [
          { type: 'event_msg', payload: { type: 'task_started', turn_id: 'other' } },
          { type: 'event_msg', payload: { type: 'user_message', message: 'Other message' } },
          { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'other', last_agent_message: 'Other reply' } },
          { type: 'event_msg', payload: { type: 'task_started', turn_id: 'ours' } },
          { type: 'turn_context', payload: { turn_id: 'ours', model: 'gpt-6.2-sol', effort: 'xhigh' } },
          { type: 'event_msg', payload: { type: 'user_message', message: args[4] } },
          ...(injectConcurrentInput ? [{ type: 'response_item', payload: { type: 'message', role: 'user',
            content: [{ type: 'input_text', text: 'Another user instruction in the same turn' }] } }] : []),
          { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'ours', last_agent_message: 'Ciallo!' } },
        ];
        fs.appendFileSync(rollout, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`);
        return { stdout: `Queued message test-queue-id for thread ${sessionId}.` };
      },
    });
    const result = await adapter.runTurn({ sessionId, prompt: 'What model are you?', useSessionQueue: true });
    assert.equal(result.status, 'succeeded');
    assert.equal(result.outputText, 'Ciallo!');
    assert.equal(result.sandbox, 'session-inherited');
    assert.equal(result.rawEvents.at(-1).model, 'gpt-6.2-sol');

    injectConcurrentInput = true;
    const ambiguous = await adapter.runTurn({ sessionId, prompt: 'What model are you?', useSessionQueue: true });
    assert.equal(ambiguous.status, 'failed');
    assert.equal(ambiguous.outputText, '');
    assert.match(ambiguous.errorMessage, /同一轮接收了多条输入/);
  });

  it('prefers the Windows app runtime path before package discovery', () => {
    const invocation = resolveCodexInvocation(null, {
      platform: 'win32',
      runtimeCliPath: process.execPath,
      desktopExeResolver: () => assert.fail('an existing app runtime path needs no discovery'),
    });
    assert.equal(invocation.command, process.execPath);
  });

  it('shows and dispatches only AGY models offered by its CLI account', async (t) => {
    const db = openDatabase(':memory:');
    t.after(() => db.close());
    const repo = createRepository(db);
    const calls = [];
    const agy = createAgyAdapter({
      repo, agyDataDir: null, agyBin: 'agy.exe', lsAddress: null, csrfToken: null,
      execCli: async (_binary, [command]) => {
        assert.equal(command, 'models');
        return { stdout: 'gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)\n' };
      },
      spawnFn: (_command, args) => {
        calls.push(args);
        return createFakeChildProcess({ stdoutLines: [JSON.stringify({
          event: 'result', result: { status: 'SUCCESS', conversation_id: 'agy-cli-1', response: '已完成' },
        })] });
      },
    });
    const info = await agy.listModels();
    assert.deepEqual(info.models.map(({ id }) => id), ['gemini-4-hydrogen-medium']);
    const unavailable = await agy.runTurn({ model: 'gemini-4-neon-high', prompt: '检查项目' });
    assert.equal(unavailable.status, 'failed');
    assert.equal(calls.length, 0);

    const first = repo.createRun({ agent: 'agy', mode: 'ask', prompt: '检查项目', status: 'running' });
    const result = await agy.runTurn({ runId: first.id, model: 'gemini-4-hydrogen-medium', prompt: first.prompt });
    assert.equal(result.status, 'succeeded');
    assert.equal(result.outputText, '已完成');
    assert.equal(result.sessionId, 'agy-cli-1');
    assert.ok(calls[0].includes('gemini-4-hydrogen-medium'));
    repo.updateRun(first.id, { sessionId: result.sessionId, status: result.status });
    assert.equal((await agy.listSessions())[0].source, 'agy_cli');

    const next = repo.createRun({ agent: 'agy', mode: 'ask', sessionId: result.sessionId, prompt: '继续', status: 'running' });
    const resumed = await agy.runTurn({ runId: next.id, sessionId: next.sessionId, model: 'gemini-4-hydrogen-medium', prompt: next.prompt });
    assert.equal(resumed.status, 'succeeded');
    assert.deepEqual(calls[1].slice(calls[1].indexOf('--conversation'), calls[1].indexOf('--conversation') + 2), ['--conversation', 'agy-cli-1']);
  });

  it('reads AGY Gemini quota from usage JSON without inheriting an unrelated 5h bucket', async () => {
    const agy = createAgyAdapter({
      agyDataDir: null, agyBin: 'agy.exe', lsAddress: null, csrfToken: null,
      execCli: async (_binary, args) => {
        assert.deepEqual(args, ['usage', '--json']);
        return { stdout: JSON.stringify({ status: 'SUCCESS', command: { data: { groups: [
          { name: 'Other Models', buckets: [{ id: '3p-5h', remaining_fraction: 1 }] },
          { name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', remaining_fraction: 0,
            reset_time: '2026-12-13T22:52:59Z' }] },
        ] } } }) };
      },
    });
    const result = await agy.getQuotaSnapshot({ settings: { fiveHourLimit: 10 } });
    assert.equal(result.source, 'agy_cli');
    assert.equal(result.fiveHour.remainingPct, null);
    assert.equal(result.weekly.remainingPct, 0);
    assert.equal(result.weekly.resetAt, '2026-12-13T22:52:59.000Z');
  });

  it('reports a denied AGY MCP call as a failure even when the CLI exits zero', async () => {
    const agy = createAgyAdapter({
      agyDataDir: null, agyBin: 'agy.exe', lsAddress: null, csrfToken: null,
      execCli: async () => ({ stdout: 'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n' }),
      spawnFn: () => createFakeChildProcess({
        stdoutLines: [JSON.stringify({ event: 'result', result: {
          status: 'SUCCESS', conversation_id: 'agy-sess', response: '',
        } })],
        stderrText: 'jetski: no output produced — a tool required the "mcp" permission that headless mode cannot prompt for, so it was auto-denied.',
      }),
    });
    const run = await agy.runTurn({ model: 'gemini-4-hydrogen-low', prompt: '调用 hub_dispatch' });
    assert.equal(run.status, 'failed');
    assert.match(run.errorMessage, /auto-denied/);
  });

  async function assertDesktopReply(model) {
    const executionId = 'test-execution';
    const prompt = 'ciallo，你是什么模型';
    let sent = false;
    const agy = createAgyAdapter({
      agyDataDir: null, agyBin: null, lsAddress: '127.0.0.1:5387', csrfToken: 'test',
      agentApiBin: 'language_server.exe', isSidecar: true,
      fetchFn: async (url) => {
        const method = url.split('/').at(-1);
        if (!model) assert.notEqual(method, 'GetAvailableModels');
        const data = {
          GetAvailableModels: { response: {
            models: { [model]: { model: 'MODEL_PLACEHOLDER_M532' } },
            agentModelSorts: [{ groups: [{ modelIds: [model] }] }],
          } },
          GetConversation: { state: { runState: 'RUN_STATE_IDLE' } },
          GetConversationMetadata: { numSteps: sent ? 3 : 1 },
          GetCascadeTrajectorySteps: { steps: [
            { plannerResponse: { response: 'Earlier reply' } },
            { userInput: { items: [{ text: prompt }] }, metadata: { executionId } },
            { status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'Ciallo！我是 Gemini 4 Neon。' },
              metadata: { executionId, generatorModel: 'MODEL_PLACEHOLDER_M532' } },
          ] },
        }[method];
        assert.ok(data, `unexpected RPC ${method}`);
        return { ok: true, json: async () => data };
      },
      spawnFn: (_bin, args) => {
        assert.deepEqual(args, ['agentapi', 'send-message', '--as-user', ...(model ? [`--model=${model}`] : []), 'desktop-session', prompt]);
        sent = true;
        return createFakeChildProcess({ stdoutLines: ['{"response":{"sendMessage":{}}}'] });
      },
    });

    const result = await agy.runTurn({ sessionId: 'desktop-session', model, prompt, requireReply: !model });
    assert.equal(result.status, 'succeeded');
    assert.equal(result.sessionId, 'desktop-session');
    assert.equal(result.outputText, 'Ciallo！我是 Gemini 4 Neon。');
    assert.equal(result.rawEvents.at(-1).model, model || null);
  }

  it('returns the new desktop reply using the requested Neon model', () => assertDesktopReply('gemini-4-neon-high'));
  it('returns the new desktop reply with the existing model for a web dispatch', () => assertDesktopReply());

  it('forces -s read-only in review mode even when caller requests workspace-write', () => {
    assert.equal(
      resolveEffectiveSandbox({ mode: 'review', sandbox: 'workspace-write' }),
      'read-only'
    );
    assert.equal(
      resolveEffectiveSandbox({ mode: 'review', sandbox: 'danger-full-access' }),
      'read-only'
    );

    const args = buildCodexArgs({
      mode: 'review',
      sandbox: 'workspace-write',
      projectPath: 'C:\\Example\\Projects\\AgentsManager',
      prompt: 'Review the implementation plan',
    });

    assert.equal(args[0], 'exec');
    const sIdx = args.indexOf('-s');
    assert.ok(sIdx > 0);
    assert.equal(args[sIdx + 1], 'read-only');
    const cIdx = args.indexOf('-C');
    assert.ok(cIdx > 0);
    assert.equal(args[cIdx + 1], 'C:\\Example\\Projects\\AgentsManager');
    assert.ok(args.includes('--json'));
    assert.equal(args[args.length - 1], 'Review the implementation plan');
  });

  it('defaults execute mode to workspace-write and sets -C projectPath', () => {
    const args = buildCodexArgs({
      mode: 'execute',
      projectPath: 'C:\\Example\\Projects\\AgentsManager',
      prompt: 'Implement Task 1',
    });

    assert.equal(args[0], 'exec');
    const sIdx = args.indexOf('-s');
    assert.equal(args[sIdx + 1], 'workspace-write');
    const cIdx = args.indexOf('-C');
    assert.equal(args[cIdx + 1], 'C:\\Example\\Projects\\AgentsManager');
  });

  it('uses exec ... resume <sessionId> when sessionId is provided and keeps -s before resume', () => {
    const args = buildCodexArgs({
      mode: 'review',
      sandbox: 'workspace-write',
      projectPath: 'C:\\Example\\Projects\\AgentsManager',
      sessionId: '00000000-0000-4000-8000-000000000002',
      prompt: 'Follow up review question',
    });

    assert.equal(args[0], 'exec');
    const sIdx = args.indexOf('-s');
    const resumeIdx = args.indexOf('resume');
    assert.ok(sIdx > 0 && resumeIdx > sIdx);
    assert.equal(args[sIdx + 1], 'read-only');
    assert.ok(args.includes('00000000-0000-4000-8000-000000000002'));
    assert.equal(args[args.length - 1], 'Follow up review question');
  });

  it('parses Codex JSONL event stream to extract final assistant message and sessionId', () => {
    const events = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thread-xyz-999' }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({
        type: 'item.completed',
        item: { id: 'item_1', type: 'reasoning', text: 'Thinking...' },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: { id: 'item_2', type: 'agent_message', text: 'First finding.' },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: { id: 'item_3', type: 'agent_message', text: 'Final review summary: approved.' },
      }),
      'non-json-warning-line',
    ];

    const parsed = parseCodexJsonlEvents(events);
    assert.equal(parsed.sessionId, 'thread-xyz-999');
    assert.equal(parsed.outputText, 'First finding.\n\nFinal review summary: approved.');
    assert.equal(parsed.rawEvents.length, 5);

    const reconnect = JSON.stringify({ type: 'error', message: 'Reconnecting... 1/5 (Selected model is at capacity.)' });
    const completed = JSON.stringify({ type: 'turn.completed' });
    assert.match(parseCodexJsonlEvents([reconnect, ...events]).errorMessage, /at capacity/);
    assert.equal(parseCodexJsonlEvents([reconnect, ...events, completed]).errorMessage, null);
    const fatal = JSON.stringify({ type: 'turn.failed', error: { message: 'Permanent failure' } });
    assert.equal(parseCodexJsonlEvents([fatal, reconnect, completed]).errorMessage, 'Permanent failure');
  });

  it('executes codex turn via spawnFn without shell, feeds stdin prompt, and streams events', async () => {
    let capturedCmd = null;
    let capturedArgs = null;
    let capturedOpts = null;
    let fakeChild = null;

    const adapter = createCodexAdapter({
      codexBin: 'codex.exe',
      spawnFn: (cmd, args, opts) => {
        capturedCmd = cmd;
        capturedArgs = args;
        capturedOpts = opts;
        fakeChild = createFakeChildProcess({
          stdoutLines: [
            JSON.stringify({ type: 'thread.started', thread_id: 'sess-live-1' }),
            JSON.stringify({
              type: 'item.completed',
              item: { id: 'm1', type: 'agent_message', text: 'All tests look good.' },
            }),
          ],
          exitCode: 0,
        });
        return fakeChild;
      },
    });

    const streamed = [];
    const result = await adapter.runTurn({
      runId: 'run_1',
      projectPath: 'C:\\Example\\Projects\\AgentsManager',
      mode: 'review',
      sandbox: 'workspace-write',
      prompt: 'Please review carefully',
      onEvent: (evt) => streamed.push(evt),
    });

    assert.equal(capturedCmd, 'codex.exe');
    assert.equal(capturedOpts.shell, false);
    assert.equal(capturedArgs[capturedArgs.indexOf('-s') + 1], 'read-only');
    assert.equal(capturedArgs[capturedArgs.length - 1], '-');
    assert.equal(fakeChild.stdinChunks.join(''), 'Please review carefully');
    assert.equal(result.status, 'succeeded');
    assert.equal(result.sessionId, 'sess-live-1');
    assert.equal(result.outputText, 'All tests look good.');
    assert.equal(result.sandbox, 'read-only');
    assert.ok(streamed.length >= 2);
  });

  it('supports agy-adapter inbox_pending queueing and completion when no CLI/service is configured', async () => {
    const db = openDatabase(':memory:');
    const repo = createRepository(db);
    try {
      const agy = createAgyAdapter({ repo, agyDataDir: null, agyBin: null, lsAddress: null, csrfToken: null });
      const run = repo.createRun({
        agent: 'agy',
        projectPath: 'C:\\Example\\Projects\\AgentsManager',
        mode: 'execute',
        sandbox: 'workspace-write',
        prompt: 'Complete task via AGY inbox',
      });

      const queued = await agy.runTurn({
        runId: run.id,
        projectPath: run.projectPath,
        mode: run.mode,
        sandbox: run.sandbox,
        prompt: run.prompt,
      });

      assert.equal(queued.status, 'inbox_pending');
      assert.equal(repo.getRun(run.id).status, 'inbox_pending');

      const completed = agy.completeInboxRun(run.id, {
        sessionId: 'agy-conv-42',
        outputText: 'Implemented and verified by AGY.',
      });

      assert.equal(completed.status, 'succeeded');
      assert.equal(completed.sessionId, 'agy-conv-42');
      assert.equal(completed.outputText, 'Implemented and verified by AGY.');

      const sessions = await agy.listSessions({ projectPath: 'C:\\Example\\Projects\\AgentsManager' });
      assert.equal(sessions.length, 1);
      assert.equal(sessions[0].sessionId, 'agy-conv-42');
    } finally {
      db.close();
    }
  });

  it('discovers AGY projects and sessions from local conversation_summaries.db and matches multi-path projects', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-agy-local-'));
    const db = openDatabase(':memory:');
    const repo = createRepository(db);
    try {
      const summaryDbPath = path.join(tmpDir, 'conversation_summaries.db');
      const sdb = new DatabaseSync(summaryDbPath);
      sdb.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT NOT NULL DEFAULT '',
          preview TEXT NOT NULL DEFAULT '',
          last_modified_time TEXT NOT NULL,
          workspace_uris TEXT NOT NULL,
          project_id TEXT NOT NULL DEFAULT '',
          parent_conversation_id TEXT NOT NULL DEFAULT ''
        );
      `);
      const ins = sdb.prepare(
        'INSERT INTO conversation_summaries (conversation_id, title, preview, last_modified_time, workspace_uris, project_id, parent_conversation_id) VALUES (?, ?, ?, ?, ?, ?, ?)'
      );
      ins.run(
        'conv-study',
        '示例讨论',
        '示例讨论',
        '2025-03-12 07:38:29+00:00',
        '["file:///c%3A/Example/Research/SampleStudy"]',
        'proj-study',
        ''
      );
      ins.run(
        'conv-agy-1',
        '示例插件任务',
        '示例插件任务',
        '2025-03-12 07:38:06+00:00',
        '["file:///c%3A/Example/Projects/Antigravity","file:///c%3A/Example/Projects/AgentsManager"]',
        'proj-agy',
        ''
      );
      ins.run(
        'conv-agy-2',
        '模型示例',
        '模型示例',
        '2025-03-12 07:22:08+00:00',
        '["file:///c%3A/Example/Alternate/Antigravity"]',
        'proj-agy',
        ''
      );
      ins.run(
        'conv-agy-archived',
        '归档示例会话',
        '归档示例会话',
        '2025-03-12 06:57:31+00:00',
        '["file:///c%3A/Example/Alternate/Antigravity"]',
        'proj-agy',
        ''
      );
      ins.run(
        'conv-meta',
        '示例说明',
        '示例说明',
        '2025-03-10 04:20:26+00:00',
        '["file:///c%3A/Example/Research/DemoLab"]',
        'proj-meta',
        ''
      );
      ins.run(
        'conv-sub',
        'Child task',
        '',
        '2025-03-12 07:39:00+00:00',
        '["file:///c%3A/Example/Research/SampleStudy"]',
        'proj-study',
        'conv-study'
      );
      sdb.close();

      // Mark conv-agy-archived as archived:true in annotations/*.pbtxt
      fs.mkdirSync(path.join(tmpDir, 'annotations'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, 'annotations', 'conv-agy-archived.pbtxt'),
        'title:"归档示例会话"\narchived:true\n',
        'utf8'
      );

      const agy = createAgyAdapter({ repo, agyDataDir: tmpDir, lsAddress: null, csrfToken: null });
      const projects = agy.discoverProjects();
      const projNames = projects.map((p) => p.name);
      assert.ok(projNames.includes('SampleStudy'));
      assert.ok(projNames.includes('Antigravity'));
      assert.ok(projNames.includes('DemoLab'));

      const allSessions = await agy.listSessions({});
      assert.equal(allSessions.length, 4);
      assert.equal(allSessions[0].title, '示例讨论');
      assert.ok(!allSessions.some((s) => s.title === '归档示例会话'));

      const withArchived = await agy.listSessions({ includeArchived: true });
      assert.equal(withArchived.length, 5);
      assert.ok(withArchived.some((s) => s.title === '归档示例会话'));

      // Filtering by Antigravity primary path matches both conv-agy-1 and conv-agy-2 via shared projectId!
      const agySessions = await agy.listSessions({ projectPath: 'C:\\Example\\Projects\\Antigravity' });
      assert.equal(agySessions.length, 2);
      assert.ok(agySessions.some((s) => s.title === '示例插件任务'));
      assert.ok(agySessions.some((s) => s.title === '模型示例'));

    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports passing model (-m) and reasoningEffort (-c model_reasoning_effort) in buildCodexArgs', () => {
    const args = buildCodexArgs({
      mode: 'ask',
      projectPath: 'C:\\Example\\Projects\\AgentsManager',
      model: 'gpt-6.2-sol',
      reasoningEffort: 'xhigh',
      prompt: 'Hello',
    });
    const mIdx = args.indexOf('-m');
    assert.ok(mIdx > 0);
    assert.equal(args[mIdx + 1], 'gpt-6.2-sol');
    const cIdx = args.indexOf('-c');
    assert.ok(cIdx > 0);
    assert.equal(args[cIdx + 1], 'model_reasoning_effort="xhigh"');

    const resumeArgs = buildCodexArgs({
      mode: 'review',
      projectPath: 'C:\\Example\\Projects\\AgentsManager',
      sessionId: 'sess-123',
      model: 'gpt-6.2-sol',
      reasoningEffort: 'high',
      prompt: 'Follow up',
    });
    assert.ok(resumeArgs.indexOf('-c') < resumeArgs.indexOf('resume'));
    assert.equal(resumeArgs[resumeArgs.indexOf('-c') + 1], 'model_reasoning_effort="high"');
  });

  it('adds lightweight feature disables and configured MCP disables in fastMode before resume', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'am-codex-fast-'));
    try {
      fs.writeFileSync(
        path.join(tmpHome, 'config.toml'),
        [
          'model = "gpt-6.2-sol"',
          '[mcp_servers.node_repl]',
          'command = "node_repl.exe"',
          '[mcp_servers.node_repl.env]',
          'FOO = "bar"',
          '[mcp_servers.my-custom_mcp]',
          'command = "custom.exe"',
        ].join('\n'),
        'utf8'
      );

      const configured = listConfiguredCodexMcpServers(tmpHome);
      assert.deepEqual(configured, ['node_repl', 'my-custom_mcp']);

      const fastArgs = buildCodexArgs({
        mode: 'ask',
        projectPath: 'C:\\Example\\Projects\\AgentsManager',
        sessionId: 'sess-fast-1',
        model: 'gpt-6.1-sol',
        reasoningEffort: 'low',
        fastMode: true,
        disableMcpServers: configured,
        prompt: 'Ciallo',
      });

      const resumeIdx = fastArgs.indexOf('resume');
      assert.ok(resumeIdx > 0);
      assert.ok(fastArgs.includes('plugins') && fastArgs.indexOf('plugins') < resumeIdx);
      assert.ok(fastArgs.includes('browser_use') && fastArgs.indexOf('browser_use') < resumeIdx);
      assert.ok(fastArgs.includes('computer_use') && fastArgs.indexOf('computer_use') < resumeIdx);
      assert.ok(fastArgs.includes('apps') && fastArgs.indexOf('apps') < resumeIdx);
      const mcpDisableIdx = fastArgs.indexOf('mcp_servers.node_repl.enabled=false');
      assert.ok(mcpDisableIdx > 0 && mcpDisableIdx < resumeIdx);
      assert.ok(fastArgs.includes('mcp_servers.my-custom_mcp.enabled=false'));

      // Verify createCodexAdapter automatically reads config.toml MCP servers in fastMode
      let capturedArgs = null;
      const adapter = createCodexAdapter({
        codexHome: tmpHome,
        codexBin: 'codex.exe',
        spawnFn: (_cmd, args) => {
          capturedArgs = args;
          return createFakeChildProcess({
            stdoutLines: [
              JSON.stringify({ type: 'thread.started', thread_id: 'sess-fast-2' }),
              JSON.stringify({
                type: 'item.completed',
                item: { id: 'm1', type: 'agent_message', text: 'Fast reply!' },
              }),
            ],
            exitCode: 0,
          });
        },
      });

      const res = await adapter.runTurn({
        runId: 'run_fast',
        projectPath: 'C:\\Example\\Projects\\AgentsManager',
        mode: 'ask',
        fastMode: true,
        prompt: 'Hi',
      });
      assert.equal(res.status, 'succeeded');
      assert.ok(capturedArgs.includes('mcp_servers.node_repl.enabled=false'));
      assert.ok(capturedArgs.includes('plugins'));
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('prefers Desktop bundled codex.exe over npm shim when desktopExeResolver returns a valid path', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-codex-bin-'));
    try {
      const fakeDesktopExe = path.join(tmpDir, 'codex.exe');
      fs.writeFileSync(fakeDesktopExe, 'stub', 'utf8');

      const resolved = resolveCodexInvocation(null, {
        platform: 'win32',
        runtimeCliPath: null,
        desktopExeResolver: () => fakeDesktopExe,
      });
      assert.equal(resolved.command, fakeDesktopExe);
      assert.deepEqual(resolved.prefixArgs, []);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('creates real AGY conversation via official ConversationService when lsAddress and csrfToken are present', async () => {
    const db = openDatabase(':memory:');
    const repo = createRepository(db);
    let capturedUrl = null;
    let capturedHeaders = null;
    let capturedBody = null;

    try {
      const agy = createAgyAdapter({
        repo,
        agyDataDir: null,
        lsAddress: '127.0.0.1:5387',
        csrfToken: 'test-csrf-token',
        fetchFn: async (url, init) => {
          capturedUrl = url;
          capturedHeaders = init.headers;
          capturedBody = JSON.parse(init.body);
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                conversation: {
                  id: 'agy-real-conv-99',
                  annotations: { title: '新建对话' },
                },
              };
            },
          };
        },
      });

      assert.equal(agy.getConnectionStatus().connected, true);
      assert.equal(agy.getConnectionStatus().mode, 'conversation_service');

      const result = await agy.runTurn({
        runId: 'run_agy_1',
        projectPath: 'C:\\Example\\Projects\\Antigravity',
        projectId: '00000000-0000-4000-8000-000000000003',
        model: 'pro',
        prompt: 'Ciallo',
      });

      assert.equal(
        capturedUrl,
        'http://127.0.0.1:5387/product.v1.ConversationService/CreateConversation'
      );
      assert.equal(capturedHeaders['Connect-Protocol-Version'], '1');
      assert.equal(capturedHeaders['x-antigravity-csrf-token'], 'test-csrf-token');
      assert.equal(capturedBody.projectId, '00000000-0000-4000-8000-000000000003');
      assert.equal(capturedBody.model, 'pro');
      assert.deepEqual(capturedBody.prompt, [{ text: 'Ciallo' }]);
      assert.equal(result.status, 'succeeded');
      assert.equal(result.sessionId, 'agy-real-conv-99');
    } finally {
      db.close();
    }
  });

  it('uses live ConversationService as authoritative list so deleted/archived chats in local DB do not reappear', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-agy-auth-'));
    const db = openDatabase(':memory:');
    const repo = createRepository(db);
    try {
      const sdb = new DatabaseSync(path.join(tmpDir, 'conversation_summaries.db'));
      sdb.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT NOT NULL DEFAULT '',
          preview TEXT NOT NULL DEFAULT '',
          last_modified_time TEXT NOT NULL,
          workspace_uris TEXT NOT NULL,
          project_id TEXT NOT NULL DEFAULT '',
          parent_conversation_id TEXT NOT NULL DEFAULT ''
        );
      `);
      const ins = sdb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)');
      ins.run('conv-live', '示例插件任务', '', '2026-12-10 08:00:00+00:00', '["file:///c%3A/Example/Projects/Antigravity"]', 'proj-agy', '');
      ins.run('conv-deleted', 'Greeting fixture', '', '2026-12-10 08:10:00+00:00', '["file:///c%3A/Example/Research/DemoLab"]', 'proj-meta', '');
      sdb.close();

      // Live service only returns conv-live (conv-deleted was deleted/archived by user)
      const agy = createAgyAdapter({
        repo,
        agyDataDir: tmpDir,
        lsAddress: '127.0.0.1:5387',
        csrfToken: 'tok',
        fetchFn: async () => ({
          ok: true,
          status: 200,
          async json() {
            return {
              conversations: [
                {
                  id: 'conv-live',
                  metadata: { projectId: 'proj-agy' },
                  annotations: { title: '示例插件任务' },
                  state: { updateTime: '2026-12-10T08:00:00Z' },
                },
              ],
            };
          },
        }),
      });

      const list = await agy.listSessions({});
      assert.equal(list.length, 1);
      assert.equal(list[0].sessionId, 'conv-live');
      assert.ok(!list.some((s) => s.title === 'Greeting fixture'));

      // Offline fallback also ignores deleted conversations whose conversations/<id>.db no longer exists
      fs.mkdirSync(path.join(tmpDir, 'conversations'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'conversations', 'conv-live.db'), 'ok');
      const offlineAgy = createAgyAdapter({ repo, agyDataDir: tmpDir, lsAddress: null, csrfToken: null });
      const offlineList = await offlineAgy.listSessions({});
      assert.equal(offlineList.length, 1);
      assert.equal(offlineList[0].sessionId, 'conv-live');
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('continues an existing AGY conversation via official agentapi send-message with graceful fallback from --as-user', async () => {
    const db = openDatabase(':memory:');
    const repo = createRepository(db);
    const spawnCalls = [];
    try {
      const agy = createAgyAdapter({
        repo,
        agyDataDir: null,
        lsAddress: '127.0.0.1:5387',
        csrfToken: 'tok',
        agentApiBin: 'language_server.exe',
        spawnFn: (cmd, args, opts) => {
          spawnCalls.push({ cmd, args, opts });
          if (args.includes('--as-user')) {
            return createFakeChildProcess({
              stderrText: '--as-user is only available to sidecars',
              exitCode: 1,
            });
          }
          return createFakeChildProcess({
            stdoutLines: ['Message sent to conv-existing-1'],
            exitCode: 0,
          });
        },
      });

      const result = await agy.runTurn({
        runId: 'run_resume_agy',
        projectPath: 'C:\\Example\\Projects\\Antigravity',
        sessionId: 'conv-existing-1',
        model: 'pro',
        prompt: '继续讨论这个模块',
      });

      assert.equal(spawnCalls.length, 2);
      assert.equal(spawnCalls[0].cmd, 'language_server.exe');
      assert.equal(spawnCalls[0].opts.shell, false);
      assert.deepEqual(spawnCalls[0].args, [
        'agentapi',
        'send-message',
        '--as-user',
        '--model=pro',
        'conv-existing-1',
        '继续讨论这个模块',
      ]);
      assert.deepEqual(spawnCalls[1].args, [
        'agentapi',
        'send-message',
        '--title=AgentsManager',
        'conv-existing-1',
        '继续讨论这个模块',
      ]);
      assert.equal(result.status, 'succeeded');
      assert.equal(result.sessionId, 'conv-existing-1');
    } finally {
      db.close();
    }
  });

  it('caches --as-user unavailability after sidecar rejection so subsequent AGY resumes spawn agentapi only once', async () => {
    const db = openDatabase(':memory:');
    const repo = createRepository(db);
    const spawnCalls = [];
    try {
      const agy = createAgyAdapter({
        repo,
        agyDataDir: null,
        lsAddress: '127.0.0.1:5387',
        csrfToken: 'tok',
        agentApiBin: 'language_server.exe',
        spawnFn: (cmd, args) => {
          spawnCalls.push({ cmd, args });
          if (args.includes('--as-user')) {
            return createFakeChildProcess({
              stderrText: '--as-user is only available to sidecars',
              exitCode: 1,
            });
          }
          return createFakeChildProcess({
            stdoutLines: ['{"response":{"sendMessage":{"recipientId":"conv-existing-1"}}}'],
            exitCode: 0,
          });
        },
      });

      assert.equal(agy.getConnectionStatus().asUserSupported, null);

      const first = await agy.runTurn({
        runId: 'run_resume_1',
        sessionId: 'conv-existing-1',
        model: 'pro',
        prompt: '第一条消息',
      });
      assert.equal(first.status, 'succeeded');
      assert.equal(spawnCalls.length, 2);
      assert.equal(agy.getConnectionStatus().asUserSupported, false);
      assert.match(first.outputText, /Sidecar|原模型/);

      const second = await agy.runTurn({
        runId: 'run_resume_2',
        sessionId: 'conv-existing-1',
        model: 'flash',
        prompt: '第二条消息',
      });
      assert.equal(second.status, 'succeeded');
      // Must skip --as-user on subsequent turns (2 + 1 = 3 total spawns, not 4)
      assert.equal(spawnCalls.length, 3);
      assert.ok(!spawnCalls[2].args.includes('--as-user'));
      assert.match(second.outputText, /Sidecar|原模型/);
    } finally {
      db.close();
    }
  });

  it('reports sidecar --as-user capability when sidecar send-message succeeds on first try', async () => {
    const db = openDatabase(':memory:');
    const repo = createRepository(db);
    const spawnCalls = [];
    try {
      const agy = createAgyAdapter({
        repo,
        agyDataDir: null,
        lsAddress: '127.0.0.1:5387',
        csrfToken: 'tok',
        agentApiBin: 'language_server.exe',
        isSidecar: true,
        spawnFn: (cmd, args) => {
          spawnCalls.push({ cmd, args });
          return createFakeChildProcess({
            stdoutLines: ['{"ok":true}'],
            exitCode: 0,
          });
        },
      });

      assert.equal(agy.getConnectionStatus().isSidecar, true);

      const res = await agy.runTurn({
        runId: 'run_sidecar_1',
        sessionId: 'conv-existing-2',
        model: 'pro',
        prompt: '你好',
      });

      assert.equal(res.status, 'succeeded');
      assert.equal(spawnCalls.length, 1);
      assert.ok(spawnCalls[0].args.includes('--as-user'));
      assert.ok(spawnCalls[0].args.includes('--model=pro'));
      assert.equal(agy.getConnectionStatus().asUserSupported, true);
    } finally {
      db.close();
    }
  });

  it('automatically falls back to codex session queue when resume hits an active writer lock', async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'am-codex-lock-'));
    const stateFile = path.join(home, 'state_5.sqlite');
    const rollout = path.join(home, 'rollout.jsonl');
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const sessionId = '00000000-0000-4000-8000-0000000000a1';
    const db = new DatabaseSync(stateFile);
    db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, archived INTEGER)');
    db.prepare('INSERT INTO threads VALUES (?, ?, 0)').run(sessionId, rollout);
    db.close();
    fs.writeFileSync(rollout, '{"type":"event_msg","payload":{"type":"task_complete","last_agent_message":"old"}}\n');

    const events = [];
    let queueCalls = 0;
    const adapter = createCodexAdapter({
      codexHome: home,
      codexBin: 'codex.exe',
      spawnFn: () =>
        createFakeChildProcess({
          exitCode: 1,
          stderrText: `2026-12-14T07:20:00Z ERROR codex_core::session: thread-store conflict: thread ${sessionId} already has an active writer (code -32600)`,
        }),
      execQueue: async (_bin, args) => {
        queueCalls += 1;
        assert.deepEqual(args.slice(0, 4), ['queue', '--thread', sessionId, '--message']);
        const replyEvents = [
          { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-lock-1' } },
          { type: 'turn_context', payload: { turn_id: 'turn-lock-1', model: 'gpt-6.3-astra', effort: 'high' } },
          { type: 'event_msg', payload: { type: 'user_message', message: args[4] } },
          { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-lock-1', last_agent_message: 'Auto-queued reply!' } },
        ];
        fs.appendFileSync(rollout, `${replyEvents.map((e) => JSON.stringify(e)).join('\n')}\n`);
        return { stdout: `Queued message lock-fallback for thread ${sessionId}.` };
      },
    });

    const result = await adapter.runTurn({
      runId: 'run_lock_test_1',
      sessionId,
      mode: 'ask',
      model: 'gpt-6.3-astra',
      prompt: '继续讨论方案',
      onEvent: (evt) => events.push(evt),
    });

    assert.equal(queueCalls, 1);
    assert.equal(result.status, 'succeeded');
    assert.equal(result.outputText, 'Auto-queued reply!');
    assert.equal(result.sandbox, 'session-inherited');
    assert.equal(result.delivery, 'codex_session_queue');
    assert.equal(result.lockFallback, true);
    assert.ok(events.some((e) => e.type === 'codex_queue_fallback'));
  });

  it('refuses auto-queue fallback on session lock in review mode and explains clearly in Chinese', async () => {
    const sessionId = '00000000-0000-4000-8000-0000000000a2';
    const adapter = createCodexAdapter({
      codexBin: 'codex.exe',
      spawnFn: () =>
        createFakeChildProcess({
          exitCode: 1,
          stderrText: `thread-store conflict: thread ${sessionId} already has an active writer (code -32600)`,
        }),
      execQueue: async () => {
        assert.fail('review mode must not auto-queue onto a write-enabled desktop session');
      },
    });

    const result = await adapter.runTurn({
      runId: 'run_lock_review_1',
      sessionId,
      mode: 'review',
      prompt: '只读审阅代码',
    });

    assert.equal(result.status, 'failed');
    assert.equal(result.errorCode, 'CODEX_SESSION_LOCKED');
    assert.match(result.errorMessage, /会话锁/);
    assert.match(result.errorMessage, /只读审阅/);
  });

  it('excludes projectless AGY headless conversations when configured projects exist unless includeUnassigned is true', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'am-agy-sync-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const agyDataDir = path.join(root, 'antigravity');
    const projectsDir = path.join(root, 'config', 'projects');
    fs.mkdirSync(agyDataDir, { recursive: true });
    fs.mkdirSync(projectsDir, { recursive: true });
    fs.writeFileSync(
      path.join(projectsDir, 'proj-1.json'),
      JSON.stringify({
        id: 'agy-proj-1',
        name: 'Antigravity',
        projectResources: { resources: [{ folderUri: 'file:///C:/Example/Projects/Antigravity' }] },
      })
    );

    const agy = createAgyAdapter({
      agyDataDir,
      lsAddress: '127.0.0.1:5387',
      csrfToken: 'tok',
      fetchFn: async () => ({
        ok: true,
        json: async () => ({
          conversations: [
            {
              id: 'conv-real-1',
              metadata: { projectId: 'agy-proj-1', createTime: '2026-12-14T06:00:00Z' },
              annotations: { title: '扩展/插件' },
              state: { updateTime: '2026-12-14T06:10:00Z' },
            },
            {
              id: 'conv-headless-noise',
              metadata: { createTime: '2026-12-14T06:05:00Z' },
              annotations: { title: 'AM_FINAL_AGY_OK' },
              state: { updateTime: '2026-12-14T06:15:00Z' },
            },
          ],
        }),
      }),
    });

    const synced = await agy.listSessions();
    assert.deepEqual(synced.map((s) => s.sessionId), ['conv-real-1']);

    const withUnassigned = await agy.listSessions({ includeUnassigned: true });
    assert.equal(withUnassigned.length, 2);
  });

  it('does not inject stale agy_cli SQLite runs into AGY sessions when live ConversationService is authoritative', async (t) => {
    const db = openDatabase(':memory:');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'am-agy-live-only-'));
    t.after(() => {
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    });
    const repo = createRepository(db);
    const agyDataDir = path.join(root, 'antigravity');
    const projectsDir = path.join(root, 'config', 'projects');
    fs.mkdirSync(agyDataDir, { recursive: true });
    fs.mkdirSync(projectsDir, { recursive: true });
    fs.writeFileSync(
      path.join(projectsDir, 'proj-1.json'),
      JSON.stringify({
        id: 'agy-proj-1',
        name: 'Antigravity',
        projectResources: {
          resources: [
            { folderUri: 'file:///C:/Example/Projects/Antigravity' },
            { folderUri: 'file:///C:/Example/Projects/AgentsManager' },
          ],
        },
      })
    );

    // Simulate a previous agy_cli smoke test stored in AgentsManager SQLite runs
    repo.createRun({
      agent: 'agy',
      projectPath: 'C:\\Example\\Projects\\AgentsManager',
      sessionId: 'stale-cli-smoke-1',
      mode: 'ask',
      prompt: 'Harmless AgentsManager collaboration test',
      status: 'succeeded',
      meta: { delivery: 'agy_cli' },
    });

    const agy = createAgyAdapter({
      repo,
      agyDataDir,
      lsAddress: '127.0.0.1:5387',
      csrfToken: 'tok',
      fetchFn: async () => ({
        ok: true,
        json: async () => ({
          conversations: [
            {
              id: 'conv-live-1',
              metadata: { projectId: 'agy-proj-1', createTime: '2026-12-14T06:00:00Z' },
              annotations: { title: '扩展/插件' },
              state: { updateTime: '2026-12-14T06:10:00Z' },
            },
          ],
        }),
      }),
    });

    const synced = await agy.listSessions();
    assert.deepEqual(synced.map((s) => s.sessionId), ['conv-live-1']);

    const withUnassigned = await agy.listSessions({ includeUnassigned: true });
    assert.ok(withUnassigned.some((s) => s.sessionId === 'stale-cli-smoke-1'));
  });

  it('registers and resolves pluggable adapters via registry', () => {
    const registry = createAdapterRegistry();
    registry.register({ id: 'codex', displayName: 'Codex CLI' });
    registry.register({ id: 'agy', displayName: 'Antigravity (AGY)' });

    assert.equal(registry.has('codex'), true);
    assert.equal(registry.get('agy').displayName, 'Antigravity (AGY)');
    assert.equal(registry.list().length, 2);
    assert.throws(() => registry.require('claude-code'), /Unknown agent adapter/);
  });
});
