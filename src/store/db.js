'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL UNIQUE COLLATE NOCASE,
  source TEXT NOT NULL DEFAULT 'manual',
  created_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  project_path TEXT NOT NULL,
  session_id TEXT,
  mode TEXT NOT NULL DEFAULT 'ask',
  sandbox TEXT NOT NULL DEFAULT 'read-only',
  prompt TEXT NOT NULL,
  output_text TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued',
  depth INTEGER NOT NULL DEFAULT 0,
  parent_run_id TEXT,
  workflow_id TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  error_message TEXT,
  meta_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_runs_agent_status ON runs(agent, status);
CREATE INDEX IF NOT EXISTS idx_runs_workflow ON runs(workflow_id);
CREATE INDEX IF NOT EXISTS idx_runs_started_at ON runs(started_at DESC);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  project_path TEXT NOT NULL,
  workflow_id TEXT,
  run_id TEXT,
  author_agent TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_artifacts_project ON artifacts(project_path COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_artifacts_workflow ON artifacts(workflow_id);
CREATE INDEX IF NOT EXISTS idx_artifacts_created_at ON artifacts(created_at DESC);

CREATE TABLE IF NOT EXISTS workflows (
  id TEXT PRIMARY KEY,
  project_path TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'drafting',
  plan_artifact_id TEXT,
  review_artifact_id TEXT,
  revised_artifact_id TEXT,
  execution_run_id TEXT,
  recommended_executor TEXT,
  approved_executor TEXT,
  approved_sandbox TEXT,
  approval_note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_workflows_status ON workflows(status);
CREATE INDEX IF NOT EXISTS idx_workflows_updated_at ON workflows(updated_at DESC);

CREATE TABLE IF NOT EXISTS quota_settings (
  agent TEXT PRIMARY KEY,
  five_hour_limit INTEGER,
  weekly_limit INTEGER,
  warn_threshold_pct REAL NOT NULL DEFAULT 15,
  manual_override_json TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  goal TEXT NOT NULL DEFAULT '',
  spec_summary TEXT NOT NULL DEFAULT '',
  spec_artifact_id TEXT,
  default_project_path TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_plans_status ON plans(status);
CREATE INDEX IF NOT EXISTS idx_plans_updated_at ON plans(updated_at DESC);

CREATE TABLE IF NOT EXISTS plan_tasks (
  id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  agent TEXT NOT NULL,
  project_path TEXT NOT NULL DEFAULT '',
  project_id TEXT,
  session_id TEXT,
  model TEXT,
  reasoning_effort TEXT,
  mode TEXT NOT NULL DEFAULT 'execute',
  sandbox TEXT NOT NULL DEFAULT 'workspace-write',
  fast_mode INTEGER NOT NULL DEFAULT 0,
  require_reply INTEGER NOT NULL DEFAULT 1,
  deepseek_desktop INTEGER NOT NULL DEFAULT 0,
  trigger_type TEXT NOT NULL DEFAULT 'immediate',
  run_at TEXT,
  min_remaining_pct REAL,
  on_quota_shortage TEXT NOT NULL DEFAULT 'wait_quota',
  fallback_json TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  active_run_id TEXT,
  resolved_session_id TEXT,
  used_fallback INTEGER NOT NULL DEFAULT 0,
  next_check_at TEXT,
  wait_reason TEXT,
  output_summary TEXT NOT NULL DEFAULT '',
  retry_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  FOREIGN KEY (plan_id) REFERENCES plans(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_plan_tasks_plan ON plan_tasks(plan_id, seq);
CREATE INDEX IF NOT EXISTS idx_plan_tasks_status ON plan_tasks(status);

CREATE TABLE IF NOT EXISTS scheduled_jobs (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL DEFAULT '',
  agent TEXT NOT NULL,
  project_path TEXT NOT NULL DEFAULT '',
  project_id TEXT,
  session_id TEXT,
  model TEXT,
  reasoning_effort TEXT,
  mode TEXT NOT NULL DEFAULT 'ask',
  sandbox TEXT NOT NULL DEFAULT 'read-only',
  fast_mode INTEGER NOT NULL DEFAULT 0,
  require_reply INTEGER NOT NULL DEFAULT 0,
  deepseek_desktop INTEGER NOT NULL DEFAULT 0,
  prompt TEXT NOT NULL,
  trigger_type TEXT NOT NULL DEFAULT 'at_time',
  run_at TEXT,
  min_remaining_pct REAL,
  on_quota_shortage TEXT NOT NULL DEFAULT 'wait_quota',
  fallback_json TEXT,
  status TEXT NOT NULL DEFAULT 'scheduled',
  active_run_id TEXT,
  resolved_session_id TEXT,
  used_fallback INTEGER NOT NULL DEFAULT 0,
  next_check_at TEXT,
  wait_reason TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_scheduled_jobs_status ON scheduled_jobs(status);
CREATE INDEX IF NOT EXISTS idx_scheduled_jobs_next_check ON scheduled_jobs(next_check_at);
`;

function openDatabase(dbPath) {
  if (dbPath && dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath || ':memory:');
  if (dbPath && dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA busy_timeout = 5000;');
  }
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA_SQL);
  return db;
}

module.exports = {
  openDatabase,
  SCHEMA_SQL,
};
