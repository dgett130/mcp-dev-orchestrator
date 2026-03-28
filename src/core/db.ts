// SQLite database layer for persistence.
// Manages the three core tables: contexts, tasks, and artifacts.
// Call initDb() once at startup; all other functions require the DB to be
// initialized and will throw if called beforehand.

import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

let db: Database.Database;

// ---------------------------------------------------------------------------
// Initialization
// ---------------------------------------------------------------------------

export function initDb(): Database.Database {
  const dbPath = process.env.MCP_DB_PATH || "./data/orchestrator.db";
  mkdirSync(dirname(dbPath), { recursive: true });

  db = new Database(dbPath);
  db.pragma("journal_mode = WAL");

  db.exec(`
    CREATE TABLE IF NOT EXISTS contexts (
      issue_id   TEXT PRIMARY KEY,
      architecture TEXT,
      decisions  TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id          TEXT PRIMARY KEY,
      issue_id    TEXT NOT NULL,
      type        TEXT NOT NULL,
      title       TEXT NOT NULL,
      description TEXT NOT NULL,
      assigned_to TEXT NOT NULL,
      status      TEXT NOT NULL DEFAULT 'pending',
      dependencies TEXT,
      input       TEXT,
      output      TEXT,
      created_at  TEXT DEFAULT (datetime('now')),
      updated_at  TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (issue_id) REFERENCES contexts(issue_id)
    );

    CREATE TABLE IF NOT EXISTS artifacts (
      id         TEXT PRIMARY KEY,
      task_id    TEXT NOT NULL,
      issue_id   TEXT NOT NULL,
      type       TEXT NOT NULL,
      path       TEXT NOT NULL,
      content    TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  return db;
}

export function getDb(): Database.Database {
  if (!db) throw new Error("Database not initialized. Call initDb() first.");
  return db;
}

// ---------------------------------------------------------------------------
// Context operations
// ---------------------------------------------------------------------------

export function saveContext(
  issueId: string,
  architecture?: string,
  decisions?: string[]
): void {
  const d = getDb();
  d.prepare(`
    INSERT INTO contexts (issue_id, architecture, decisions)
    VALUES (?, ?, ?)
    ON CONFLICT(issue_id) DO UPDATE SET
      architecture = COALESCE(?, architecture),
      decisions    = COALESCE(?, decisions),
      updated_at   = datetime('now')
  `).run(
    issueId,
    architecture ?? null,
    decisions ? JSON.stringify(decisions) : null,
    architecture ?? null,
    decisions ? JSON.stringify(decisions) : null
  );
}

export function loadContext(issueId: string):
  | { issue_id: string; architecture: string | null; decisions: string | null }
  | undefined {
  const d = getDb();
  return d
    .prepare("SELECT * FROM contexts WHERE issue_id = ?")
    .get(issueId) as
    | { issue_id: string; architecture: string | null; decisions: string | null }
    | undefined;
}

export function loadAllContexts(): {
  issue_id: string;
  architecture: string | null;
  decisions: string | null;
  created_at: string;
  updated_at: string;
}[] {
  const d = getDb();
  return d
    .prepare("SELECT * FROM contexts ORDER BY updated_at DESC")
    .all() as {
    issue_id: string;
    architecture: string | null;
    decisions: string | null;
    created_at: string;
    updated_at: string;
  }[];
}

// ---------------------------------------------------------------------------
// Task operations
// ---------------------------------------------------------------------------

export interface TaskRow {
  id: string;
  issue_id: string;
  type: string;
  title: string;
  description: string;
  assigned_to: string;
  status: string;
  dependencies: string | null; // JSON-serialized string[]
  input: string | null;        // JSON-serialized Record<string, unknown>
  output: string | null;
  created_at: string;
  updated_at: string;
}

export function saveTasks(
  issueId: string,
  tasks: {
    id: string;
    type: string;
    title: string;
    description: string;
    assignedTo: string;
    status: string;
    dependencies: string[];
    input: Record<string, unknown>;
    output?: string;
  }[]
): void {
  const d = getDb();
  const stmt = d.prepare(`
    INSERT INTO tasks (id, issue_id, type, title, description, assigned_to, status, dependencies, input, output)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      status     = ?,
      output     = COALESCE(?, output),
      updated_at = datetime('now')
  `);

  const transaction = d.transaction(() => {
    for (const t of tasks) {
      stmt.run(
        t.id,
        issueId,
        t.type,
        t.title,
        t.description,
        t.assignedTo,
        t.status,
        JSON.stringify(t.dependencies),
        JSON.stringify(t.input),
        t.output ?? null,
        // ON CONFLICT update columns
        t.status,
        t.output ?? null
      );
    }
  });
  transaction();
}

export function loadTasks(issueId: string): TaskRow[] {
  const d = getDb();
  return d
    .prepare("SELECT * FROM tasks WHERE issue_id = ? ORDER BY created_at")
    .all(issueId) as TaskRow[];
}

export function updateTaskInDb(
  taskId: string,
  status: string,
  output?: string
): void {
  const d = getDb();
  d.prepare(`
    UPDATE tasks
    SET status     = ?,
        output     = COALESCE(?, output),
        updated_at = datetime('now')
    WHERE id = ?
  `).run(status, output ?? null, taskId);
}

// ---------------------------------------------------------------------------
// Artifact operations
// ---------------------------------------------------------------------------

export interface ArtifactRow {
  id: string;
  task_id: string;
  issue_id: string;
  type: string;
  path: string;
  content: string;
  created_by: string;
  created_at: string;
}

export function saveArtifact(artifact: {
  id: string;
  taskId: string;
  issueId: string;
  type: string;
  path: string;
  content: string;
  createdBy: string;
}): void {
  const d = getDb();
  d.prepare(`
    INSERT INTO artifacts (id, task_id, issue_id, type, path, content, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    artifact.id,
    artifact.taskId,
    artifact.issueId,
    artifact.type,
    artifact.path,
    artifact.content,
    artifact.createdBy
  );
}

export function loadArtifacts(issueId: string): ArtifactRow[] {
  const d = getDb();
  return d
    .prepare(
      "SELECT * FROM artifacts WHERE issue_id = ? ORDER BY created_at"
    )
    .all(issueId) as ArtifactRow[];
}
