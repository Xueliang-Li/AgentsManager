'use strict';

const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

function jsonRpcSuccess(id, result) {
  return {
    jsonrpc: '2.0',
    id,
    result,
  };
}

function jsonRpcError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  return {
    jsonrpc: '2.0',
    id: id === undefined ? null : id,
    error: err,
  };
}

async function handleSingleMessage(msg, handler) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return jsonRpcError(msg && msg.id, -32600, 'Invalid JSON-RPC 2.0 request');
  }

  const isNotification = !Object.prototype.hasOwnProperty.call(msg, 'id');
  const { id, method, params = {} } = msg;

  try {
    if (method === 'initialize') {
      const result = await handler.initialize(params);
      return isNotification ? null : jsonRpcSuccess(id, result);
    }

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return null;
    }

    if (method === 'ping') {
      return isNotification ? null : jsonRpcSuccess(id, {});
    }

    if (method === 'tools/list') {
      const result = await handler.listTools(params);
      return isNotification ? null : jsonRpcSuccess(id, result);
    }

    if (method === 'tools/call') {
      const result = await handler.callTool(params);
      return isNotification ? null : jsonRpcSuccess(id, result);
    }

    if (isNotification) return null;
    return jsonRpcError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    if (isNotification) return null;
    return jsonRpcError(id, -32603, err && err.message ? err.message : 'Internal error');
  }
}

async function handleJsonRpcMessage(payload, handler) {
  if (Array.isArray(payload)) {
    if (payload.length === 0) {
      return jsonRpcError(null, -32600, 'Invalid empty JSON-RPC batch');
    }
    const responses = [];
    for (const item of payload) {
      const res = await handleSingleMessage(item, handler);
      if (res !== null) responses.push(res);
    }
    return responses.length > 0 ? responses : null;
  }
  return handleSingleMessage(payload, handler);
}

function startStdioMcpServer(handler, { input = process.stdin, output = process.stdout } = {}) {
  let buffer = Buffer.alloc(0);

  const send = (response) => {
    if (!response) return;
    output.write(`${JSON.stringify(response)}\n`);
  };

  const processMessageText = async (jsonText) => {
    const trimmed = jsonText.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      send(jsonRpcError(null, -32700, `Parse error: ${err.message}`));
      return;
    }
    const res = await handleJsonRpcMessage(parsed, handler);
    send(res);
  };

  let queue = Promise.resolve();
  const enqueue = (text) => {
    queue = queue.then(() => processMessageText(text)).catch(() => {});
  };

  const drainBuffer = () => {
    while (buffer.length > 0) {
      // Skip leading whitespace before checking framing mode.
      const strPrefix = buffer.subarray(0, Math.min(buffer.length, 64)).toString('utf8');
      if (/^Content-Length:/i.test(strPrefix)) {
        const headerEnd = buffer.indexOf('\r\n\r\n');
        const altHeaderEnd = headerEnd === -1 ? buffer.indexOf('\n\n') : -1;
        const sepIdx = headerEnd !== -1 ? headerEnd : altHeaderEnd;
        const sepLen = headerEnd !== -1 ? 4 : 2;
        if (sepIdx === -1) return;

        const headerText = buffer.subarray(0, sepIdx).toString('utf8');
        const match = headerText.match(/Content-Length:\s*(\d+)/i);
        if (!match) {
          buffer = buffer.subarray(sepIdx + sepLen);
          continue;
        }
        const contentLen = Number(match[1]);
        const bodyStart = sepIdx + sepLen;
        if (buffer.length < bodyStart + contentLen) return;

        const bodyText = buffer.subarray(bodyStart, bodyStart + contentLen).toString('utf8');
        buffer = buffer.subarray(bodyStart + contentLen);
        enqueue(bodyText);
        continue;
      }

      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx === -1) return;
      const line = buffer.subarray(0, nlIdx).toString('utf8');
      buffer = buffer.subarray(nlIdx + 1);
      if (line.trim()) enqueue(line);
    }
  };

  input.on('data', (chunk) => {
    const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    buffer = Buffer.concat([buffer, bufChunk]);
    drainBuffer();
  });

  input.on('end', () => {
    if (buffer.length > 0) {
      const rem = buffer.toString('utf8').trim();
      buffer = Buffer.alloc(0);
      if (rem) enqueue(rem);
    }
  });

  return {
    stop() {
      input.removeAllListeners('data');
      input.removeAllListeners('end');
    },
  };
}

module.exports = {
  DEFAULT_PROTOCOL_VERSION,
  jsonRpcSuccess,
  jsonRpcError,
  handleJsonRpcMessage,
  startStdioMcpServer,
};
