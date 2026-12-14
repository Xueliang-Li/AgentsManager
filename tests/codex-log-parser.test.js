'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const {
  parseCodexSessionFile,
  scanCodexSessions,
  loadCodexCatalog,
  listCodexModels,
} = require('../src/quota/codex-log-parser');

function writeJsonl(filePath, lines) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const text = lines
    .map((line) => (typeof line === 'string' ? line : JSON.stringify(line)))
    .join('\n');
  fs.writeFileSync(filePath, `${text}\n`, 'utf8');
}

describe('codex-log-parser', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-manager-codex-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses session_meta, user title, turn timestamps, and latest rate_limits', () => {
    const filePath = path.join(
      tmpDir,
      '2026',
      '12',
      '10',
      'rollout-2026-12-10T14-06-20-sess-aaa.jsonl'
    );

    writeJsonl(filePath, [
      {
        timestamp: '2026-12-10T06:06:20.000Z',
        type: 'session_meta',
        payload: {
          id: 'sess-aaa',
          session_id: 'sess-aaa',
          cwd: 'C:\\Example\\Projects\\AgentsManager',
          originator: 'Codex Desktop',
          source: 'vscode',
        },
      },
      '{malformed-json-line',
      {
        timestamp: '2026-12-10T06:06:21.000Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'turn-1' },
      },
      {
        timestamp: '2026-12-10T06:06:22.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: '<AGENTS>system</AGENTS>' }],
        },
      },
      {
        timestamp: '2026-12-10T06:06:23.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: '<environment_context>win</environment_context>' },
            { type: 'input_text', text: 'Implement AgentsManager quota dashboard' },
          ],
        },
      },
      {
        timestamp: '2026-12-10T06:10:00.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          rate_limits: {
            limit_id: 'codex',
            primary: { used_percent: 20, window_minutes: 300, resets_at: 1796900782 },
            secondary: { used_percent: 65, window_minutes: 10080, resets_at: 1796900712 },
            plan_type: 'team',
          },
        },
      },
      {
        timestamp: '2026-12-10T06:35:00.000Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'turn-2' },
      },
      {
        timestamp: '2026-12-10T06:36:00.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          rate_limits: {
            limit_id: 'codex',
            primary: { used_percent: 23, window_minutes: 300, resets_at: 1796900782 },
            secondary: { used_percent: 81, window_minutes: 10080, resets_at: 1796900712 },
            plan_type: 'team',
          },
        },
      },
    ]);

    const parsed = parseCodexSessionFile(filePath);
    assert.equal(parsed.sessionId, 'sess-aaa');
    assert.equal(parsed.projectPath, 'C:\\Example\\Projects\\AgentsManager');
    assert.equal(parsed.title, 'Implement AgentsManager quota dashboard');
    assert.equal(parsed.isSubagent, false);
    assert.equal(parsed.turnTimestamps.length, 2);
    assert.equal(parsed.rateLimits.primary.usedPercent, 23);
    assert.equal(parsed.rateLimits.primary.remainingPct, 77);
    assert.equal(parsed.rateLimits.secondary.usedPercent, 81);
    assert.equal(parsed.rateLimits.secondary.remainingPct, 19);
    assert.equal(parsed.rateLimits.planType, 'team');
    assert.equal(parsed.rateLimits.primary.resetAt, new Date(1796900782 * 1000).toISOString());
  });

  it('handles sessions without rate_limits and marks subagent logs cleanly', () => {
    const filePath = path.join(tmpDir, 'rollout-subagent.jsonl');
    writeJsonl(filePath, [
      {
        timestamp: '2026-12-10T06:00:00.000Z',
        type: 'session_meta',
        payload: {
          id: 'sub-1',
          session_id: 'parent-1',
          cwd: 'C:\\Example\\Projects\\AgentsManager',
          source: { subagent: { other: 'guardian' } },
        },
      },
    ]);

    const parsed = parseCodexSessionFile(filePath);
    assert.equal(parsed.sessionId, 'sub-1');
    assert.equal(parsed.isSubagent, true);
    assert.equal(parsed.rateLimits, null);
    assert.deepEqual(parsed.turnTimestamps, []);
  });

  it('scans nested session directories, computes rolling 5h/7d counts, and filters by project', () => {
    const now = Date.parse('2026-12-10T07:00:00.000Z');

    writeJsonl(path.join(tmpDir, '2026', '12', '10', 'rollout-a.jsonl'), [
      {
        timestamp: '2026-12-10T06:00:00.000Z',
        type: 'session_meta',
        payload: { id: 'sess-a', cwd: 'D:\\Projects\\Alpha', source: 'vscode' },
      },
      {
        timestamp: '2026-12-10T06:15:00.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: 'Build alpha feature' },
      },
      {
        timestamp: '2026-12-10T06:40:00.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          rate_limits: {
            limit_id: 'codex',
            primary: { used_percent: 88, window_minutes: 300, resets_at: Math.floor((now + 3600000) / 1000) },
            secondary: { used_percent: 40, window_minutes: 10080, resets_at: Math.floor((now + 86400000) / 1000) },
          },
        },
      },
    ]);

    writeJsonl(path.join(tmpDir, '2026', '12', '07', 'rollout-b.jsonl'), [
      {
        timestamp: '2026-12-07T06:00:00.000Z',
        type: 'session_meta',
        payload: { id: 'sess-b', cwd: 'D:\\Projects\\Beta', source: 'cli' },
      },
      {
        timestamp: '2026-12-07T06:10:00.000Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'old-turn-1' },
      },
      {
        timestamp: '2026-12-07T06:20:00.000Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'old-turn-2' },
      },
    ]);

    writeJsonl(path.join(tmpDir, '2026', '12', '10', 'rollout-sub.jsonl'), [
      {
        timestamp: '2026-12-10T06:50:00.000Z',
        type: 'session_meta',
        payload: { id: 'sess-sub', cwd: 'D:\\Projects\\Alpha', source: { subagent: { other: 'guardian' } } },
      },
    ]);

    const result = scanCodexSessions(tmpDir, { now, disableCache: true });
    assert.equal(result.sessions.length, 2);
    assert.equal(result.rollingCounts.fiveHour, 1);
    assert.equal(result.rollingCounts.weekly, 3);
    assert.equal(result.latestRateLimits.primary.usedPercent, 88);
    assert.equal(result.discoveredProjects.length, 2);

    const alphaOnly = scanCodexSessions(tmpDir, {
      now,
      projectPath: 'd:\\projects\\alpha\\',
      disableCache: true,
    });
    assert.equal(alphaOnly.sessions.length, 1);
    assert.equal(alphaOnly.sessions[0].sessionId, 'sess-a');
  });

  it('uses head+tail slicing safely when file exceeds maxFullReadBytes', () => {
    const filePath = path.join(tmpDir, 'large.jsonl');
    const lines = [
      JSON.stringify({
        timestamp: '2026-12-10T05:00:00.000Z',
        type: 'session_meta',
        payload: { id: 'sess-large', cwd: 'D:\\Projects\\Huge', source: 'vscode' },
      }),
      JSON.stringify({
        timestamp: '2026-12-10T05:01:00.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: 'Huge session title' },
      }),
    ];
    const padding = 'x'.repeat(2000);
    for (let i = 0; i < 30; i += 1) {
      lines.push(JSON.stringify({ timestamp: '2026-12-10T05:10:00.000Z', type: 'world_state', payload: padding }));
    }
    lines.push(
      JSON.stringify({
        timestamp: '2026-12-10T06:55:00.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          rate_limits: {
            limit_id: 'codex',
            primary: { used_percent: 55, window_minutes: 300, resets_at: 1796900782 },
            secondary: { used_percent: 70, window_minutes: 10080, resets_at: 1796900712 },
          },
        },
      })
    );
    writeJsonl(filePath, lines);

    const parsed = parseCodexSessionFile(filePath, {
      maxFullReadBytes: 4096,
      headBytes: 2048,
      tailBytes: 2048,
    });

    assert.equal(parsed.sessionId, 'sess-large');
    assert.equal(parsed.title, 'Huge session title');
    assert.equal(parsed.rateLimits.primary.usedPercent, 55);
    assert.equal(parsed.rateLimits.secondary.usedPercent, 70);
  });

  it('applies renamed thread_name from session_index.jsonl and lists visible models from models_cache.json + config.toml', () => {
    const codexHome = path.join(tmpDir, 'codex-home');
    const sessionsDir = path.join(codexHome, 'sessions');

    writeJsonl(path.join(sessionsDir, '2026', '12', '10', 'rollout-renamed.jsonl'), [
      {
        timestamp: '2026-12-10T06:00:00.000Z',
        type: 'session_meta',
        payload: { id: 'sess-renamed', cwd: 'C:\\Example\\Research\\SampleStudy', source: 'vscode' },
      },
      {
        timestamp: '2026-12-10T06:01:00.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: 'A very long raw initial prompt text...' },
      },
    ]);

    writeJsonl(path.join(codexHome, 'session_index.jsonl'), [
      { id: 'sess-renamed', thread_name: '旧名称', updated_at: '2026-12-10T06:02:00.000Z' },
      { id: 'sess-renamed', thread_name: '示例讨论', updated_at: '2026-12-10T06:05:00.000Z' },
    ]);

    fs.writeFileSync(
      path.join(codexHome, 'config.toml'),
      'model = "gpt-6.2-sol"\nmodel_reasoning_effort = "xhigh"\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(codexHome, 'models_cache.json'),
      JSON.stringify({
        models: [
          {
            slug: 'gpt-6.2-sol',
            display_name: 'GPT-6.2-Sol',
            visibility: 'list',
            default_reasoning_level: 'medium',
            supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }],
          },
          {
            slug: 'gpt-6.2-astra',
            display_name: 'GPT-6.2-Astra',
            visibility: 'list',
            default_reasoning_level: 'low',
            supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
          },
          { slug: 'gpt-hidden', display_name: 'Hidden', visibility: 'hide' },
        ],
      }),
      'utf8'
    );

    const scan = scanCodexSessions(sessionsDir, { disableCache: true });
    assert.equal(scan.sessions.length, 1);
    assert.equal(scan.sessions[0].title, '示例讨论');

    const modelInfo = listCodexModels(codexHome);
    assert.equal(modelInfo.defaultModel, 'gpt-6.2-sol');
    assert.equal(modelInfo.defaultReasoning, 'xhigh');
    assert.equal(modelInfo.models.length, 2);
    assert.equal(modelInfo.models[0].id, 'gpt-6.2-sol');
    assert.deepEqual(modelInfo.models[0].reasoningLevels, ['low', 'medium', 'high', 'xhigh']);
  });

  it('loadCodexCatalog matches active Codex sidebar projects and excludes archived, subagent, and projectless threads', () => {
    const codexHome = path.join(tmpDir, 'codex-catalog');
    fs.mkdirSync(codexHome, { recursive: true });

    const sdb = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
    sdb.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, position INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
      CREATE TABLE project_roots (project_id TEXT NOT NULL, position INTEGER NOT NULL, path TEXT NOT NULL);
      CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, title TEXT, cwd TEXT, source TEXT, archived INTEGER DEFAULT 0, updated_at INTEGER, model TEXT, reasoning_effort TEXT);
    `);
    sdb.prepare('INSERT INTO projects VALUES (?, ?, ?, ?)').run('p-meta', 'DemoLab', 0, 1796880000000);
    sdb.prepare('INSERT INTO projects VALUES (?, ?, ?, ?)').run('p-other', '其他', 1, 1796880000000);
    sdb.prepare('INSERT INTO project_roots VALUES (?, ?, ?)').run('p-meta', 0, 'C:\\Example\\Research\\DemoLab');
    sdb.prepare('INSERT INTO project_roots VALUES (?, ?, ?)').run('p-meta', 1, 'C:\\Example\\Research\\Notes\\Sample Experiment');
    sdb.prepare('INSERT INTO project_roots VALUES (?, ?, ?)').run('p-other', 0, 'C:\\Example\\Projects\\Codex');

    const insThread = sdb.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    insThread.run('t-meta-1', '演示数据计算', 'raw', '\\\\?\\C:\\Example\\Research\\Notes\\Sample Experiment', 'vscode', 0, 1796880010, 'gpt-6.2-sol', 'xhigh');
    insThread.run('t-meta-arch', '归档演示任务', 'raw', '\\\\?\\C:\\Example\\Research\\DemoLab', 'vscode', 1, 1796880020, 'gpt-6.2-sol', 'xhigh');
    insThread.run('t-other-1', '生成示例动画页', 'raw', '\\\\?\\C:\\Example\\Alternate\\Codex', 'vscode', 0, 1796880030, 'gpt-6.2-sol', 'xhigh');
    insThread.run('t-guard', 'Guardian review', 'raw', '\\\\?\\C:\\Example\\Research\\DemoLab', '{"subagent":{"other":"guardian"}}', 0, 1796880040, 'codex-auto-review', 'medium');
    insThread.run('t-projless', '无项目历史', 'raw', '\\\\?\\C:\\Example\\Research\\DemoLab', 'vscode', 0, 1796880050, 'gpt-6.2-sol', 'xhigh');
    insThread.run('t-exec-cli', 'AM_SMOKE_TEST', 'raw', '\\\\?\\C:\\Example\\Projects\\Codex', 'exec', 0, 1796880060, 'gpt-6.2-sol', 'low');
    sdb.close();

    const gdb = new DatabaseSync(path.join(codexHome, '.codex-global-state.sqlite'));
    gdb.exec('CREATE TABLE settings (scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (scope, key))');
    const insSet = gdb.prepare('INSERT INTO settings VALUES (?, ?, ?)');
    insSet.run('global', 'local-projects', JSON.stringify({
      'local-meta': { id: 'local-meta', name: 'DemoLab', rootPaths: ['C:\\Example\\Research\\DemoLab', 'C:\\Example\\Research\\Notes\\Sample Experiment'], updatedAt: 1796880000000 },
      'local-other': { id: 'local-other', name: '其他', rootPaths: ['C:\\Example\\Projects\\Codex'], updatedAt: 1796880000000 },
    }));
    insSet.run('global', 'thread-project-assignments', JSON.stringify({
      't-other-1': { projectKind: 'local', projectId: 'local-other' },
      't-meta-1': { projectKind: 'local', projectId: 'local-meta' },
    }));
    insSet.run('global', 'projectless-thread-ids', JSON.stringify(['t-projless']));
    gdb.close();

    const catalog = loadCodexCatalog(codexHome);
    assert.deepEqual(catalog.projects.map((p) => p.name), ['DemoLab', '其他']);
    assert.equal(catalog.sessions.length, 2);
    assert.deepEqual(catalog.sessions.map((s) => s.title).sort(), ['演示数据计算', '生成示例动画页']);

    const otherSessions = catalog.sessions.filter((s) => s.projectName === '其他');
    assert.equal(otherSessions.length, 1);
    assert.equal(otherSessions[0].title, '生成示例动画页');

    const withArchived = loadCodexCatalog(codexHome, { includeArchived: true });
    assert.ok(withArchived.sessions.some((s) => s.title === '归档演示任务'));
    assert.ok(!withArchived.sessions.some((s) => s.title === 'AM_SMOKE_TEST'));

    const withExec = loadCodexCatalog(codexHome, { includeExec: true });
    assert.ok(withExec.sessions.some((s) => s.title === 'AM_SMOKE_TEST'));
  });
});
