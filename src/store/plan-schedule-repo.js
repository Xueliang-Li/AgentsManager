'use strict';

const crypto = require('node:crypto');
const { normalizeProjectPath } = require('./repository');

function nowIso() {
  return new Date().toISOString();
}

function makeId(prefix) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

function safeJsonParse(raw, fallback) {
  if (raw == null || raw === '') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function mapScheduledJobRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    label: row.label || '',
    agent: row.agent,
    projectPath: row.project_path || '',
    projectId: row.project_id || null,
    sessionId: row.session_id || null,
    model: row.model || null,
    reasoningEffort: row.reasoning_effort || null,
    mode: row.mode || 'ask',
    sandbox: row.sandbox || 'read-only',
    fastMode: Boolean(row.fast_mode),
    requireReply: Boolean(row.require_reply),
    deepseekDesktop: Boolean(row.deepseek_desktop),
    prompt: row.prompt,
    triggerType: row.trigger_type || 'at_time',
    runAt: row.run_at || null,
    minRemainingPct: row.min_remaining_pct == null ? null : Number(row.min_remaining_pct),
    onQuotaShortage: row.on_quota_shortage || 'wait_quota',
    fallback: safeJsonParse(row.fallback_json, null),
    status: row.status,
    activeRunId: row.active_run_id || null,
    resolvedSessionId: row.resolved_session_id || null,
    usedFallback: Boolean(row.used_fallback),
    nextCheckAt: row.next_check_at || null,
    waitReason: row.wait_reason || null,
    retryCount: Number(row.retry_count || 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at || null,
    finishedAt: row.finished_at || null,
  };
}

function mapPlanRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    goal: row.goal || '',
    specSummary: row.spec_summary || '',
    specArtifactId: row.spec_artifact_id || null,
    defaultProjectPath: row.default_project_path || '',
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at || null,
    finishedAt: row.finished_at || null,
  };
}

function mapPlanTaskRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    planId: row.plan_id,
    seq: Number(row.seq),
    title: row.title,
    prompt: row.prompt,
    dependsOn: safeJsonParse(row.depends_on_json, []),
    agent: row.agent,
    projectPath: row.project_path || '',
    projectId: row.project_id || null,
    sessionId: row.session_id || null,
    model: row.model || null,
    reasoningEffort: row.reasoning_effort || null,
    mode: row.mode || 'execute',
    sandbox: row.sandbox || 'workspace-write',
    fastMode: Boolean(row.fast_mode),
    requireReply: Boolean(row.require_reply),
    deepseekDesktop: Boolean(row.deepseek_desktop),
    triggerType: row.trigger_type || 'immediate',
    runAt: row.run_at || null,
    minRemainingPct: row.min_remaining_pct == null ? null : Number(row.min_remaining_pct),
    onQuotaShortage: row.on_quota_shortage || 'wait_quota',
    fallback: safeJsonParse(row.fallback_json, null),
    status: row.status,
    activeRunId: row.active_run_id || null,
    resolvedSessionId: row.resolved_session_id || null,
    usedFallback: Boolean(row.used_fallback),
    nextCheckAt: row.next_check_at || null,
    waitReason: row.wait_reason || null,
    outputSummary: row.output_summary || '',
    retryCount: Number(row.retry_count || 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at || null,
    finishedAt: row.finished_at || null,
  };
}

function createPlanScheduleRepo(db) {
  const stmts = {
    insertJob: db.prepare(`
      INSERT INTO scheduled_jobs (
        id, label, agent, project_path, project_id, session_id, model, reasoning_effort,
        mode, sandbox, fast_mode, require_reply, deepseek_desktop, prompt,
        trigger_type, run_at, min_remaining_pct, on_quota_shortage, fallback_json,
        status, active_run_id, resolved_session_id, used_fallback, next_check_at,
        wait_reason, retry_count, created_at, updated_at, started_at, finished_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?
      )
    `),
    getJob: db.prepare('SELECT * FROM scheduled_jobs WHERE id = ?'),
    updateJob: db.prepare(`
      UPDATE scheduled_jobs SET
        label = ?, agent = ?, project_path = ?, project_id = ?, session_id = ?,
        model = ?, reasoning_effort = ?, mode = ?, sandbox = ?, fast_mode = ?,
        require_reply = ?, deepseek_desktop = ?, prompt = ?,
        trigger_type = ?, run_at = ?, min_remaining_pct = ?, on_quota_shortage = ?, fallback_json = ?,
        status = ?, active_run_id = ?, resolved_session_id = ?, used_fallback = ?,
        next_check_at = ?, wait_reason = ?, retry_count = ?,
        updated_at = ?, started_at = ?, finished_at = ?
      WHERE id = ?
    `),

    insertPlan: db.prepare(`
      INSERT INTO plans (
        id, title, goal, spec_summary, spec_artifact_id, default_project_path,
        status, created_at, updated_at, started_at, finished_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    getPlan: db.prepare('SELECT * FROM plans WHERE id = ?'),
    updatePlan: db.prepare(`
      UPDATE plans SET
        title = ?, goal = ?, spec_summary = ?, spec_artifact_id = ?,
        default_project_path = ?, status = ?, updated_at = ?, started_at = ?, finished_at = ?
      WHERE id = ?
    `),

    insertTask: db.prepare(`
      INSERT INTO plan_tasks (
        id, plan_id, seq, title, prompt, depends_on_json,
        agent, project_path, project_id, session_id, model, reasoning_effort,
        mode, sandbox, fast_mode, require_reply, deepseek_desktop,
        trigger_type, run_at, min_remaining_pct, on_quota_shortage, fallback_json,
        status, active_run_id, resolved_session_id, used_fallback,
        next_check_at, wait_reason, output_summary, retry_count,
        created_at, updated_at, started_at, finished_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?
      )
    `),
    getTask: db.prepare('SELECT * FROM plan_tasks WHERE id = ?'),
    listTasksByPlan: db.prepare('SELECT * FROM plan_tasks WHERE plan_id = ? ORDER BY seq ASC, created_at ASC'),
    deleteTasksByPlan: db.prepare('DELETE FROM plan_tasks WHERE plan_id = ?'),
    updateTask: db.prepare(`
      UPDATE plan_tasks SET
        seq = ?, title = ?, prompt = ?, depends_on_json = ?,
        agent = ?, project_path = ?, project_id = ?, session_id = ?,
        model = ?, reasoning_effort = ?, mode = ?, sandbox = ?,
        fast_mode = ?, require_reply = ?, deepseek_desktop = ?,
        trigger_type = ?, run_at = ?, min_remaining_pct = ?, on_quota_shortage = ?, fallback_json = ?,
        status = ?, active_run_id = ?, resolved_session_id = ?, used_fallback = ?,
        next_check_at = ?, wait_reason = ?, output_summary = ?, retry_count = ?,
        updated_at = ?, started_at = ?, finished_at = ?
      WHERE id = ?
    `),
    listActivePlanTasks: db.prepare(`
      SELECT t.* FROM plan_tasks t
      INNER JOIN plans p ON p.id = t.plan_id
      WHERE p.status = 'running'
      ORDER BY p.created_at ASC, t.seq ASC
    `),
  };

  function createScheduledJob(input) {
    if (!input || !input.agent) throw new Error('agent is required');
    if (!input.prompt || !String(input.prompt).trim()) throw new Error('prompt is required');
    const id = input.id || makeId('sched');
    const now = nowIso();
    const projectPath = input.projectPath ? normalizeProjectPath(input.projectPath) : '';
    stmts.insertJob.run(
      id,
      String(input.label || '').trim(),
      String(input.agent).trim(),
      projectPath,
      input.projectId || null,
      input.sessionId || null,
      input.model || null,
      input.reasoningEffort || null,
      input.mode || 'ask',
      input.sandbox || (input.mode === 'execute' ? 'workspace-write' : 'read-only'),
      input.fastMode ? 1 : 0,
      input.requireReply ? 1 : 0,
      input.deepseekDesktop ? 1 : 0,
      String(input.prompt),
      input.triggerType || 'at_time',
      input.runAt || null,
      input.minRemainingPct == null || input.minRemainingPct === '' ? null : Number(input.minRemainingPct),
      input.onQuotaShortage || 'wait_quota',
      input.fallback ? JSON.stringify(input.fallback) : null,
      input.status || 'scheduled',
      input.activeRunId || null,
      input.resolvedSessionId || null,
      input.usedFallback ? 1 : 0,
      input.nextCheckAt || input.runAt || null,
      input.waitReason || null,
      Number(input.retryCount || 0),
      now,
      now,
      input.startedAt || null,
      input.finishedAt || null
    );
    return getScheduledJob(id);
  }

  function getScheduledJob(id) {
    return mapScheduledJobRow(stmts.getJob.get(id));
  }

  function updateScheduledJob(id, patch = {}) {
    const existing = getScheduledJob(id);
    if (!existing) throw new Error(`Scheduled job not found: ${id}`);
    const next = {
      ...existing,
      ...patch,
      projectPath:
        patch.projectPath !== undefined
          ? patch.projectPath
            ? normalizeProjectPath(patch.projectPath)
            : ''
          : existing.projectPath,
      updatedAt: nowIso(),
    };
    stmts.updateJob.run(
      String(next.label || ''),
      next.agent,
      next.projectPath,
      next.projectId || null,
      next.sessionId || null,
      next.model || null,
      next.reasoningEffort || null,
      next.mode || 'ask',
      next.sandbox || 'read-only',
      next.fastMode ? 1 : 0,
      next.requireReply ? 1 : 0,
      next.deepseekDesktop ? 1 : 0,
      String(next.prompt),
      next.triggerType || 'at_time',
      next.runAt || null,
      next.minRemainingPct == null || next.minRemainingPct === '' ? null : Number(next.minRemainingPct),
      next.onQuotaShortage || 'wait_quota',
      next.fallback ? JSON.stringify(next.fallback) : null,
      next.status,
      next.activeRunId || null,
      next.resolvedSessionId || null,
      next.usedFallback ? 1 : 0,
      next.nextCheckAt || null,
      next.waitReason || null,
      Number(next.retryCount || 0),
      next.updatedAt,
      next.startedAt || null,
      next.finishedAt || null,
      id
    );
    return getScheduledJob(id);
  }

  function listScheduledJobs({ status, statuses, agent, limit = 100 } = {}) {
    const clauses = [];
    const params = [];
    if (status) {
      clauses.push('status = ?');
      params.push(status);
    } else if (Array.isArray(statuses) && statuses.length > 0) {
      clauses.push(`status IN (${statuses.map(() => '?').join(', ')})`);
      params.push(...statuses);
    }
    if (agent) {
      clauses.push('agent = ?');
      params.push(agent);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(Math.max(1, Math.min(Number(limit) || 100, 500)));
    const rows = db
      .prepare(`SELECT * FROM scheduled_jobs ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params);
    return rows.map(mapScheduledJobRow);
  }

  function insertTaskRow(planId, task, index, defaultProjectPath) {
    const id = task.id || makeId('ptask');
    const now = nowIso();
    const rawPath = task.projectPath || defaultProjectPath || '';
    const projectPath = rawPath ? normalizeProjectPath(rawPath) : '';
    const deps = Array.isArray(task.dependsOn) ? task.dependsOn : [];
    const requireReply = task.requireReply === undefined ? true : Boolean(task.requireReply);
    stmts.insertTask.run(
      id,
      planId,
      Number(task.seq || index + 1),
      String(task.title || `任务 ${index + 1}`).trim(),
      String(task.prompt || ''),
      JSON.stringify(deps),
      String(task.agent || 'codex').trim(),
      projectPath,
      task.projectId || null,
      task.sessionId || null,
      task.model || null,
      task.reasoningEffort || null,
      task.mode || 'execute',
      task.sandbox || (task.mode === 'review' ? 'read-only' : 'workspace-write'),
      task.fastMode ? 1 : 0,
      requireReply ? 1 : 0,
      task.deepseekDesktop ? 1 : 0,
      task.triggerType || 'immediate',
      task.runAt || null,
      task.minRemainingPct == null || task.minRemainingPct === '' ? null : Number(task.minRemainingPct),
      task.onQuotaShortage || 'wait_quota',
      task.fallback ? JSON.stringify(task.fallback) : null,
      task.status || 'pending',
      task.activeRunId || null,
      task.resolvedSessionId || null,
      task.usedFallback ? 1 : 0,
      task.nextCheckAt || task.runAt || null,
      task.waitReason || null,
      String(task.outputSummary || ''),
      Number(task.retryCount || 0),
      now,
      now,
      task.startedAt || null,
      task.finishedAt || null
    );
    return id;
  }

  function createPlan(planInput, tasksInput = []) {
    if (!planInput || !planInput.title || !String(planInput.title).trim()) {
      throw new Error('Plan title is required');
    }
    const id = planInput.id || makeId('plan');
    const now = nowIso();
    const defaultProjectPath = planInput.defaultProjectPath
      ? normalizeProjectPath(planInput.defaultProjectPath)
      : '';
    stmts.insertPlan.run(
      id,
      String(planInput.title).trim(),
      String(planInput.goal || '').trim(),
      String(planInput.specSummary || '').trim(),
      planInput.specArtifactId || null,
      defaultProjectPath,
      planInput.status || 'draft',
      now,
      now,
      planInput.startedAt || null,
      planInput.finishedAt || null
    );

    for (let i = 0; i < tasksInput.length; i += 1) {
      insertTaskRow(id, tasksInput[i], i, defaultProjectPath);
    }

    return {
      plan: getPlan(id),
      tasks: listPlanTasks(id),
    };
  }

  function getPlan(id) {
    return mapPlanRow(stmts.getPlan.get(id));
  }

  function listPlans({ status, limit = 100 } = {}) {
    const clauses = [];
    const params = [];
    if (status) {
      clauses.push('status = ?');
      params.push(status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(Math.max(1, Math.min(Number(limit) || 100, 500)));
    const rows = db
      .prepare(`SELECT * FROM plans ${where} ORDER BY updated_at DESC, created_at DESC LIMIT ?`)
      .all(...params);
    return rows.map(mapPlanRow);
  }

  function updatePlan(id, patch = {}) {
    const existing = getPlan(id);
    if (!existing) throw new Error(`Plan not found: ${id}`);
    const next = {
      ...existing,
      ...patch,
      defaultProjectPath:
        patch.defaultProjectPath !== undefined
          ? patch.defaultProjectPath
            ? normalizeProjectPath(patch.defaultProjectPath)
            : ''
          : existing.defaultProjectPath,
      updatedAt: nowIso(),
    };
    stmts.updatePlan.run(
      String(next.title).trim(),
      String(next.goal || ''),
      String(next.specSummary || ''),
      next.specArtifactId || null,
      next.defaultProjectPath,
      next.status,
      next.updatedAt,
      next.startedAt || null,
      next.finishedAt || null,
      id
    );
    return getPlan(id);
  }

  function replacePlanTasks(planId, tasksInput = []) {
    const plan = getPlan(planId);
    if (!plan) throw new Error(`Plan not found: ${planId}`);
    stmts.deleteTasksByPlan.run(planId);
    for (let i = 0; i < tasksInput.length; i += 1) {
      insertTaskRow(planId, tasksInput[i], i, plan.defaultProjectPath);
    }
    updatePlan(planId, {});
    return listPlanTasks(planId);
  }

  function getPlanTask(id) {
    return mapPlanTaskRow(stmts.getTask.get(id));
  }

  function listPlanTasks(planId) {
    return stmts.listTasksByPlan.all(planId).map(mapPlanTaskRow);
  }

  function updatePlanTask(id, patch = {}) {
    const existing = getPlanTask(id);
    if (!existing) throw new Error(`Plan task not found: ${id}`);
    const next = {
      ...existing,
      ...patch,
      projectPath:
        patch.projectPath !== undefined
          ? patch.projectPath
            ? normalizeProjectPath(patch.projectPath)
            : ''
          : existing.projectPath,
      updatedAt: nowIso(),
    };
    stmts.updateTask.run(
      Number(next.seq),
      String(next.title).trim(),
      String(next.prompt),
      JSON.stringify(Array.isArray(next.dependsOn) ? next.dependsOn : []),
      next.agent,
      next.projectPath,
      next.projectId || null,
      next.sessionId || null,
      next.model || null,
      next.reasoningEffort || null,
      next.mode || 'execute',
      next.sandbox || 'workspace-write',
      next.fastMode ? 1 : 0,
      next.requireReply ? 1 : 0,
      next.deepseekDesktop ? 1 : 0,
      next.triggerType || 'immediate',
      next.runAt || null,
      next.minRemainingPct == null || next.minRemainingPct === '' ? null : Number(next.minRemainingPct),
      next.onQuotaShortage || 'wait_quota',
      next.fallback ? JSON.stringify(next.fallback) : null,
      next.status,
      next.activeRunId || null,
      next.resolvedSessionId || null,
      next.usedFallback ? 1 : 0,
      next.nextCheckAt || null,
      next.waitReason || null,
      String(next.outputSummary || ''),
      Number(next.retryCount || 0),
      next.updatedAt,
      next.startedAt || null,
      next.finishedAt || null,
      id
    );
    return getPlanTask(id);
  }

  function listActivePlanTasks() {
    return stmts.listActivePlanTasks.all().map(mapPlanTaskRow);
  }

  return {
    createScheduledJob,
    getScheduledJob,
    updateScheduledJob,
    listScheduledJobs,
    createPlan,
    getPlan,
    listPlans,
    updatePlan,
    replacePlanTasks,
    getPlanTask,
    listPlanTasks,
    updatePlanTask,
    listActivePlanTasks,
  };
}

module.exports = {
  createPlanScheduleRepo,
};
