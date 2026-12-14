'use strict';

const crypto = require('node:crypto');
const path = require('node:path');

function nowIso() {
  return new Date().toISOString();
}

function makeId(prefix) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

function normalizeProjectPath(inputPath) {
  if (!inputPath || typeof inputPath !== 'string') return '';
  let raw = inputPath.trim();
  if (raw.startsWith('\\\\?\\')) {
    raw = raw.slice(4);
  }
  let normalized = path.normalize(raw);
  if (normalized.length > 1) {
    const parsed = path.parse(normalized);
    if (normalized !== parsed.root) {
      normalized = normalized.replace(/[\\/]+$/, '');
    }
  }
  return normalized;
}

function safeJsonParse(raw, fallback) {
  if (raw == null || raw === '') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function mapProjectRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    path: row.path,
    source: row.source,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  };
}

function mapRunRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    agent: row.agent,
    projectPath: row.project_path,
    sessionId: row.session_id || null,
    mode: row.mode,
    sandbox: row.sandbox,
    prompt: row.prompt,
    outputText: row.output_text || '',
    status: row.status,
    depth: Number(row.depth || 0),
    parentRunId: row.parent_run_id || null,
    workflowId: row.workflow_id || null,
    startedAt: row.started_at,
    finishedAt: row.finished_at || null,
    errorMessage: row.error_message || null,
    meta: safeJsonParse(row.meta_json, null),
  };
}

function mapArtifactRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectPath: row.project_path,
    workflowId: row.workflow_id || null,
    runId: row.run_id || null,
    authorAgent: row.author_agent,
    kind: row.kind,
    title: row.title,
    content: row.content,
    tags: safeJsonParse(row.tags_json, []),
    createdAt: row.created_at,
  };
}

function mapWorkflowRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectPath: row.project_path,
    title: row.title,
    status: row.status,
    planArtifactId: row.plan_artifact_id || null,
    reviewArtifactId: row.review_artifact_id || null,
    revisedArtifactId: row.revised_artifact_id || null,
    executionRunId: row.execution_run_id || null,
    recommendedExecutor: row.recommended_executor || null,
    approvedExecutor: row.approved_executor || null,
    approvedSandbox: row.approved_sandbox || null,
    approvalNote: row.approval_note || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapQuotaSettingsRow(agent, row) {
  if (!row) {
    return {
      agent,
      fiveHourLimit: null,
      weeklyLimit: null,
      warnThresholdPct: 15,
      manualOverride: null,
      updatedAt: null,
    };
  }
  return {
    agent: row.agent,
    fiveHourLimit: row.five_hour_limit == null ? null : Number(row.five_hour_limit),
    weeklyLimit: row.weekly_limit == null ? null : Number(row.weekly_limit),
    warnThresholdPct: row.warn_threshold_pct == null ? 15 : Number(row.warn_threshold_pct),
    manualOverride: safeJsonParse(row.manual_override_json, null),
    updatedAt: row.updated_at,
  };
}

function createRepository(db) {
  const stmts = {
    getProjectByPath: db.prepare('SELECT * FROM projects WHERE path = ? COLLATE NOCASE'),
    getProjectById: db.prepare('SELECT * FROM projects WHERE id = ?'),
    insertProject: db.prepare(`
      INSERT INTO projects (id, name, path, source, created_at, last_used_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `),
    updateProject: db.prepare(`
      UPDATE projects
      SET name = ?, source = ?, last_used_at = ?
      WHERE id = ?
    `),
    listProjects: db.prepare(`
      SELECT * FROM projects
      ORDER BY last_used_at DESC, created_at DESC
      LIMIT ?
    `),

    insertRun: db.prepare(`
      INSERT INTO runs (
        id, agent, project_path, session_id, mode, sandbox, prompt, output_text,
        status, depth, parent_run_id, workflow_id, started_at, finished_at, error_message, meta_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    getRun: db.prepare('SELECT * FROM runs WHERE id = ?'),

    insertArtifact: db.prepare(`
      INSERT INTO artifacts (
        id, project_path, workflow_id, run_id, author_agent, kind, title, content, tags_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    getArtifact: db.prepare('SELECT * FROM artifacts WHERE id = ?'),

    insertWorkflow: db.prepare(`
      INSERT INTO workflows (
        id, project_path, title, status, plan_artifact_id, review_artifact_id,
        revised_artifact_id, execution_run_id, recommended_executor, approved_executor,
        approved_sandbox, approval_note, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    getWorkflow: db.prepare('SELECT * FROM workflows WHERE id = ?'),

    getQuotaSettings: db.prepare('SELECT * FROM quota_settings WHERE agent = ?'),
    listQuotaSettings: db.prepare('SELECT * FROM quota_settings ORDER BY agent ASC'),
    upsertQuotaSettings: db.prepare(`
      INSERT INTO quota_settings (agent, five_hour_limit, weekly_limit, warn_threshold_pct, manual_override_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(agent) DO UPDATE SET
        five_hour_limit = excluded.five_hour_limit,
        weekly_limit = excluded.weekly_limit,
        warn_threshold_pct = excluded.warn_threshold_pct,
        manual_override_json = excluded.manual_override_json,
        updated_at = excluded.updated_at
    `),
  };

  function upsertProject({ name, path: rawPath, source = 'manual', lastUsedAt, preserveSource = false } = {}) {
    const normalizedPath = normalizeProjectPath(rawPath);
    if (!normalizedPath) {
      throw new Error('Project path is required');
    }
    const ts = lastUsedAt || nowIso();
    const existing = stmts.getProjectByPath.get(normalizedPath);
    if (existing) {
      const providedName = name && name.trim();
      const defaultBaseName = path.basename(normalizedPath) || normalizedPath;
      const isGenericBasename =
        Boolean(providedName) && providedName.toLowerCase() === defaultBaseName.toLowerCase();
      const existingIsCustom =
        Boolean(existing.name) && existing.name.toLowerCase() !== defaultBaseName.toLowerCase();
      const shouldUpdateName =
        Boolean(providedName) &&
        (source === 'manual' ||
          (existing.source !== 'manual' && !(existingIsCustom && isGenericBasename)) ||
          !existingIsCustom);
      const nextName = shouldUpdateName ? providedName : existing.name;
      const nextSource = preserveSource
        ? existing.source
        : existing.source === 'manual' || source === 'manual'
        ? 'manual'
        : source;
      const nextLastUsed = ts > existing.last_used_at ? ts : existing.last_used_at;
      stmts.updateProject.run(nextName, nextSource, nextLastUsed, existing.id);
      return mapProjectRow(stmts.getProjectById.get(existing.id));
    }
    const id = makeId('prj');
    const derivedName = (name && name.trim()) || path.basename(normalizedPath) || normalizedPath;
    stmts.insertProject.run(id, derivedName, normalizedPath, source, ts, ts);
    return mapProjectRow(stmts.getProjectById.get(id));
  }

  function listProjects({ limit = 200 } = {}) {
    return stmts.listProjects.all(Number(limit) || 200).map(mapProjectRow);
  }

  function pruneStaleDiscoveredProjects(activePaths = []) {
    const keepSet = new Set(
      (activePaths || [])
        .map((p) => normalizeProjectPath(p).toLowerCase())
        .filter(Boolean)
    );
    const rows = db.prepare("SELECT id, path FROM projects WHERE source = 'discovered'").all();
    const delStmt = db.prepare('DELETE FROM projects WHERE id = ?');
    let removed = 0;
    for (const row of rows) {
      if (!keepSet.has(normalizeProjectPath(row.path).toLowerCase())) {
        delStmt.run(row.id);
        removed += 1;
      }
    }
    return removed;
  }

  function createRun({
    id = makeId('run'),
    agent,
    projectPath = '',
    sessionId = null,
    mode = 'ask',
    sandbox = 'read-only',
    prompt = '',
    outputText = '',
    status = 'queued',
    depth = 0,
    parentRunId = null,
    workflowId = null,
    startedAt = nowIso(),
    finishedAt = null,
    errorMessage = null,
    meta = null,
  }) {
    if (!agent) throw new Error('Run agent is required');
    const normalizedPath = projectPath ? normalizeProjectPath(projectPath) : '';
    const metaJson = meta == null ? null : JSON.stringify(meta);
    stmts.insertRun.run(
      id,
      agent,
      normalizedPath,
      sessionId,
      mode,
      sandbox,
      prompt,
      outputText,
      status,
      Number(depth || 0),
      parentRunId,
      workflowId,
      startedAt,
      finishedAt,
      errorMessage,
      metaJson
    );
    return mapRunRow(stmts.getRun.get(id));
  }

  function updateRun(id, patch = {}) {
    const existing = stmts.getRun.get(id);
    if (!existing) throw new Error(`Run not found: ${id}`);

    const fieldMap = {
      sessionId: 'session_id',
      mode: 'mode',
      sandbox: 'sandbox',
      outputText: 'output_text',
      status: 'status',
      workflowId: 'workflow_id',
      finishedAt: 'finished_at',
      errorMessage: 'error_message',
    };

    const sets = [];
    const values = [];

    for (const [key, col] of Object.entries(fieldMap)) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) {
        sets.push(`${col} = ?`);
        values.push(patch[key] === undefined ? null : patch[key]);
      }
    }

    if (Object.prototype.hasOwnProperty.call(patch, 'meta')) {
      sets.push('meta_json = ?');
      values.push(patch.meta == null ? null : JSON.stringify(patch.meta));
    }

    if (sets.length > 0) {
      values.push(id);
      db.prepare(`UPDATE runs SET ${sets.join(', ')} WHERE id = ?`).run(...values);
    }

    return mapRunRow(stmts.getRun.get(id));
  }

  function getRun(id) {
    return mapRunRow(stmts.getRun.get(id));
  }

  function listRuns({ agent, projectPath, sessionId, status, workflowId, since, limit = 100 } = {}) {
    const clauses = [];
    const params = [];

    if (agent) {
      clauses.push('agent = ?');
      params.push(agent);
    }
    if (projectPath) {
      clauses.push('project_path = ? COLLATE NOCASE');
      params.push(normalizeProjectPath(projectPath));
    }
    if (sessionId) {
      clauses.push('session_id = ?');
      params.push(sessionId);
    }
    if (status) {
      clauses.push('status = ?');
      params.push(status);
    }
    if (workflowId) {
      clauses.push('workflow_id = ?');
      params.push(workflowId);
    }
    if (since) {
      clauses.push('started_at >= ?');
      params.push(since);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const sql = `SELECT * FROM runs ${where} ORDER BY started_at DESC LIMIT ?`;
    params.push(Number(limit) || 100);

    return db.prepare(sql).all(...params).map(mapRunRow);
  }

  function saveArtifact({
    id = makeId('art'),
    projectPath = '',
    workflowId = null,
    runId = null,
    authorAgent,
    kind = 'note',
    title,
    content,
    tags = [],
    createdAt = nowIso(),
  }) {
    if (!authorAgent) throw new Error('Artifact authorAgent is required');
    if (!title) throw new Error('Artifact title is required');
    if (content == null) throw new Error('Artifact content is required');
    const normalizedPath = projectPath ? normalizeProjectPath(projectPath) : '';
    const tagsJson = JSON.stringify(Array.isArray(tags) ? tags : []);

    stmts.insertArtifact.run(
      id,
      normalizedPath,
      workflowId,
      runId,
      authorAgent,
      kind,
      title,
      String(content),
      tagsJson,
      createdAt
    );

    return mapArtifactRow(stmts.getArtifact.get(id));
  }

  function getArtifact(id) {
    return mapArtifactRow(stmts.getArtifact.get(id));
  }

  function searchArtifacts({ projectPath, workflowId, kind, authorAgent, query, limit = 50 } = {}) {
    const clauses = [];
    const params = [];

    if (projectPath) {
      clauses.push('project_path = ? COLLATE NOCASE');
      params.push(normalizeProjectPath(projectPath));
    }
    if (workflowId) {
      clauses.push('workflow_id = ?');
      params.push(workflowId);
    }
    if (kind) {
      clauses.push('kind = ?');
      params.push(kind);
    }
    if (authorAgent) {
      clauses.push('author_agent = ?');
      params.push(authorAgent);
    }
    if (query && String(query).trim()) {
      const pattern = `%${String(query).trim()}%`;
      clauses.push('(title LIKE ? COLLATE NOCASE OR content LIKE ? COLLATE NOCASE OR tags_json LIKE ? COLLATE NOCASE)');
      params.push(pattern, pattern, pattern);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const sql = `SELECT * FROM artifacts ${where} ORDER BY created_at DESC LIMIT ?`;
    params.push(Number(limit) || 50);

    return db.prepare(sql).all(...params).map(mapArtifactRow);
  }

  function createWorkflow({
    id = makeId('wf'),
    projectPath,
    title,
    status = 'drafting',
    planArtifactId = null,
    reviewArtifactId = null,
    revisedArtifactId = null,
    executionRunId = null,
    recommendedExecutor = null,
    approvedExecutor = null,
    approvedSandbox = null,
    approvalNote = null,
  }) {
    if (!projectPath) throw new Error('Workflow projectPath is required');
    if (!title) throw new Error('Workflow title is required');
    const ts = nowIso();
    const normalizedPath = normalizeProjectPath(projectPath);

    stmts.insertWorkflow.run(
      id,
      normalizedPath,
      title,
      status,
      planArtifactId,
      reviewArtifactId,
      revisedArtifactId,
      executionRunId,
      recommendedExecutor,
      approvedExecutor,
      approvedSandbox,
      approvalNote,
      ts,
      ts
    );

    return mapWorkflowRow(stmts.getWorkflow.get(id));
  }

  function updateWorkflow(id, patch = {}) {
    const existing = stmts.getWorkflow.get(id);
    if (!existing) throw new Error(`Workflow not found: ${id}`);

    const fieldMap = {
      title: 'title',
      status: 'status',
      planArtifactId: 'plan_artifact_id',
      reviewArtifactId: 'review_artifact_id',
      revisedArtifactId: 'revised_artifact_id',
      executionRunId: 'execution_run_id',
      recommendedExecutor: 'recommended_executor',
      approvedExecutor: 'approved_executor',
      approvedSandbox: 'approved_sandbox',
      approvalNote: 'approval_note',
    };

    const sets = [];
    const values = [];

    for (const [key, col] of Object.entries(fieldMap)) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) {
        sets.push(`${col} = ?`);
        values.push(patch[key] === undefined ? null : patch[key]);
      }
    }

    sets.push('updated_at = ?');
    values.push(nowIso());
    values.push(id);

    db.prepare(`UPDATE workflows SET ${sets.join(', ')} WHERE id = ?`).run(...values);
    return mapWorkflowRow(stmts.getWorkflow.get(id));
  }

  function getWorkflow(id) {
    return mapWorkflowRow(stmts.getWorkflow.get(id));
  }

  function listWorkflows({ projectPath, status, limit = 50 } = {}) {
    const clauses = [];
    const params = [];

    if (projectPath) {
      clauses.push('project_path = ? COLLATE NOCASE');
      params.push(normalizeProjectPath(projectPath));
    }
    if (status) {
      clauses.push('status = ?');
      params.push(status);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const sql = `SELECT * FROM workflows ${where} ORDER BY updated_at DESC LIMIT ?`;
    params.push(Number(limit) || 50);

    return db.prepare(sql).all(...params).map(mapWorkflowRow);
  }

  function getQuotaSettings(agent) {
    const row = stmts.getQuotaSettings.get(agent);
    return mapQuotaSettingsRow(agent, row);
  }

  function listQuotaSettings() {
    return stmts.listQuotaSettings.all().map((row) => mapQuotaSettingsRow(row.agent, row));
  }

  function updateQuotaSettings(agent, patch = {}) {
    if (!agent) throw new Error('Agent name is required for quota settings');
    const current = getQuotaSettings(agent);
    const nextFiveHour = Object.prototype.hasOwnProperty.call(patch, 'fiveHourLimit')
      ? patch.fiveHourLimit
      : current.fiveHourLimit;
    const nextWeekly = Object.prototype.hasOwnProperty.call(patch, 'weeklyLimit')
      ? patch.weeklyLimit
      : current.weeklyLimit;
    const nextWarn = Object.prototype.hasOwnProperty.call(patch, 'warnThresholdPct') && patch.warnThresholdPct != null
      ? Number(patch.warnThresholdPct)
      : current.warnThresholdPct;
    const nextManual = Object.prototype.hasOwnProperty.call(patch, 'manualOverride')
      ? patch.manualOverride
      : current.manualOverride;

    const ts = nowIso();
    stmts.upsertQuotaSettings.run(
      agent,
      nextFiveHour == null ? null : Number(nextFiveHour),
      nextWeekly == null ? null : Number(nextWeekly),
      nextWarn,
      nextManual == null ? null : JSON.stringify(nextManual),
      ts
    );

    return getQuotaSettings(agent);
  }

  return {
    normalizeProjectPath,
    upsertProject,
    listProjects,
    pruneStaleDiscoveredProjects,
    createRun,
    updateRun,
    getRun,
    listRuns,
    saveArtifact,
    getArtifact,
    searchArtifacts,
    createWorkflow,
    updateWorkflow,
    getWorkflow,
    listWorkflows,
    getQuotaSettings,
    listQuotaSettings,
    updateQuotaSettings,
  };
}

module.exports = {
  createRepository,
  normalizeProjectPath,
};
