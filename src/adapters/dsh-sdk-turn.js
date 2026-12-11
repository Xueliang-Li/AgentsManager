'use strict';

const { createInterface } = require('node:readline');

async function runDshSdkTurn(child, { cwd, provider, model, sessionId, permission, prompt, signal, onText }) {
  let pending;
  let nextId = 0;
  let exited = false;
  let stderr = '';
  let observing = false;
  let reply = '';
  let reason;
  const lines = createInterface({ input: child.stdout });

  function settle(error, result) {
    const request = pending;
    pending = null;
    if (error) request?.reject(error);
    else request?.resolve(result);
  }

  function send(frame) {
    child.stdin.write(`${JSON.stringify(frame)}\n`, (error) => {
      if (error) settle(error);
    });
  }

  function call(method, params) {
    signal.throwIfAborted();
    if (exited) throw new Error(stderr.trim() || 'DeepSeek Harness SDK 已退出。');
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      pending = { id, resolve, reject };
      send({ jsonrpc: '2.0', id, method, params });
    });
  }

  lines.on('line', (line) => {
    let frame;
    try { frame = JSON.parse(line); } catch { return; }
    if (frame.method && frame.id !== undefined) {
      const response = frame.method === 'approval/request' ? { result: { outcome: 'rejected' } } :
        { error: { code: -32601, message: 'Unsupported request' } };
      send({ jsonrpc: '2.0', id: frame.id, ...response });
    } else if (pending && frame.id === pending.id) {
      settle(frame.error ? new Error(frame.error.message) : null, frame.result);
    } else if (observing && frame.method === 'session.event' && frame.params?.sessionId === sessionId) {
      const event = frame.params.event;
      if (event?.type === 'turn/end') reason = event.data?.reason;
      if (event?.type !== 'assistant/message') return;
      const content = event.data?.message?.content;
      const text = Array.isArray(content) ? content.filter((block) => block.type === 'text').map((block) => block.text).join('') : '';
      if (text) {
        reply = text;
        onText(text);
      }
    }
  });

  child.stdin.on('error', (error) => settle(error));
  child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-4096); });
  child.once('error', (error) => settle(error));
  const closed = new Promise((resolve) => child.once('close', () => {
    exited = true;
    settle(new Error(stderr.trim() || 'DeepSeek Harness SDK 已退出。'));
    resolve();
  }));
  const abort = () => {
    settle(signal.reason);
    child.kill();
  };
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();

  try {
    await call('initialize', { cwd, provider, model, approvalRequests: false });
    await call('session/resume', { sessionId, permissionMode: permission });
    // The native command applies the preset on SDK versions that predate resume.permissionMode.
    const confirmation = await call('session/query', { sessionId, contentBlocks: [{ type: 'text', text: `/permission ${permission}` }] });
    const permissionResult = confirmation?.execution?.result;
    if (confirmation?.kind !== 'command' || permissionResult?.kind !== 'success' || permissionResult.text !== `preset ${permission}`) {
      throw new Error('DeepSeek Harness SDK 未确认所选沙箱权限。');
    }
    observing = true;
    const receipt = await call('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text: prompt }] });
    if (!receipt?.messageId) throw new Error('DeepSeek Harness SDK 未确认收到提示词。');
    await call('session/wait', { sessionId });
    observing = false;
    if (reason?.kind !== 'completed') {
      const detail = reason?.error;
      throw new Error(detail?.message || stderr.trim() || 'DeepSeek Harness SDK 未完成本轮。', { cause: detail?.code });
    }
    return reply;
  } finally {
    if (!exited && !signal.aborted) {
      const shutdownTimeout = setTimeout(() => child.kill(), 2000);
      try { await call('shutdown', {}); } catch { child.kill(); }
      await closed;
      clearTimeout(shutdownTimeout);
    } else {
      await closed;
    }
    signal.removeEventListener('abort', abort);
    lines.close();
  }
}

module.exports = { runDshSdkTurn };
