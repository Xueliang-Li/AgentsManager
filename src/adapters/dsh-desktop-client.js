'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

function createDshDesktopClient(dshHome, fetchFn = global.fetch) {
  const descriptorPath = path.join(dshHome, '.agents-manager-desktop.json');
  let catalogPromise;
  let expiresAt = 0;

  async function request(route, { body, signal } = {}) {
    let descriptor;
    try { descriptor = JSON.parse(await fs.readFile(descriptorPath, 'utf8')); } catch { /* bridge offline */ }
    if (!Number.isInteger(descriptor?.port) || descriptor.port < 1 || descriptor.port > 65535 ||
        typeof descriptor.token !== 'string' || !/^[a-f0-9]{64}$/.test(descriptor.token)) {
      throw new Error('DSH 桌面桥接未连接。请打开已启用 AgentsManager 插件的 DSH。');
    }
    const response = await fetchFn(`http://127.0.0.1:${descriptor.port}${route}`, {
      method: body ? 'POST' : 'GET', redirect: 'error',
      headers: { Authorization: `Bearer ${descriptor.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined, signal,
    });
    const value = await response.json();
    if (!response.ok) throw new Error(value.error || 'DSH 桌面桥接拒绝了请求。');
    return value;
  }

  function catalog() {
    if (!catalogPromise || Date.now() >= expiresAt) {
      expiresAt = Date.now() + 1200;
      catalogPromise = request('/catalog', { signal: AbortSignal.timeout(1200) }).then((value) =>
        Array.isArray(value.workspaces) ? value.workspaces : null).catch(() => null);
    }
    return catalogPromise;
  }

  async function run(body, signal) {
    const result = await request('/turn', { body, signal });
    expiresAt = 0;
    return result;
  }

  return { catalog, run };
}

module.exports = { createDshDesktopClient };
