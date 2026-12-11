import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy';
import { setApprovalPolicy } from '@deepseek-ai/dsh-user-approval';
import { defineTool } from '@deepseek-ai/dsh-tools';

export const name = 'agents-manager-desktop';
export const inject = ['sessionController', 'workspaceRegistry', 'tools', 'llm'];

const LOOPBACK = '127.0.0.1';
const MAX_BODY_BYTES = 256 * 1024;
const TURN_TIMEOUT_MS = 9 * 60_000;

function send(response, status, value) {
  if (response.destroyed) return;
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

async function readBody(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > MAX_BODY_BYTES) throw new Error('请求超过本地桥接大小限制。');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const normalize = (directory) => {
  const value = path.normalize(directory);
  return process.platform === 'win32' ? value.toLowerCase() : value;
};

async function waitForIdle(agent, signal) {
  let onAbort;
  try {
    await Promise.race([agent.whenIdle(), new Promise((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      signal.throwIfAborted();
    })]);
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

async function collectTurn(ctx, agent, prompt, signal) {
  const message = createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } });
  let turn;
  let recentTurn;
  let answer = '';
  let disposeClaim;
  let disposeEvent;
  let onAbort;
  try {
    return await new Promise((resolve, reject) => {
      disposeClaim = ctx.on('agent/inbox/claimed', (event) => {
        if (event.message?.id === message.id) turn = event.turn;
      });
      disposeEvent = ctx.on('session/event', (session, event) => {
        if (session.id !== agent.session.id) return;
        if (event.type === 'turn/start') recentTurn = event.data.turn;
        if (event.type === 'user/message' && event.data.id === message.id) turn ??= recentTurn;
        if (turn === undefined || event.data?.turn !== turn) return;
        if (event.type === 'assistant/message') {
          const text = event.data.message.content.filter((part) => part.type === 'text').map((part) => part.text).join('');
          if (text) answer = text;
        }
        if (event.type === 'turn/end') {
          const reason = event.data.reason;
          if (reason?.kind === 'completed' && answer) resolve(answer);
          else reject(new Error(reason?.error?.message || `DSH 桌面本轮结束，状态为 ${reason?.kind || '未知'}。`));
        }
      });
      onAbort = () => {
        if (turn === undefined) agent.inbox.remove(message.id);
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      signal.throwIfAborted();
      agent.followup(message);
    });
  } finally {
    signal.removeEventListener('abort', onAbort);
    disposeClaim?.();
    disposeEvent?.();
  }
}

export async function apply(ctx, config = {}) {
  const hubPort = Number.isInteger(config.agentsManagerPort) ? config.agentsManagerPort : 3847;
  const descriptor = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), '.agents-manager-desktop.json');
  const token = randomBytes(32).toString('hex');
  const credential = Buffer.from(`Bearer ${token}`);
  const active = new Map();
  const lifetime = new AbortController();

  async function desktopTurn(body, signal) {
    const { runId, projectPath, model, sandbox, prompt } = body;
    let { sessionId } = body;
    if (typeof runId !== 'string' || !runId || typeof prompt !== 'string' || !prompt.trim()) {
      throw new Error('需要任务 ID 和提示词。');
    }
    if (!['read-only', 'workspace-write'].includes(sandbox)) throw new Error('DSH 桌面派发需要只读或工作区写入权限。');
    const workspaces = ctx.workspaceRegistry.list();
    const workspace = sessionId ? workspaces.find((entry) => entry.sessionIds.includes(sessionId)) :
      typeof projectPath === 'string' ? workspaces.find((entry) => normalize(entry.path) === normalize(projectPath)) : undefined;
    if (!workspace) throw new Error(sessionId ? '该会话尚未加入 DSH 桌面工作区。' : '请选择已注册的 DSH 桌面工作区。');
    if (projectPath && normalize(workspace.path) !== normalize(projectPath)) throw new Error('会话与所选 DSH 工作区不一致。');
    if (!sessionId) {
      const created = await ctx.sessionController.create({ workspaceId: workspace.id });
      sessionId = created.sessionId;
    }
    if (active.has(sessionId)) throw new Error('该 DSH 会话已有一个 AgentsManager 任务。');
    active.set(sessionId, runId);
    try {
      signal.throwIfAborted();
      const resolved = await ctx.sessionController.resolveAgent(sessionId);
      if ('error' in resolved) throw resolved.error;
      const { agent } = resolved;
      await waitForIdle(agent, signal);
      if (model) {
        const current = agent.model.current();
        const selected = { provider: current?.provider || 'deepseek-account', model };
        await ctx.llm.resolveCallConfig(selected);
        agent.model.select(selected);
      }
      setSandboxMode(agent.session, sandbox);
      setApprovalPolicy(agent.session, 'never');
      const outputText = await collectTurn(ctx, agent, prompt, signal);
      return { status: 'succeeded', sessionId, outputText };
    } catch (error) {
      return { status: signal.aborted ? 'cancelled' : 'failed', sessionId, errorMessage: error.message };
    } finally {
      active.delete(sessionId);
    }
  }

  const server = createServer(async (request, response) => {
    const authorization = Buffer.from(request.headers.authorization || '');
    if (request.headers.origin || authorization.length !== credential.length || !timingSafeEqual(authorization, credential)) {
      send(response, 403, { error: 'Local desktop bridge authorization required.' });
      return;
    }
    if (request.method === 'GET' && request.url === '/catalog') {
      const archived = new Set(ctx.workspaceRegistry.archivedSessionIds);
      send(response, 200, { version: '0.1.3', workspaces: ctx.workspaceRegistry.list().map((workspace) => ({
        path: workspace.path, name: workspace.title, sessionIds: workspace.sessionIds.filter((id) => !archived.has(id)),
      })) });
      return;
    }
    if (request.method !== 'POST' || request.url !== '/turn') {
      send(response, 404, { error: 'Unknown desktop bridge route.' });
      return;
    }
    const disconnect = new AbortController();
    response.once('close', () => disconnect.abort(new Error('已停止等待 DSH 桌面回复。')));
    const signal = AbortSignal.any([lifetime.signal, disconnect.signal, AbortSignal.timeout(TURN_TIMEOUT_MS)]);
    try {
      send(response, 200, await desktopTurn(await readBody(request), signal));
    } catch (error) {
      send(response, 400, { error: error.message });
    }
  });

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'agents_manager_dispatch',
    description: 'Send a read-only question to a different AgentsManager chat and retrieve its completed answer. Call only when the user asks you to collaborate. Use the supplied project path and optional exact target session id.',
    parameters: {
      agent: { type: 'string', enum: ['agy', 'codex', 'deepseek'], required: true },
      project_path: { type: 'string', required: true },
      session_id: { type: 'string' },
      prompt: { type: 'string', required: true },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async (args, execution) => {
      const caller = execution.agent?.session.id;
      if (args.agent === 'deepseek' && args.session_id === caller) return 'Select a different DSH session.';
      const response = await fetch(`http://${LOOPBACK}:${hubPort}/mcp`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error',
        signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(TURN_TIMEOUT_MS)]),
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
          name: 'hub_dispatch', arguments: { agent: args.agent, projectPath: args.project_path,
            sessionId: args.session_id || undefined, prompt: args.prompt, mode: 'ask', sandbox: 'read-only',
            parentRunId: active.get(caller), deepseekDesktop: args.agent === 'deepseek', requireReply: true, compact: true },
        } }),
      });
      const packet = await response.json();
      return JSON.stringify(packet.result?.structuredContent || packet.error || { error: 'AgentsManager returned no result.' });
    },
  })));

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, LOOPBACK, resolve);
  });
  const temp = `${descriptor}.${token.slice(0, 12)}.tmp`;
  ctx.effect(() => () => {
    lifetime.abort();
    server.close();
    void fs.readFile(descriptor, 'utf8').then((body) => {
      if (JSON.parse(body).token === token) return fs.unlink(descriptor);
    }).catch(() => {});
  });
  try {
    await fs.writeFile(temp, JSON.stringify({ port: server.address().port, token }), { flag: 'wx', mode: 0o600 });
    await fs.rename(temp, descriptor);
  } finally {
    await fs.unlink(temp).catch(() => {});
  }
}
