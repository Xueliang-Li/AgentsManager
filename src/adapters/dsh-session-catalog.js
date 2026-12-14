'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { zstdDecompressSync } = require('node:zlib');
const { normalizeProjectPath } = require('../store/repository');

function directoryEntries(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

function readHeader(filename, compressed) {
  const fd = fs.openSync(filename, 'r');
  try {
    const buffer = Buffer.alloc(16 * 1024);
    const prefix = buffer.subarray(0, fs.readSync(fd, buffer));
    const header = compressed ? zstdDecompressSync(prefix, { maxOutputLength: 64 * 1024 }) : prefix;
    const lineEnd = header.indexOf(10);
    if (lineEnd < 0) return null;
    return JSON.parse(header.toString('utf8', 0, lineEnd));
  } finally {
    fs.closeSync(fd);
  }
}

function readProjection(home, header) {
  try {
    const file = path.join(home, 'storages', 'session_projcache', 'sessions', `${encodeURIComponent(header.id)}.json`);
    if (fs.statSync(file).size > 2 * 1024 * 1024) return null;
    const { record } = JSON.parse(fs.readFileSync(file, 'utf8'));
    return record?.identity?.createdAt === header.createdAt ? record.rows : null;
  } catch {
    return null;
  }
}

function isExistingDirectory(dir) {
  try { return Boolean(dir && fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()); } catch { return false; }
}

function readDshWorkspaceStore(home) {
  if (!home) return null;
  const file = path.join(home, 'storages', 'workspace.json');
  if (!fs.existsSync(file)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const table = raw?.tables?.workspaces;
    if (!table || typeof table !== 'object') return null;
    const orderedIds = Array.isArray(raw?.global?.workspaceIds) ? raw.global.workspaceIds : [];
    const seen = new Set();
    const ids = [];
    for (const id of [...orderedIds, ...Object.keys(table)]) {
      if (id && !seen.has(id) && table[id]) {
        seen.add(id);
        ids.push(id);
      }
    }
    const archivedSessionIds = new Set(
      Array.isArray(raw?.global?.archivedSessionIds) ? raw.global.archivedSessionIds.map(String) : []
    );
    const workspaces = [];
    const sessionToWorkspace = new Map();
    for (const id of ids) {
      const ws = table[id];
      const normPath = typeof ws.path === 'string' && ws.path.trim() ? normalizeProjectPath(ws.path) : '';
      if (!normPath) continue;
      const name = (typeof ws.title === 'string' && ws.title.trim()) || path.basename(normPath) || normPath;
      const sessionIds = Array.isArray(ws.sessionIds) ? ws.sessionIds.map(String).filter(Boolean) : [];
      const entry = {
        id,
        name,
        path: normPath,
        sessionIds,
        available: isExistingDirectory(normPath),
        updatedAt: ws.updatedAt || ws.createdAt || null,
      };
      workspaces.push(entry);
      for (const sid of sessionIds) {
        sessionToWorkspace.set(sid, entry);
      }
    }
    return { workspaces, archivedSessionIds, sessionToWorkspace };
  } catch {
    return null;
  }
}

function readDshSessionCatalog(home) {
  const root = path.join(home, 'sessions');
  const sessions = new Map();
  for (const workspace of directoryEntries(root)) {
    if (!workspace.isDirectory()) continue;
    const workspaceDir = path.join(root, workspace.name);
    for (const session of directoryEntries(workspaceDir)) {
      if (!session.isDirectory()) continue;
      const sessionDir = path.join(workspaceDir, session.name);
      for (const entry of directoryEntries(sessionDir)) {
        if (!entry.isFile() || !/^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/.test(entry.name)) continue;
        const filename = path.join(sessionDir, entry.name);
        try {
          const header = readHeader(filename, filename.endsWith('.zstd'));
          if (header?.type !== 'session' || typeof header.id !== 'string' ||
              encodeURIComponent(header.id) !== session.name || header.origin || header.delegationDepth > 0) continue;
          const projection = readProjection(home, header);
          const cwd = projection?.workingDirectory?.val || header.cwd;
          const projectPath = typeof cwd === 'string' && path.isAbsolute(cwd) ? normalizeProjectPath(cwd) : '';
          const updatedAt = fs.statSync(filename).mtime.toISOString();
          if (sessions.get(header.id)?.updatedAt >= updatedAt) continue;
          const title = projection?.title?.val;
          const projectedPreset = projection?.agentPreset?.val;
          const agentPreset = projectedPreset === null || typeof projectedPreset === 'string' ? projectedPreset : header.agentPreset;
          sessions.set(header.id, {
            sessionId: header.id, projectPath, projectName: projectPath ? path.basename(projectPath) || projectPath : '',
            projectAvailable: isExistingDirectory(projectPath),
            title: typeof title === 'string' && title.trim() ? title.trim().slice(0, 160) : '',
            agentPreset: typeof agentPreset === 'string' && agentPreset ? agentPreset : null,
            updatedAt, source: 'deepseek_harness',
          });
        } catch {
          // DSH can be writing or migrating a session while the catalog is read.
        }
      }
    }
  }
  return [...sessions.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

module.exports = { readDshSessionCatalog, readDshWorkspaceStore, isExistingDirectory };
