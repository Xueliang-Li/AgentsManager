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
