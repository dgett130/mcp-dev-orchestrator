// Context manager — manages shared state between agents.
// Maintains an in-memory cache keyed by issueId and uses the SQLite DB layer
// for durable persistence. All mutating methods write through to the DB so
// that state survives process restarts.

import { randomUUID } from "node:crypto";
import type {
  SharedContext,
  Task,
  TaskType,
  TaskStatus,
  AgentRole,
  Artifact,
  ArchitectureDesign,
  ProjectContext,
} from "../types/index.js";
import {
  saveContext,
  loadContext,
  loadAllContexts,
  saveTasks,
  loadTasks,
  updateTaskInDb,
  saveArtifact,
  loadArtifacts,
  type TaskRow,
} from "./db.js";

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Reconstruct a typed Task from a raw DB row (JSON fields are stored as strings). */
function rowToTask(row: TaskRow): Task {
  return {
    id: row.id,
    type: row.type as TaskType,
    title: row.title,
    description: row.description,
    assignedTo: row.assigned_to as AgentRole,
    status: row.status as TaskStatus,
    dependencies: row.dependencies ? (JSON.parse(row.dependencies) as string[]) : [],
    input: row.input ? (JSON.parse(row.input) as Record<string, unknown>) : {},
    output: row.output ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// ---------------------------------------------------------------------------
// ContextManager
// ---------------------------------------------------------------------------

export class ContextManager {
  /** In-memory cache: issueId → SharedContext */
  private readonly cache = new Map<string, SharedContext>();

  /** In-memory digest cache: issueId → digest string (not persisted to SQLite). */
  private readonly digestCache = new Map<string, string>();

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /** Create a brand-new context for issueId, persisting it to the DB immediately. */
  create(issueId: string): SharedContext {
    const ctx: SharedContext = {
      issueId,
      tasks: [],
      artifacts: [],
      decisions: [],
    };
    this.cache.set(issueId, ctx);
    saveContext(issueId);
    return ctx;
  }

  /**
   * Load context from in-memory cache, falling back to the DB.
   * Returns undefined if no context exists for the given issueId.
   */
  get(issueId: string): SharedContext | undefined {
    // Fast path: return cached version
    if (this.cache.has(issueId)) {
      return this.cache.get(issueId);
    }

    // Slow path: hydrate from DB
    const row = loadContext(issueId);
    if (!row) return undefined;

    const taskRows = loadTasks(issueId);
    const artifactRows = loadArtifacts(issueId);

    const ctx: SharedContext = {
      issueId: row.issue_id,
      architecture: row.architecture
        ? (JSON.parse(row.architecture) as ArchitectureDesign)
        : undefined,
      tasks: taskRows.map(rowToTask),
      artifacts: artifactRows.map(ar => ({
        id: ar.id,
        taskId: ar.task_id,
        type: ar.type as Artifact["type"],
        path: ar.path,
        content: ar.content,
        createdBy: ar.created_by as AgentRole,
        createdAt: ar.created_at,
      })),
      decisions: row.decisions ? (JSON.parse(row.decisions) as string[]) : [],
    };

    this.cache.set(issueId, ctx);
    return ctx;
  }

  /** Get context if it exists, otherwise create a new one. */
  getOrCreate(issueId: string): SharedContext {
    return this.get(issueId) ?? this.create(issueId);
  }

  // -------------------------------------------------------------------------
  // Architecture
  // -------------------------------------------------------------------------

  /** Persist an architectural design to the given context. */
  setArchitecture(issueId: string, design: ArchitectureDesign): void {
    const ctx = this.getOrCreate(issueId);
    ctx.architecture = design;
    saveContext(issueId, JSON.stringify(design));
  }

  // -------------------------------------------------------------------------
  // Project context (in-memory only — re-scannable, not persisted to SQLite)
  // -------------------------------------------------------------------------

  /**
   * Store a scanned project context on the shared context for issueId.
   * The project context is intentionally not persisted to SQLite because it
   * can always be rebuilt by re-running scan_project. Keeping it in-memory
   * avoids storing potentially large file contents in the database.
   */
  setProjectContext(issueId: string, projectContext: ProjectContext): void {
    const ctx = this.getOrCreate(issueId);
    ctx.projectContext = projectContext;
  }

  // -------------------------------------------------------------------------
  // Project digest (in-memory only — cheaper than full project context)
  // -------------------------------------------------------------------------

  /**
   * Store a pre-generated project digest string on this issue's context.
   * The digest is intentionally not persisted to SQLite: it lives on disk at
   * `{projectRoot}/.dev-orchestrator/project-digest.md` and can be reloaded
   * via `loadDigest()` at any time.
   */
  setProjectDigest(issueId: string, digest: string): void {
    this.digestCache.set(issueId, digest);
  }

  /**
   * Return the in-memory digest for this issue, or null if not yet loaded.
   */
  getProjectDigest(issueId: string): string | null {
    return this.digestCache.get(issueId) ?? null;
  }

  // -------------------------------------------------------------------------
  // Tasks
  // -------------------------------------------------------------------------

  /**
   * Add a new task to the context.
   * The ID is auto-generated as the first 8 characters of a UUIDv4.
   * The supplied partial task is merged with generated timestamps and a
   * default status of "pending".
   */
  addTask(
    issueId: string,
    task: Omit<Task, "id" | "createdAt" | "updatedAt" | "status"> & { status?: TaskStatus }
  ): Task {
    const ctx = this.getOrCreate(issueId);

    const now = new Date().toISOString();
    const fullTask: Task = {
      id: randomUUID().slice(0, 8),
      status: task.status ?? "pending",
      createdAt: now,
      updatedAt: now,
      ...task,
    };

    ctx.tasks.push(fullTask);

    // Persist to DB (upsert semantics handle both insert and re-add edge cases)
    saveTasks(issueId, [
      {
        id: fullTask.id,
        type: fullTask.type,
        title: fullTask.title,
        description: fullTask.description,
        assignedTo: fullTask.assignedTo,
        status: fullTask.status,
        dependencies: fullTask.dependencies,
        input: fullTask.input,
        output: fullTask.output,
      },
    ]);

    return fullTask;
  }

  /**
   * Update the status and/or output of an existing task.
   * Updates both the in-memory cache and the DB.
   */
  updateTask(
    issueId: string,
    taskId: string,
    update: { status?: TaskStatus; output?: string }
  ): void {
    const ctx = this.getOrCreate(issueId);
    const task = ctx.tasks.find(t => t.id === taskId);
    if (!task) {
      throw new Error(`Task ${taskId} not found in context ${issueId}`);
    }

    if (update.status !== undefined) task.status = update.status;
    if (update.output !== undefined) task.output = update.output;
    task.updatedAt = new Date().toISOString();

    updateTaskInDb(taskId, task.status, task.output);
  }

  // -------------------------------------------------------------------------
  // Artifacts
  // -------------------------------------------------------------------------

  /**
   * Add an artifact produced by an agent.
   * The ID is auto-generated; the caller does not need to provide one.
   */
  addArtifact(
    issueId: string,
    artifact: Omit<Artifact, "id" | "createdAt"> & { taskId: string }
  ): Artifact {
    const ctx = this.getOrCreate(issueId);

    const full: Artifact = {
      id: randomUUID().slice(0, 8),
      createdAt: new Date().toISOString(),
      ...artifact,
    };

    ctx.artifacts.push(full);

    saveArtifact({
      id: full.id,
      taskId: full.taskId,
      issueId,
      type: full.type,
      path: full.path,
      content: full.content,
      createdBy: full.createdBy,
    });

    return full;
  }

  // -------------------------------------------------------------------------
  // Summary
  // -------------------------------------------------------------------------

  /**
   * Generate a Markdown summary of the current state for an issue.
   * Useful for providing context to agents or displaying in the MCP client.
   */
  getSummary(issueId: string): string {
    const ctx = this.get(issueId);
    if (!ctx) return `No context found for issue \`${issueId}\`.`;

    const tasksByStatus = ctx.tasks.reduce<Record<string, Task[]>>((acc, t) => {
      (acc[t.status] ??= []).push(t);
      return acc;
    }, {});

    const statusEmoji: Record<string, string> = {
      pending: "[ ]",
      in_progress: "[~]",
      completed: "[x]",
      failed: "[!]",
      review: "[?]",
    };

    const lines: string[] = [
      `# Context: ${issueId}`,
      "",
    ];

    // Architecture overview
    if (ctx.architecture) {
      lines.push("## Architecture", "", ctx.architecture.overview, "");
      if (ctx.architecture.techDecisions.length > 0) {
        lines.push("**Key decisions:**");
        for (const td of ctx.architecture.techDecisions) {
          lines.push(`- **${td.area}**: ${td.decision}`);
        }
        lines.push("");
      }
    } else {
      lines.push("## Architecture", "", "_Not yet designed._", "");
    }

    // Tasks
    lines.push("## Tasks", "");
    if (ctx.tasks.length === 0) {
      lines.push("_No tasks created yet._", "");
    } else {
      for (const [status, tasks] of Object.entries(tasksByStatus)) {
        const marker = statusEmoji[status] ?? `[${status}]`;
        for (const t of tasks) {
          lines.push(`${marker} **[${t.type}]** ${t.title} — assigned to \`${t.assignedTo}\``);
        }
      }
      lines.push("");

      // Compact stats line
      const stats = Object.entries(tasksByStatus)
        .map(([s, ts]) => `${ts.length} ${s}`)
        .join(", ");
      lines.push(`_Total: ${ctx.tasks.length} tasks (${stats})_`, "");
    }

    // Decisions
    if (ctx.decisions.length > 0) {
      lines.push("## Decisions", "");
      for (const d of ctx.decisions) {
        lines.push(`- ${d}`);
      }
      lines.push("");
    }

    // Artifacts
    if (ctx.artifacts.length > 0) {
      lines.push("## Artifacts", "");
      for (const a of ctx.artifacts) {
        lines.push(`- \`${a.path}\` (${a.type}) — by \`${a.createdBy}\``);
      }
      lines.push("");
    }

    return lines.join("\n");
  }

  // -------------------------------------------------------------------------
  // Artifact queries
  // -------------------------------------------------------------------------

  /**
   * Return all artifacts for a specific task within an issue.
   * Pulls from the in-memory cache (which is always populated when the context
   * is loaded), so no additional DB round-trip is needed.
   */
  getArtifactsForTask(issueId: string, taskId: string): Artifact[] {
    const context = this.get(issueId);
    if (!context) return [];
    return context.artifacts.filter(a => a.taskId === taskId);
  }

  // -------------------------------------------------------------------------
  // Listing (used by list_issues tool)
  // -------------------------------------------------------------------------

  /**
   * Return a lightweight summary of all known issues, loaded from the DB.
   * Only DB rows are returned; in-memory-only contexts that were never
   * persisted will not appear here (this should not happen in normal usage
   * because create() always persists immediately).
   */
  listAll(): {
    issueId: string;
    taskCount: number;
    completedCount: number;
    updatedAt: string;
  }[] {
    const rows = loadAllContexts();
    return rows.map(row => {
      // Load tasks for count; prefer cache to avoid redundant DB queries
      const ctx = this.cache.get(row.issue_id);
      const tasks = ctx ? ctx.tasks : loadTasks(row.issue_id).map(rowToTask);
      return {
        issueId: row.issue_id,
        taskCount: tasks.length,
        completedCount: tasks.filter(t => t.status === "completed").length,
        updatedAt: row.updated_at,
      };
    });
  }
}
