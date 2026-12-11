'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { StringDecoder } = require('node:string_decoder');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

function getRolloutPath(codexHome, sessionId) {
  const db = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'), { readOnly: true });
  try {
    const row = db.prepare('SELECT rollout_path FROM threads WHERE id = ? AND archived = 0').get(sessionId);
    return row?.rollout_path || null;
  } finally {
    db.close();
  }
}

async function waitForReply(filePath, initialOffset, message, signal) {
  let offset = initialOffset;
  let remainder = '';
  const decoder = new StringDecoder('utf8');
  let activeTurnId = null;
  let matchedTurnId = null;
  let otherInputInTurn = false;
  let model = null;
  let effort = null;

  while (true) {
    signal.throwIfAborted();
    const { size } = await fs.promises.stat(filePath);
    if (size < offset) throw new Error('Codex 会话日志在等待期间发生了替换。');
    if (size > offset) {
      const stream = fs.createReadStream(filePath, { start: offset, end: size - 1, signal });
      for await (const chunk of stream) {
        offset += chunk.length;
        const lines = (remainder + decoder.write(chunk)).split('\n');
        remainder = lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          let event;
          try { event = JSON.parse(line); } catch { continue; }
          const payload = event.payload;
          if (!payload) continue;

          if (event.type === 'turn_context' || (event.type === 'event_msg' && payload.type === 'task_started')) {
            if (payload.turn_id && payload.turn_id !== activeTurnId) {
              activeTurnId = payload.turn_id;
              otherInputInTurn = false;
              model = null;
              effort = null;
            }
            if (event.type === 'turn_context') {
              model = payload.model || null;
              effort = payload.effort || null;
            }
          }

          let inputText;
          let inputTurnId = activeTurnId;
          if (event.type === 'event_msg' && payload.type === 'user_message') {
            inputText = payload.message;
            inputTurnId = payload.turn_id || activeTurnId;
          }
          if (event.type === 'response_item' && payload.type === 'message' && payload.role === 'user') {
            inputText = (payload.content || []).map((part) => part.text || '').join('');
          }
          if (inputText === message) {
            matchedTurnId = inputTurnId;
          } else if (typeof inputText === 'string' && inputTurnId && inputTurnId === activeTurnId) {
            otherInputInTurn = true;
          }

          if (event.type !== 'event_msg' || !matchedTurnId || payload.turn_id !== matchedTurnId) continue;
          if (payload.type === 'turn_aborted') return { turnId: matchedTurnId, outputText: '', model, effort, cancelled: true };
          if (payload.type === 'task_complete') {
            return { turnId: matchedTurnId, outputText: String(payload.last_agent_message || '').trim(), model, effort,
              mixedInput: otherInputInTurn };
          }
        }
      }
    }
    await delay(1000, undefined, { signal });
  }
}

async function runCodexSessionQueue({
  command, prefixArgs, codexHome, sessionId, prompt, runId, onEvent, signal, timeoutMs, execQueue = execFileAsync,
}) {
  const rawEvents = [];
  const base = { sessionId, sandbox: 'session-inherited', rawEvents, outputText: '' };
  const result = (status, errorMessage) => ({ ...base, status, errorMessage });
  const signals = signal ? [signal] : [];
  if (timeoutMs > 0) signals.push(AbortSignal.timeout(timeoutMs));
  const turnSignal = AbortSignal.any(signals);
  let submitted = false;

  try {
    turnSignal.throwIfAborted();
    const rollout = getRolloutPath(codexHome, sessionId);
    if (!rollout) return result('failed', '找不到该 Codex 会话的本地日志，消息尚未送出。');
    const { size } = await fs.promises.stat(rollout);
    const message = `${prompt}\n\n[AgentsManager 请求编号 ${runId || randomUUID()}]`;
    const { stdout } = await execQueue(command, [...prefixArgs, 'queue', '--thread', sessionId, '--message', message], {
      env: { ...process.env, CODEX_HOME: codexHome },
      windowsHide: true,
      encoding: 'utf8',
      maxBuffer: 128 * 1024,
      signal: turnSignal,
    });
    submitted = true;
    const receipt = { type: 'codex_queue_accepted', text: stdout.trim() };
    rawEvents.push(receipt);
    if (typeof onEvent === 'function') onEvent({ runId, agent: 'codex', ...receipt });

    const reply = await waitForReply(rollout, size, message, turnSignal);
    if (reply.cancelled) return result('cancelled', 'Codex 在目标会话中取消了本轮。');
    if (reply.mixedInput) return result('failed', 'Codex 同一轮接收了多条输入，无法确认哪条消息获得了回复。请在原会话查看本轮。');
    if (!reply.outputText) return result('failed', 'Codex 已结束本轮，回复正文为空。');
    rawEvents.push({ type: 'codex_queue_reply', turnId: reply.turnId, model: reply.model, effort: reply.effort });
    return { ...result('succeeded', null), outputText: reply.outputText };
  } catch (error) {
    if (turnSignal.aborted) {
      const message = signal?.aborted ? '已停止等待 Codex' : '等待 Codex 会话回复超时';
      const detail = submitted ? '，消息已排入目标会话' : '，未确认是否入队';
      return result(signal?.aborted ? 'cancelled' : 'failed', `${message}${detail}。`);
    }
    const detail = error.stderr?.trim() || error.message;
    return result('failed', submitted ? `Codex 已接收消息，但读取回复失败：${detail}` : detail);
  }
}

module.exports = { runCodexSessionQueue };
