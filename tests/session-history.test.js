'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { zstdCompressSync } = require('node:zlib');
const {
  readCodexSessionHistory,
  readAgySessionHistory,
  readDeepSeekSessionHistory,
} = require('../src/adapters/session-history');

function writeJsonl(filePath, items) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    `${items.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join('\n')}\n`,
    'utf8'
  );
}

describe('session-history read-only parsers', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-history-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('reads Codex rollout JSONL history, tracks model/effort, deduplicates task_complete, and cleans queue tags', () => {
    const codexHome = path.join(tmpDir, 'codex-home');
    const rolloutPath = path.join(codexHome, 'sessions', '2026', '12', '14', 'rollout-1.jsonl');
    fs.mkdirSync(path.dirname(rolloutPath), { recursive: true });

    const sdb = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
    sdb.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, archived INTEGER)');
    sdb.prepare('INSERT INTO threads VALUES (?, ?, 0)').run('sess-codex-1', rolloutPath);
    sdb.close();

    writeJsonl(rolloutPath, [
      { timestamp: '2026-12-14T08:00:00Z', type: 'turn_context', payload: { turn_id: 't1', model: 'gpt-6.3-astra', effort: 'high' } },
      { timestamp: '2026-12-14T08:00:01Z', type: 'event_msg', payload: { type: 'user_message', message: '帮我检查构建脚本\n\n[AgentsManager 请求编号 run_abc123]' } },
      { timestamp: '2026-12-14T08:00:10Z', type: 'event_msg', payload: { type: 'agent_message', message: '已检查完毕，构建脚本正常。' } },
      { timestamp: '2026-12-14T08:00:11Z', type: 'event_msg', payload: { type: 'task_complete', last_agent_message: '已检查完毕，构建脚本正常。' } },
      { timestamp: '2026-12-14T08:05:00Z', type: 'event_msg', payload: { type: 'user_message', message: '再跑一次单测' } },
      { timestamp: '2026-12-14T08:05:20Z', type: 'event_msg', payload: { type: 'task_complete', last_agent_message: '全部单测通过！' } },
    ]);

    const history = readCodexSessionHistory({ codexHome, sessionId: 'sess-codex-1', limit: 20 });
    assert.equal(history.source, 'codex_rollout');
    assert.equal(history.truncated, false);
    assert.equal(history.messages.length, 4);
    assert.equal(history.messages[0].role, 'user');
    assert.equal(history.messages[0].content, '帮我检查构建脚本');
    assert.equal(history.messages[1].role, 'assistant');
    assert.equal(history.messages[1].content, '已检查完毕，构建脚本正常。');
    assert.equal(history.messages[1].model, 'gpt-6.3-astra');
    assert.equal(history.messages[1].effort, 'high');
    assert.equal(history.messages[3].role, 'assistant');
    assert.equal(history.messages[3].content, '全部单测通过！');
  });

  it('reads Codex response_item user messages while skipping environment_context XML blocks', () => {
    const codexHome = path.join(tmpDir, 'codex-resp-item');
    const rolloutPath = path.join(codexHome, 'sessions', '2026', '12', '14', 'rollout-2.jsonl');
    fs.mkdirSync(path.dirname(rolloutPath), { recursive: true });

    const sdb = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
    sdb.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, archived INTEGER)');
    sdb.prepare('INSERT INTO threads VALUES (?, ?, 0)').run('sess-codex-2', rolloutPath);
    sdb.close();

    writeJsonl(rolloutPath, [
      { timestamp: '2026-12-14T08:57:52Z', type: 'turn_context', payload: { turn_id: 't2', model: 'gpt-6.3-astra', effort: 'high' } },
      {
        timestamp: '2026-12-14T08:57:52Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: '<environment_context>\n  <cwd>C:\\Example\\Workspace</cwd>\n</environment_context>' },
            { type: 'input_text', text: 'Ciallo\n\n[AgentsManager 请求编号 run_cce5400fc981]' },
          ],
        },
      },
      { timestamp: '2026-12-14T08:57:58Z', type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'Ciallo～(∠・ω< )⌒★' } },
    ]);

    const history = readCodexSessionHistory({ codexHome, sessionId: 'sess-codex-2', limit: 20 });
    assert.equal(history.messages.length, 2);
    assert.equal(history.messages[0].role, 'user');
    assert.equal(history.messages[0].content, 'Ciallo');
    assert.equal(history.messages[1].role, 'assistant');
    assert.equal(history.messages[1].content, 'Ciallo～(∠・ω< )⌒★');
  });

  it('reads AGY transcript.jsonl history, unwraps USER_REQUEST tags, and skips empty planner steps', () => {
    const agyDataDir = path.join(tmpDir, 'agy-data');
    const sessionId = 'conv-agy-123';
    const transcriptPath = path.join(agyDataDir, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl');

    writeJsonl(transcriptPath, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-14T07:00:00Z',
        content: '<USER_REQUEST>\n实现会话历史同步\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-14T07:00:05Z',
        model: 'gemini-4-neon-xhigh',
        thinking: 'Only thinking, no user-facing response yet',
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-14T07:00:20Z',
        model: 'gemini-4-neon-xhigh',
        content: '已完成会话历史同步接口设计。',
      },
      {
        step_index: 3,
        source: 'SYSTEM',
        type: 'GENERIC',
        created_at: '2026-12-14T07:00:25Z',
        content: 'OK',
      },
    ]);

    const history = readAgySessionHistory({ agyDataDir, sessionId, limit: 20 });
    assert.equal(history.source, 'agy_transcript');
    assert.equal(history.messages.length, 2);
    assert.equal(history.messages[0].role, 'user');
    assert.equal(history.messages[0].content, '实现会话历史同步');
    assert.equal(history.messages[1].role, 'assistant');
    assert.equal(history.messages[1].content, '已完成会话历史同步接口设计。');
    assert.equal(history.messages[1].model, 'gemini-4-neon-xhigh');

    // Path traversal guard
    const invalid = readAgySessionHistory({ agyDataDir, sessionId: '../escape' });
    assert.deepEqual(invalid.messages, []);
  });

  it('reads DeepSeek multi-frame zstd session logs and extracts user and assistant text without reasoning noise', () => {
    const dshHome = path.join(tmpDir, 'dsh-home');
    const sessionId = 'session-dsh-multi-1';
    const sessionFile = path.join(
      dshHome,
      'sessions',
      '--D-Demo--',
      encodeURIComponent(sessionId),
      'session.v4.jsonl.zstd'
    );
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });

    // Multi-frame concatenated zstd (just like real DSH!)
    const frames = [
      JSON.stringify({ type: 'session', version: 4, id: sessionId, createdAt: 1797000000000 }),
      JSON.stringify({ type: 'request/header', time: 1797000001000, data: { header: { config: { model: 'deepseek-v4-pro' } } } }),
      JSON.stringify({
        type: 'user/message',
        seq: 1,
        time: 1797000002000,
        data: { role: 'user', content: [{ type: 'text', text: '帮我分析性能瓶颈' }] },
      }),
      JSON.stringify({
        type: 'assistant/message',
        seq: 2,
        time: 1797000005000,
        data: {
          message: {
            role: 'assistant',
            content: [
              { type: 'reasoning', text: 'internal chain of thought...' },
              { type: 'text', text: '主要瓶颈在序列化开销，建议改为流式解析。' },
            ],
          },
        },
      }),
    ].map((line) => zstdCompressSync(Buffer.from(`${line}\n`, 'utf8')));

    fs.writeFileSync(sessionFile, Buffer.concat(frames));

    const history = readDeepSeekSessionHistory({ dshHome, sessionId, limit: 20 });
    assert.equal(history.source, 'dsh_transcript');
    assert.equal(history.messages.length, 2);
    assert.equal(history.messages[0].role, 'user');
    assert.equal(history.messages[0].content, '帮我分析性能瓶颈');
    assert.equal(history.messages[1].role, 'assistant');
    assert.equal(history.messages[1].content, '主要瓶颈在序列化开销，建议改为流式解析。');
    assert.equal(history.messages[1].model, 'deepseek-v4-pro');
  });
});
