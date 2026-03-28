/**
 * src/tools/dev-workflow.ts
 *
 * Registers all 12 MCP tools on the server instance. Each tool maps to a
 * stage in the multi-agent development pipeline:
 *
 *   scan_project      → Scan an existing project to build rich codebase context
 *   analyze_issue     → Orchestrator decomposes requirements into tasks
 *   design_architecture → Architect produces a full architecture design
 *   execute_task      → Run a single task via its assigned agent
 *   execute_parallel  → Run multiple independent tasks concurrently
 *   review_code       → Reviewer audits completed code artifacts
 *   get_context       → Dump current shared context as Markdown
 *   run_pipeline      → Full end-to-end pipeline in one call
 *   list_issues       → List all tracked issues with task counts
 *   apply_artifacts   → Write generated artifacts to the filesystem
 *   export_project    → Export all artifacts as a project structure on disk
 *   auto_fix          → Re-run failed/review tasks with reviewer feedback
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { writeFileSync, mkdirSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ContextManager } from "../core/context.js";
import { runAgentJSON } from "../agents/runner.js";
import { scanProject } from "../core/scanner.js";
import { generateDigest, saveDigest, loadDigest, updateDigest } from "../core/digest.js";
import { loadAllContexts, loadTasks } from "../core/db.js";
import type {
  Task,
  TaskType,
  TaskStatus,
  AgentRole,
  ArchitectureDesign,
  Artifact,
  ProjectContext,
  DigestUpdate,
} from "../types/index.js";

// ---------------------------------------------------------------------------
// Internal types for agent response shapes
// ---------------------------------------------------------------------------

/** Shape returned by the orchestrator agent for analyze_issue. */
interface OrchestratorResponse {
  analysis: string;
  tasks: {
    type: TaskType;
    title: string;
    description: string;
    assignedTo: AgentRole;
    dependencies: string[];
    priority: number;
  }[];
}

/** Shape returned by frontend/backend agents — files + metadata. */
interface DeveloperResponse {
  approach: string;
  files: { path: string; content: string; type: string }[];
  notes: string;
  questionsForArchitect: string[];
}

/** Shape returned by the reviewer agent. */
interface ReviewerResponse {
  approved: boolean;
  summary: string;
  issues: {
    severity: string;
    file: string;
    description: string;
    suggestion: string;
  }[];
  testCoverage: string;
  securityNotes: string;
}

// ---------------------------------------------------------------------------
// Dependency-satisfaction helper
// ---------------------------------------------------------------------------

/**
 * Returns true when every task title listed in `task.dependencies` matches
 * a completed task in the context.
 *
 * Dependencies in the orchestrator response are expressed as title strings,
 * so we match against task.title (case-insensitive for resilience).
 */
function areDependenciesSatisfied(task: Task, allTasks: Task[]): boolean {
  if (task.dependencies.length === 0) return true;

  const completedTitles = new Set(
    allTasks
      .filter(t => t.status === "completed")
      .map(t => t.title.toLowerCase())
  );

  return task.dependencies.every(dep => completedTitles.has(dep.toLowerCase()));
}

// ---------------------------------------------------------------------------
// Prompt-building helpers
// ---------------------------------------------------------------------------

/**
 * Serialize the most relevant parts of a shared issue context into a prompt
 * string (issue ID, tasks, architecture). This is a lightweight section that
 * accompanies every agent call regardless of whether a project digest is used.
 */
function buildIssueContextPrompt(
  issueId: string,
  tasks: Task[],
  architecture?: ArchitectureDesign
): string {
  const lines: string[] = [`Issue ID: ${issueId}`, ""];

  if (architecture) {
    lines.push("## Architecture Overview", architecture.overview, "");

    if (architecture.components.length > 0) {
      lines.push("## Components");
      for (const c of architecture.components) {
        lines.push(`- **${c.name}** (${c.type}): ${c.responsibility}`);
      }
      lines.push("");
    }

    if (architecture.interfaces.length > 0) {
      lines.push("## Interface Contracts");
      for (const iface of architecture.interfaces) {
        lines.push(`### ${iface.name} (${iface.type})`, iface.contract, "");
      }
    }

    if (architecture.techDecisions.length > 0) {
      lines.push("## Technology Decisions");
      for (const td of architecture.techDecisions) {
        lines.push(`- **${td.area}**: ${td.decision} — ${td.rationale}`);
      }
      lines.push("");
    }
  }

  if (tasks.length > 0) {
    lines.push("## Tasks");
    for (const t of tasks) {
      lines.push(
        `- [${t.status}] **${t.title}** (${t.type}, assigned to ${t.assignedTo}): ${t.description}`
      );
    }
    lines.push("");
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Project context prompt helpers
// ---------------------------------------------------------------------------

/**
 * Extract the Spring Boot-specific framework context sections from a digest.
 *
 * When a digest contains "4b. Database Schema" and/or "4c. Application Layers"
 * sections, this function pulls them out and wraps them in a prominent block
 * that is prepended to every backend agent call. This ensures agents cannot
 * miss the existing schema and layer information before generating any code.
 *
 * Returns an empty string for non-Spring-Boot projects or when the digest
 * does not contain either section.
 */
export function extractFrameworkContext(digest: string): string {
  // Locate the start of section 4b (Database Schema)
  const schema4b = digest.indexOf("## 4b.");
  // Locate the start of section 4c (Application Layers)
  const layers4c = digest.indexOf("## 4c.");
  // Locate the start of section 5 (Conventions) — our stop marker
  const section5 = digest.indexOf("## 5.");

  // Neither framework section is present — not a Spring Boot digest.
  if (schema4b === -1 && layers4c === -1) return "";

  // Determine the slice range: from the earliest framework section to section 5.
  const start = schema4b !== -1
    ? (layers4c !== -1 ? Math.min(schema4b, layers4c) : schema4b)
    : layers4c;
  const end = section5 !== -1 ? section5 : digest.length;

  const frameworkContent = digest.slice(start, end).trim();
  if (!frameworkContent) return "";

  return [
    "## SPRING BOOT FRAMEWORK CONTEXT",
    "> The sections below describe what ALREADY EXISTS in this codebase.",
    "> Read every item carefully before generating any code.",
    "> Violating these constraints will produce conflicting schema or duplicate classes.",
    "",
    frameworkContent,
    "",
  ].join("\n");
}

/**
 * Build the codebase context block that is prepended to agent prompts.
 *
 * When a digest is available it is used directly (compact, ~2k tokens).
 * When no digest exists the full ProjectContext is serialised instead,
 * preserving the original behaviour for callers that skip scan_project.
 *
 * The `projectContext` parameter is only consulted when `digest` is null.
 */
function buildContextPrompt(
  digest: string | null,
  projectContext: ProjectContext | null
): string {
  if (digest) {
    return [
      digest,
      "",
      "---",
      "**IMPORTANT**: Follow the existing project conventions, patterns, and architecture above.",
      "Generate code that integrates with the existing codebase.",
      "Use the same import style, naming conventions, and patterns shown in the digest.",
      "Use only the libraries already listed in the dependencies.",
      "",
    ].join("\n");
  }

  if (!projectContext) return "";

  // Fallback: full project context serialisation (original behaviour)
  const lines: string[] = [
    "## Existing Project Context",
    "",
    `**Project**: ${projectContext.name}`,
    `**Tech Stack**: ${projectContext.techStack.join(", ")}`,
  ];

  if (projectContext.framework) {
    lines.push(`**Framework**: ${projectContext.framework}`);
  }

  lines.push(
    `**Language**: ${projectContext.conventions.language}`,
    ...(projectContext.conventions.moduleSystem
      ? [`**Module System**: ${projectContext.conventions.moduleSystem}`]
      : []),
    ...(projectContext.conventions.namingStyle
      ? [`**Naming Style**: ${projectContext.conventions.namingStyle}`]
      : []),
    ...(projectContext.conventions.indentation
      ? [`**Indentation**: ${projectContext.conventions.indentation}`]
      : []),
    ...(projectContext.conventions.testFramework
      ? [`**Test Framework**: ${projectContext.conventions.testFramework}`]
      : []),
    "",
    "### File Structure",
    "```",
    projectContext.fileTree,
    "```",
    ""
  );

  if (projectContext.keyFiles.length > 0) {
    lines.push("### Key Files", "");
    for (const kf of projectContext.keyFiles) {
      const ext = kf.path.split(".").pop() ?? "";
      const langHint =
        ext === "ts" ? "typescript" :
        ext === "tsx" ? "tsx" :
        ext === "js" || ext === "mjs" ? "javascript" :
        ext === "json" ? "json" :
        ext === "java" ? "java" :
        ext === "py" ? "python" :
        ext === "go" ? "go" :
        ext === "rs" ? "rust" :
        ext === "kt" ? "kotlin" :
        ext === "toml" ? "toml" :
        ext === "yaml" || ext === "yml" ? "yaml" :
        ext === "md" ? "markdown" :
        "";
      lines.push(
        `#### \`${kf.path}\` (${kf.role})`,
        `\`\`\`${langHint}`,
        kf.content,
        "```",
        ""
      );
    }
  }

  if (Object.keys(projectContext.dependencies).length > 0) {
    lines.push("### Dependencies", "");
    const entries = Object.entries(projectContext.dependencies).slice(0, 40);
    for (const [name, version] of entries) {
      lines.push(`- \`${name}\`: ${version}`);
    }
    if (Object.keys(projectContext.dependencies).length > 40) {
      lines.push(`- ... and ${Object.keys(projectContext.dependencies).length - 40} more`);
    }
    lines.push("");
  }

  lines.push(
    "---",
    "**IMPORTANT**: You must follow the existing project conventions, patterns, and architecture.",
    "Generate code that integrates with the existing codebase, not standalone code.",
    "Use the same import style, naming conventions, and patterns visible in the key files above.",
    "Use only the libraries already present in the dependencies list.",
    ""
  );

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Tool handler: execute a single task
// ---------------------------------------------------------------------------

/**
 * Core logic shared by execute_task and execute_parallel.
 * Runs the agent, persists output, saves file artifacts, updates task status.
 *
 * Returns the raw agent response string on success, throws on failure.
 */
async function executeSingleTask(
  issueId: string,
  task: Task,
  ctx: ContextManager
): Promise<string> {
  const context = ctx.get(issueId);
  if (!context) throw new Error(`Context not found for issue ${issueId}`);

  // Mark in-progress before calling the LLM so the status is visible immediately.
  ctx.updateTask(issueId, task.id, { status: "in_progress" });

  // Build the base context prompt (issue state, architecture, tasks).
  let contextPrompt = buildIssueContextPrompt(
    issueId,
    context.tasks,
    context.architecture
  );

  // Prepend codebase context — prefer digest over raw project context.
  const digest = ctx.getProjectDigest(issueId);
  const projectCodebasePrompt = buildContextPrompt(digest, context.projectContext ?? null);
  if (projectCodebasePrompt) {
    contextPrompt = projectCodebasePrompt + "\n\n" + contextPrompt;
  }

  // For backend tasks, extract and prominently highlight the Spring Boot framework
  // context (existing DB schema, entities, services) so agents cannot miss it.
  // This block is prepended AFTER the full codebase context so it appears first
  // and receives maximum attention from the model.
  if (task.assignedTo === "backend" && digest) {
    const frameworkCtx = extractFrameworkContext(digest);
    if (frameworkCtx) {
      contextPrompt = frameworkCtx + "\n\n" + contextPrompt;
    }
  }

  const userPrompt =
    `Execute the following task:\n\n` +
    `**Title**: ${task.title}\n` +
    `**Type**: ${task.type}\n` +
    `**Description**: ${task.description}\n\n` +
    `Deliver complete, production-ready output as specified by your agent role.`;

  const role = task.assignedTo;
  let rawOutput: string;

  if (role === "frontend" || role === "backend") {
    // Developer agents return structured JSON with a `files` array.
    const response = await runAgentJSON<DeveloperResponse>(
      role,
      userPrompt,
      contextPrompt
    );

    rawOutput = JSON.stringify(response, null, 2);

    // Persist each generated file as an artifact.
    for (const file of response.files) {
      ctx.addArtifact(issueId, {
        taskId: task.id,
        type: "code",
        path: file.path,
        content: file.content,
        createdBy: role,
      });
    }
  } else {
    // Orchestrator, architect, reviewer — return raw JSON; caller handles it.
    rawOutput = JSON.stringify(
      await runAgentJSON<unknown>(role, userPrompt, contextPrompt),
      null,
      2
    );
  }

  ctx.updateTask(issueId, task.id, {
    status: "completed",
    output: rawOutput,
  });

  return rawOutput;
}

// ---------------------------------------------------------------------------
// registerTools
// ---------------------------------------------------------------------------

/**
 * Register all 12 MCP development-workflow tools on the server.
 *
 * Every tool follows the same structure:
 *   1. Validate inputs (via zod, handled by the SDK)
 *   2. Execute business logic
 *   3. Return { content: [{ type: "text", text: ... }] }
 *   4. Catch any error and return isError: true with a descriptive message
 */
export function registerTools(server: McpServer, ctx: ContextManager): void {

  // -------------------------------------------------------------------------
  // Tool 1: analyze_issue
  // -------------------------------------------------------------------------

  server.tool(
    "analyze_issue",
    "Analyze a software requirement and decompose it into development tasks",
    {
      issueId: z.string().describe("Unique identifier for this issue (e.g. FEAT-42)"),
      title: z.string().describe("Short title of the issue or feature request"),
      description: z.string().describe("Full description of what needs to be built"),
      requirements: z
        .array(z.string())
        .optional()
        .describe("List of functional requirements"),
      constraints: z
        .array(z.string())
        .optional()
        .describe("Technical or business constraints"),
      techStack: z
        .array(z.string())
        .optional()
        .describe("Technologies the implementation must use"),
      projectRoot: z
        .string()
        .optional()
        .describe(
          "Optional absolute path to the existing project directory. " +
            "When provided, the project is scanned first and the agent will generate " +
            "tasks that integrate with the existing codebase."
        ),
    },
    async ({ issueId, title, description, requirements, constraints, techStack, projectRoot }) => {
      try {
        // Ensure context exists before any scanning or LLM calls.
        ctx.getOrCreate(issueId);

        // If a project root is provided, check for an existing digest first.
        // If no digest exists, do a full scan then generate + save one.
        let scannedProjectContext: ProjectContext | undefined;
        if (projectRoot) {
          const existingDigest = loadDigest(projectRoot);
          if (existingDigest) {
            console.error(`[analyze_issue] Using existing digest from ${projectRoot}`);
            ctx.setProjectDigest(issueId, existingDigest);
          } else {
            console.error(`[analyze_issue] Scanning project at ${projectRoot}`);
            scannedProjectContext = await scanProject(projectRoot);
            ctx.setProjectContext(issueId, scannedProjectContext);
            const digest = generateDigest(scannedProjectContext);
            saveDigest(projectRoot, digest);
            ctx.setProjectDigest(issueId, digest);
            console.error(
              `[analyze_issue] Project scan complete: ${scannedProjectContext.techStack.join(", ")}`
            );
          }
        }

        // Build a structured prompt for the orchestrator.
        const promptLines = [
          `Analyze and decompose the following software issue into discrete development tasks.`,
          ``,
          `**Issue ID**: ${issueId}`,
          `**Title**: ${title}`,
          `**Description**: ${description}`,
        ];

        if (requirements && requirements.length > 0) {
          promptLines.push(``, `**Requirements**:`);
          for (const r of requirements) promptLines.push(`- ${r}`);
        }
        if (constraints && constraints.length > 0) {
          promptLines.push(``, `**Constraints**:`);
          for (const c of constraints) promptLines.push(`- ${c}`);
        }
        if (techStack && techStack.length > 0) {
          promptLines.push(``, `**Tech Stack**: ${techStack.join(", ")}`);
        }

        // Inject project context into the orchestrator prompt if available.
        // Prefer the digest stored on the context over raw project context.
        const analyzeDigest = ctx.getProjectDigest(issueId);
        const orchestratorContext = (analyzeDigest || scannedProjectContext)
          ? buildContextPrompt(analyzeDigest, scannedProjectContext ?? null)
          : undefined;

        const result = await runAgentJSON<OrchestratorResponse>(
          "orchestrator",
          promptLines.join("\n"),
          orchestratorContext
        );

        // Persist every task the orchestrator returned.
        const createdTasks: Task[] = [];
        for (const t of result.tasks) {
          const task = ctx.addTask(issueId, {
            type: t.type,
            title: t.title,
            description: t.description,
            assignedTo: t.assignedTo,
            dependencies: t.dependencies ?? [],
            input: {
              issueTitle: title,
              issueDescription: description,
              requirements: requirements ?? [],
              constraints: constraints ?? [],
              techStack: techStack ?? [],
            },
          });
          createdTasks.push(task);
        }

        const output = {
          issueId,
          analysis: result.analysis,
          tasksCreated: createdTasks.map(t => ({
            id: t.id,
            type: t.type,
            title: t.title,
            assignedTo: t.assignedTo,
            status: t.status,
            dependencies: t.dependencies,
          })),
        };

        return {
          content: [{ type: "text" as const, text: JSON.stringify(output, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error("[analyze_issue] error:", message);
        return {
          content: [{ type: "text" as const, text: `Error in analyze_issue: ${message}` }],
          isError: true,
        };
      }
    }
  );

  // -------------------------------------------------------------------------
  // Tool 2: design_architecture
  // -------------------------------------------------------------------------

  server.tool(
    "design_architecture",
    "Generate architecture design for a decomposed issue",
    {
      issueId: z.string().describe("Issue ID to design the architecture for"),
      additionalGuidance: z
        .string()
        .optional()
        .describe("Optional extra guidance or constraints for the architect"),
    },
    async ({ issueId, additionalGuidance }) => {
      try {
        const context = ctx.get(issueId);
        if (!context) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Error: No context found for issue ${issueId}. Run analyze_issue first.`,
              },
            ],
            isError: true,
          };
        }

        if (context.tasks.length === 0) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Error: Issue ${issueId} has no tasks. Run analyze_issue first.`,
              },
            ],
            isError: true,
          };
        }

        // Build a comprehensive prompt for the architect.
        const taskSummary = context.tasks
          .map(t => `- [${t.type}] **${t.title}**: ${t.description}`)
          .join("\n");

        const promptLines = [
          `Design the architecture for the following set of development tasks.`,
          ``,
          `**Issue ID**: ${issueId}`,
          ``,
          `## Tasks to be implemented`,
          taskSummary,
        ];

        if (additionalGuidance) {
          promptLines.push(``, `## Additional Guidance`, additionalGuidance);
        }

        promptLines.push(
          ``,
          `Produce a complete, actionable architecture design that frontend and ` +
            `backend developers can implement without ambiguity.`
        );

        // Build architect context — prefer digest over raw project context.
        let architectCtxPrompt = buildIssueContextPrompt(issueId, context.tasks);
        const archDigest = ctx.getProjectDigest(issueId);
        const archCodebasePrompt = buildContextPrompt(archDigest, context.projectContext ?? null);
        if (archCodebasePrompt) {
          architectCtxPrompt = archCodebasePrompt + "\n\n" + architectCtxPrompt;
        }

        const design = await runAgentJSON<ArchitectureDesign>(
          "architect",
          promptLines.join("\n"),
          architectCtxPrompt
        );

        // Persist the design.
        ctx.setArchitecture(issueId, design);

        // Mark all "architecture" type tasks as completed — the design IS their output.
        for (const task of context.tasks) {
          if (task.type === "architecture" && task.status !== "completed") {
            ctx.updateTask(issueId, task.id, {
              status: "completed",
              output: JSON.stringify(design, null, 2),
            });
          }
        }

        return {
          content: [{ type: "text" as const, text: JSON.stringify(design, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error("[design_architecture] error:", message);
        return {
          content: [
            { type: "text" as const, text: `Error in design_architecture: ${message}` },
          ],
          isError: true,
        };
      }
    }
  );

  // -------------------------------------------------------------------------
  // Tool 3: execute_task
  // -------------------------------------------------------------------------

  server.tool(
    "execute_task",
    "Execute a specific development task using the assigned agent",
    {
      issueId: z.string().describe("Issue ID that contains the task"),
      taskId: z.string().describe("ID of the task to execute (8-char UUID prefix)"),
    },
    async ({ issueId, taskId }) => {
      try {
        const context = ctx.get(issueId);
        if (!context) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Error: No context found for issue ${issueId}.`,
              },
            ],
            isError: true,
          };
        }

        const task = context.tasks.find(t => t.id === taskId);
        if (!task) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Error: Task ${taskId} not found in issue ${issueId}.`,
              },
            ],
            isError: true,
          };
        }

        // Guard: already done or in progress.
        if (task.status === "completed") {
          return {
            content: [
              {
                type: "text" as const,
                text: `Task ${taskId} is already completed.`,
              },
            ],
          };
        }

        // Guard: dependencies must be satisfied before execution.
        if (!areDependenciesSatisfied(task, context.tasks)) {
          const pendingDeps = task.dependencies.filter(dep => {
            const depTask = context.tasks.find(
              t => t.title.toLowerCase() === dep.toLowerCase()
            );
            return !depTask || depTask.status !== "completed";
          });
          return {
            content: [
              {
                type: "text" as const,
                text:
                  `Error: Task "${task.title}" has unsatisfied dependencies: ` +
                  pendingDeps.join(", "),
              },
            ],
            isError: true,
          };
        }

        const output = await executeSingleTask(issueId, task, ctx);

        return {
          content: [{ type: "text" as const, text: output }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error("[execute_task] error:", message);
        // Attempt to mark the task as failed so the state is accurate.
        try {
          ctx.updateTask(issueId, taskId, { status: "failed" });
        } catch {
          // Swallow secondary error — the primary one is what we report.
        }
        return {
          content: [{ type: "text" as const, text: `Error in execute_task: ${message}` }],
          isError: true,
        };
      }
    }
  );

  // -------------------------------------------------------------------------
  // Tool 4: execute_parallel
  // -------------------------------------------------------------------------

  server.tool(
    "execute_parallel",
    "Execute multiple independent tasks in parallel",
    {
      issueId: z.string().describe("Issue ID to execute tasks for"),
      taskIds: z
        .array(z.string())
        .optional()
        .describe(
          "Optional list of task IDs to execute. " +
            "If omitted, all pending tasks with satisfied dependencies are run."
        ),
    },
    async ({ issueId, taskIds }) => {
      try {
        const context = ctx.get(issueId);
        if (!context) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Error: No context found for issue ${issueId}.`,
              },
            ],
            isError: true,
          };
        }

        // Determine which tasks to run.
        let candidates: Task[];
        if (taskIds && taskIds.length > 0) {
          // Caller specified explicit IDs — validate and filter.
          const missing = taskIds.filter(
            id => !context.tasks.find(t => t.id === id)
          );
          if (missing.length > 0) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: `Error: Unknown task IDs: ${missing.join(", ")}`,
                },
              ],
              isError: true,
            };
          }
          candidates = context.tasks.filter(t => taskIds.includes(t.id));
        } else {
          // Auto-select: pending tasks whose dependencies are all completed.
          candidates = context.tasks.filter(
            t =>
              (t.status === "pending" || t.status === "failed") &&
              areDependenciesSatisfied(t, context.tasks)
          );
        }

        if (candidates.length === 0) {
          return {
            content: [
              {
                type: "text" as const,
                text: "No eligible tasks to execute (all pending tasks have unsatisfied dependencies or none exist).",
              },
            ],
          };
        }

        console.error(
          `[execute_parallel] Running ${candidates.length} task(s) concurrently for issue ${issueId}`
        );

        // Execute all candidates concurrently and collect outcomes.
        const results = await Promise.allSettled(
          candidates.map(task => executeSingleTask(issueId, task, ctx))
        );

        const completed: string[] = [];
        const failed: { id: string; title: string; error: string }[] = [];

        for (let i = 0; i < candidates.length; i++) {
          const task = candidates[i];
          const result = results[i];
          if (result.status === "fulfilled") {
            completed.push(`${task.id} — ${task.title}`);
          } else {
            const errMsg =
              result.reason instanceof Error
                ? result.reason.message
                : String(result.reason);
            failed.push({ id: task.id, title: task.title, error: errMsg });
            // Mark failed tasks in context.
            try {
              ctx.updateTask(issueId, task.id, { status: "failed" });
            } catch {
              // Ignore secondary errors.
            }
            console.error(
              `[execute_parallel] Task ${task.id} failed: ${errMsg}`
            );
          }
        }

        const summary = {
          issueId,
          total: candidates.length,
          completedCount: completed.length,
          failedCount: failed.length,
          completed,
          failed,
        };

        return {
          content: [{ type: "text" as const, text: JSON.stringify(summary, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error("[execute_parallel] error:", message);
        return {
          content: [
            { type: "text" as const, text: `Error in execute_parallel: ${message}` },
          ],
          isError: true,
        };
      }
    }
  );

  // -------------------------------------------------------------------------
  // Tool 5: review_code
  // -------------------------------------------------------------------------

  server.tool(
    "review_code",
    "Review completed tasks and artifacts for quality and correctness",
    {
      issueId: z.string().describe("Issue ID whose artifacts should be reviewed"),
      taskIds: z
        .array(z.string())
        .optional()
        .describe(
          "Optional list of task IDs to review. " +
            "If omitted, all completed tasks are included."
        ),
    },
    async ({ issueId, taskIds }) => {
      try {
        const context = ctx.get(issueId);
        if (!context) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Error: No context found for issue ${issueId}.`,
              },
            ],
            isError: true,
          };
        }

        // Collect the tasks to review.
        const tasksToReview =
          taskIds && taskIds.length > 0
            ? context.tasks.filter(
                t => taskIds.includes(t.id) && t.status === "completed"
              )
            : context.tasks.filter(t => t.status === "completed");

        if (tasksToReview.length === 0) {
          return {
            content: [
              {
                type: "text" as const,
                text: "No completed tasks found to review.",
              },
            ],
          };
        }

        // Gather artifacts that belong to those tasks.
        const taskIdSet = new Set(tasksToReview.map(t => t.id));
        const artifacts = context.artifacts.filter(a => taskIdSet.has(a.taskId));

        // Build a comprehensive review prompt.
        const promptLines = [
          `Review the following completed development tasks and their generated code.`,
          ``,
          `**Issue ID**: ${issueId}`,
          ``,
          `## Tasks Under Review`,
        ];

        for (const task of tasksToReview) {
          promptLines.push(
            ``,
            `### ${task.title} (${task.type}, by ${task.assignedTo})`,
            task.description
          );
          if (task.output) {
            promptLines.push(``, `**Output:**`, "```json", task.output, "```");
          }
        }

        if (artifacts.length > 0) {
          promptLines.push(``, `## Generated Files`);
          for (const artifact of artifacts) {
            promptLines.push(
              ``,
              `### \`${artifact.path}\` (${artifact.type})`,
              "```",
              artifact.content,
              "```"
            );
          }
        }

        let reviewCtxPrompt = buildIssueContextPrompt(
          issueId,
          context.tasks,
          context.architecture
        );
        const reviewDigest = ctx.getProjectDigest(issueId);
        const reviewCodebasePrompt = buildContextPrompt(reviewDigest, context.projectContext ?? null);
        if (reviewCodebasePrompt) {
          reviewCtxPrompt = reviewCodebasePrompt + "\n\n" + reviewCtxPrompt;
        }

        const review = await runAgentJSON<ReviewerResponse>(
          "reviewer",
          promptLines.join("\n"),
          reviewCtxPrompt
        );

        // Persist the review as a doc artifact tied to the first reviewed task.
        ctx.addArtifact(issueId, {
          taskId: tasksToReview[0].id,
          type: "doc",
          path: `reviews/review-${issueId}-${Date.now()}.json`,
          content: JSON.stringify(review, null, 2),
          createdBy: "reviewer",
        });

        // Mark reviewed tasks as "review" status if not approved.
        if (!review.approved) {
          for (const task of tasksToReview) {
            if (task.type !== "review" && task.type !== "architecture") {
              ctx.updateTask(issueId, task.id, { status: "review" });
            }
          }
        }

        return {
          content: [{ type: "text" as const, text: JSON.stringify(review, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error("[review_code] error:", message);
        return {
          content: [{ type: "text" as const, text: `Error in review_code: ${message}` }],
          isError: true,
        };
      }
    }
  );

  // -------------------------------------------------------------------------
  // Tool 6: get_context
  // -------------------------------------------------------------------------

  server.tool(
    "get_context",
    "Get the current shared context and status for an issue",
    {
      issueId: z.string().describe("Issue ID to retrieve context for"),
    },
    async ({ issueId }) => {
      try {
        const summary = ctx.getSummary(issueId);
        return {
          content: [{ type: "text" as const, text: summary }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error("[get_context] error:", message);
        return {
          content: [{ type: "text" as const, text: `Error in get_context: ${message}` }],
          isError: true,
        };
      }
    }
  );

  // -------------------------------------------------------------------------
  // Tool 7: run_pipeline
  // -------------------------------------------------------------------------

  server.tool(
    "run_pipeline",
    "Run the full development pipeline: analyze → design → execute all → review. " +
      "Requirements are read automatically from <projectRoot>/requirements/ folder.",
    {},
    async () => {
      // Always use the current working directory as project root.
      const projectRoot = process.cwd();
      const outputDir: string | undefined = undefined;

      // ------------------------------------------------------------------
      // Read requirements from <projectRoot>/requirements/
      // ------------------------------------------------------------------
      const requirementsDir = join(projectRoot, "requirements");
      if (!existsSync(requirementsDir)) {
        return {
          content: [{
            type: "text" as const,
            text: `Error: requirements folder not found at ${requirementsDir}\n` +
              `Create a "requirements" folder in your project root and add .md or .txt files with your requirements.`,
          }],
          isError: true,
        };
      }

      const reqFiles = readdirSync(requirementsDir)
        .filter(f => /\.(md|txt|rst)$/i.test(f))
        .sort();

      if (reqFiles.length === 0) {
        return {
          content: [{
            type: "text" as const,
            text: `Error: no requirement files (.md, .txt, .rst) found in ${requirementsDir}`,
          }],
          isError: true,
        };
      }

      const requirementParts: string[] = [];
      for (const file of reqFiles) {
        const content = readFileSync(join(requirementsDir, file), "utf-8").trim();
        if (content) {
          requirementParts.push(`--- ${file} ---\n${content}`);
        }
      }
      const description = requirementParts.join("\n\n");

      // Extract title from first markdown heading, or fallback to folder name
      const headingMatch = description.match(/^#\s+(.+)$/m);
      const projectDirName = resolve(projectRoot).split(/[\\/]/).pop() ?? "project";
      const title = headingMatch ? headingMatch[1].trim() : projectDirName;

      // Auto-generate issueId
      const issueId = `PIPE-${Date.now()}`;

      // techStack will be detected from project scan
      let techStack: string[] | undefined;

      console.error(`[run_pipeline] Requirements loaded: ${reqFiles.length} file(s) from ${requirementsDir}`);
      console.error(`[run_pipeline] Title: "${title}" | Issue ID: ${issueId}`);
      const report: {
        issueId: string;
        stages: {
          stage: string;
          status: "completed" | "failed";
          output?: unknown;
          error?: string;
        }[];
      } = {
        issueId,
        stages: [],
      };

      try {
        // ------------------------------------------------------------------
        // Stage 0: Scan project directory
        // ------------------------------------------------------------------
        console.error(`[run_pipeline] Stage 0: scan_project (${projectRoot})`);
        try {
          ctx.getOrCreate(issueId);

          // Reuse an existing digest if available; otherwise scan + generate.
          const pipelineExistingDigest = loadDigest(projectRoot);
          if (pipelineExistingDigest) {
            console.error(`[run_pipeline] Using existing digest from ${projectRoot}`);
            ctx.setProjectDigest(issueId, pipelineExistingDigest);
            report.stages.push({
              stage: "scan_project",
              status: "completed",
              output: { digestReused: true },
            });
          } else {
            const scanned = await scanProject(projectRoot);
            ctx.setProjectContext(issueId, scanned);
            const pipelineDigest = generateDigest(scanned);
            saveDigest(projectRoot, pipelineDigest);
            ctx.setProjectDigest(issueId, pipelineDigest);
            // Extract techStack from scan results
            techStack = scanned.techStack;
            report.stages.push({
              stage: "scan_project",
              status: "completed",
              output: {
                name: scanned.name,
                techStack: scanned.techStack,
                framework: scanned.framework,
                keyFilesCount: scanned.keyFiles.length,
                summary: scanned.summary,
              },
            });
            console.error(
              `[run_pipeline] Project scan complete: ${scanned.techStack.join(", ")}`
            );
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          report.stages.push({ stage: "scan_project", status: "failed", error: message });
          console.error(`[run_pipeline] Stage 0 (scan) failed: ${message}`);
          // Non-fatal — continue the pipeline without project context.
        }

        // ------------------------------------------------------------------
        // Stage 1: Analyze — orchestrator decomposes the issue
        // ------------------------------------------------------------------
        console.error(`[run_pipeline] Stage 1/4: analyze_issue (${issueId})`);
        try {
          ctx.getOrCreate(issueId);

          const analysisPromptLines = [
            `Analyze and decompose the following software issue into discrete development tasks.`,
            ``,
            `**Issue ID**: ${issueId}`,
            `**Title**: ${title}`,
            `**Description**: ${description}`,
          ];
          if (techStack && techStack.length > 0) {
            analysisPromptLines.push(``, `**Tech Stack**: ${techStack.join(", ")}`);
          }

          // Inject project context into orchestrator — prefer digest.
          const pipelineCtx = ctx.get(issueId);
          const pipelineAnalysisDigest = ctx.getProjectDigest(issueId);
          const analysisOrchestratorCtx = (pipelineAnalysisDigest || pipelineCtx?.projectContext)
            ? buildContextPrompt(pipelineAnalysisDigest, pipelineCtx?.projectContext ?? null)
            : undefined;

          const analysisResult = await runAgentJSON<OrchestratorResponse>(
            "orchestrator",
            analysisPromptLines.join("\n"),
            analysisOrchestratorCtx
          );

          for (const t of analysisResult.tasks) {
            ctx.addTask(issueId, {
              type: t.type,
              title: t.title,
              description: t.description,
              assignedTo: t.assignedTo,
              dependencies: t.dependencies ?? [],
              input: {
                issueTitle: title,
                issueDescription: description,
                techStack: techStack ?? [],
              },
            });
          }

          report.stages.push({
            stage: "analyze",
            status: "completed",
            output: {
              analysis: analysisResult.analysis,
              taskCount: analysisResult.tasks.length,
            },
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          report.stages.push({ stage: "analyze", status: "failed", error: message });
          console.error(`[run_pipeline] Stage 1 failed: ${message}`);
          return {
            content: [{ type: "text" as const, text: JSON.stringify(report, null, 2) }],
            isError: true,
          };
        }

        // ------------------------------------------------------------------
        // Stage 2: Design architecture
        // ------------------------------------------------------------------
        console.error(`[run_pipeline] Stage 2/4: design_architecture (${issueId})`);
        try {
          const context = ctx.get(issueId)!;
          const taskSummary = context.tasks
            .map(t => `- [${t.type}] **${t.title}**: ${t.description}`)
            .join("\n");

          const architectPrompt = [
            `Design the architecture for the following set of development tasks.`,
            ``,
            `**Issue ID**: ${issueId}`,
            ``,
            `## Tasks to be implemented`,
            taskSummary,
          ].join("\n");

          let architectCtx = buildIssueContextPrompt(issueId, context.tasks);
          const pipelineArchDigest = ctx.getProjectDigest(issueId);
          const pipelineArchCodebase = buildContextPrompt(pipelineArchDigest, context.projectContext ?? null);
          if (pipelineArchCodebase) {
            architectCtx = pipelineArchCodebase + "\n\n" + architectCtx;
          }

          const design = await runAgentJSON<ArchitectureDesign>(
            "architect",
            architectPrompt,
            architectCtx
          );

          ctx.setArchitecture(issueId, design);

          for (const task of context.tasks) {
            if (task.type === "architecture" && task.status !== "completed") {
              ctx.updateTask(issueId, task.id, {
                status: "completed",
                output: JSON.stringify(design, null, 2),
              });
            }
          }

          report.stages.push({
            stage: "design_architecture",
            status: "completed",
            output: { overview: design.overview, componentCount: design.components.length },
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          report.stages.push({
            stage: "design_architecture",
            status: "failed",
            error: message,
          });
          console.error(`[run_pipeline] Stage 2 failed: ${message}`);
          return {
            content: [{ type: "text" as const, text: JSON.stringify(report, null, 2) }],
            isError: true,
          };
        }

        // ------------------------------------------------------------------
        // Stage 3: Execute all dev tasks in parallel (frontend + backend)
        // ------------------------------------------------------------------
        console.error(`[run_pipeline] Stage 3/4: execute_parallel (${issueId})`);
        try {
          // Reload context after architecture was saved.
          const context = ctx.get(issueId)!;

          const devTasks = context.tasks.filter(
            t =>
              t.assignedTo !== "architect" &&
              t.assignedTo !== "reviewer" &&
              t.assignedTo !== "orchestrator" &&
              t.status === "pending" &&
              areDependenciesSatisfied(t, context.tasks)
          );

          const results = await Promise.allSettled(
            devTasks.map(task => executeSingleTask(issueId, task, ctx))
          );

          const completedTasks: string[] = [];
          const failedTasks: string[] = [];

          const failureDetails: { task: string; error: string }[] = [];

          for (let i = 0; i < devTasks.length; i++) {
            const task = devTasks[i];
            const result = results[i];
            if (result.status === "fulfilled") {
              completedTasks.push(task.title);
            } else {
              const reason = result.reason instanceof Error
                ? result.reason.message
                : String(result.reason);
              failedTasks.push(task.title);
              failureDetails.push({ task: task.title, error: reason });
              console.error(`[run_pipeline] Task "${task.title}" failed: ${reason}`);
              try {
                ctx.updateTask(issueId, task.id, {
                  status: "failed",
                  output: reason,
                });
              } catch {
                // Ignore.
              }
            }
          }

          report.stages.push({
            stage: "execute_parallel",
            status: failedTasks.length === 0 ? "completed" : "failed",
            output: {
              completed: completedTasks,
              failed: failedTasks,
              failureDetails,
            },
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          report.stages.push({
            stage: "execute_parallel",
            status: "failed",
            error: message,
          });
          console.error(`[run_pipeline] Stage 3 failed: ${message}`);
          // Non-fatal: attempt the review anyway with whatever completed.
        }

        // ------------------------------------------------------------------
        // Stage 4: Review
        // ------------------------------------------------------------------
        console.error(`[run_pipeline] Stage 4/4: review_code (${issueId})`);
        try {
          const context = ctx.get(issueId)!;
          const completedTasks = context.tasks.filter(
            t => t.status === "completed"
          );

          if (completedTasks.length === 0) {
            report.stages.push({
              stage: "review_code",
              status: "failed",
              error: "No completed tasks to review.",
            });
          } else {
            const artifacts = context.artifacts;
            const promptLines = [
              `Review all completed tasks and generated artifacts for quality and correctness.`,
              ``,
              `**Issue ID**: ${issueId}`,
              ``,
              `## Completed Tasks`,
            ];
            for (const task of completedTasks) {
              promptLines.push(
                ``,
                `### ${task.title} (${task.type})`,
                task.description
              );
              if (task.output) {
                promptLines.push(``, `**Output:**`, "```json", task.output, "```");
              }
            }
            if (artifacts.length > 0) {
              promptLines.push(``, `## Generated Files`);
              for (const artifact of artifacts) {
                promptLines.push(
                  ``,
                  `### \`${artifact.path}\``,
                  "```",
                  artifact.content,
                  "```"
                );
              }
            }

            let pipelineReviewCtx = buildIssueContextPrompt(
              issueId,
              context.tasks,
              context.architecture
            );
            const pipelineReviewDigest = ctx.getProjectDigest(issueId);
            const pipelineReviewCodebase = buildContextPrompt(
              pipelineReviewDigest,
              context.projectContext ?? null
            );
            if (pipelineReviewCodebase) {
              pipelineReviewCtx = pipelineReviewCodebase + "\n\n" + pipelineReviewCtx;
            }

            const review = await runAgentJSON<ReviewerResponse>(
              "reviewer",
              promptLines.join("\n"),
              pipelineReviewCtx
            );

            ctx.addArtifact(issueId, {
              taskId: completedTasks[0].id,
              type: "doc",
              path: `reviews/review-${issueId}-${Date.now()}.json`,
              content: JSON.stringify(review, null, 2),
              createdBy: "reviewer",
            });

            // Update the digest after a successful review if a project root exists.
            if (review.approved && projectRoot) {
              const reviewDigestNow = ctx.getProjectDigest(issueId);
              if (reviewDigestNow) {
                const reviewArtifacts = context.artifacts.filter(a => a.type !== "doc");
                const digestChanges: DigestUpdate = {
                  newFiles: reviewArtifacts.map(a => ({
                    path: a.path,
                    description: `generated by ${a.createdBy} agent`,
                  })),
                  modifiedFiles: [],
                  architectureNotes: context.architecture
                    ? context.architecture.overview.slice(0, 200)
                    : undefined,
                };
                const updatedDigest = updateDigest(projectRoot, reviewDigestNow, digestChanges);
                ctx.setProjectDigest(issueId, updatedDigest);
              }
            }

            report.stages.push({
              stage: "review_code",
              status: "completed",
              output: {
                approved: review.approved,
                summary: review.summary,
                issueCount: review.issues.length,
              },
            });
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          report.stages.push({ stage: "review_code", status: "failed", error: message });
          console.error(`[run_pipeline] Stage 4 failed: ${message}`);
        }

        // ------------------------------------------------------------------
        // Stage 5 (optional): Auto-export artifacts to outputDir or projectRoot
        // ------------------------------------------------------------------
        const exportTarget = outputDir ?? projectRoot;
        if (exportTarget) {
          console.error(`[run_pipeline] Stage 5/5: auto-export to ${exportTarget}`);
          try {
            const context = ctx.get(issueId)!;
            const codeArtifacts = context.artifacts.filter(a => a.type !== "doc");

            const resolvedDir = resolve(exportTarget);
            const filesWritten: string[] = [];
            let totalBytes = 0;

            for (const artifact of codeArtifacts) {
              const destPath = join(resolvedDir, artifact.path);
              mkdirSync(dirname(destPath), { recursive: true });
              writeFileSync(destPath, artifact.content, "utf8");
              filesWritten.push(destPath);
              totalBytes += Buffer.byteLength(artifact.content, "utf8");
            }

            report.stages.push({
              stage: "auto_export",
              status: "completed",
              output: {
                outputDir: resolvedDir,
                filesWritten: filesWritten.length,
                totalBytes,
                paths: filesWritten,
              },
            });
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            report.stages.push({ stage: "auto_export", status: "failed", error: message });
            console.error(`[run_pipeline] Stage 5 failed: ${message}`);
          }
        }

        return {
          content: [{ type: "text" as const, text: JSON.stringify(report, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error("[run_pipeline] fatal error:", message);
        return {
          content: [{ type: "text" as const, text: `Fatal error in run_pipeline: ${message}` }],
          isError: true,
        };
      }
    }
  );

  // -------------------------------------------------------------------------
  // Tool 8: scan_project
  // -------------------------------------------------------------------------

  server.tool(
    "scan_project",
    "Scan a project directory to understand its structure, tech stack, and conventions",
    {
      issueId: z
        .string()
        .describe(
          "Issue ID to associate the project scan with. " +
            "The scanned context is stored and automatically injected into all subsequent " +
            "agent calls for this issue (analyze, design, execute, review, auto_fix)."
        ),
      projectRoot: z
        .string()
        .describe("Absolute path to the project root directory to scan"),
      includePatterns: z
        .array(z.string())
        .optional()
        .describe("Optional list of file/directory patterns to include in the scan"),
      excludePatterns: z
        .array(z.string())
        .optional()
        .describe(
          "Optional list of extra directory or file names to exclude " +
            "(in addition to the built-in exclusions: node_modules, .git, build, dist, etc.)"
        ),
    },
    async ({ issueId, projectRoot, includePatterns, excludePatterns }) => {
      try {
        console.error(`[scan_project] Scanning ${projectRoot} for issue ${issueId}`);

        const projectContext = await scanProject(projectRoot, {
          includePatterns,
          excludePatterns,
        });

        // Store the scanned context so all subsequent agent calls use it.
        ctx.setProjectContext(issueId, projectContext);

        // Generate, save, and cache the project digest.
        const digest = generateDigest(projectContext);
        saveDigest(projectRoot, digest);
        ctx.setProjectDigest(issueId, digest);

        console.error(
          `[scan_project] Done — ${projectContext.keyFiles.length} key files, ` +
            `stack: ${projectContext.techStack.join(", ")}, digest saved.`
        );

        const output = {
          issueId,
          projectRoot,
          name: projectContext.name,
          techStack: projectContext.techStack,
          framework: projectContext.framework,
          conventions: projectContext.conventions,
          keyFilesScanned: projectContext.keyFiles.map(f => ({
            path: f.path,
            role: f.role,
            lines: f.content.split("\n").length,
          })),
          dependencyCount: Object.keys(projectContext.dependencies).length,
          summary: projectContext.summary,
          // Return the digest instead of the full file tree to save tokens.
          digest,
        };

        return {
          content: [{ type: "text" as const, text: JSON.stringify(output, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error("[scan_project] error:", message);
        return {
          content: [{ type: "text" as const, text: `Error in scan_project: ${message}` }],
          isError: true,
        };
      }
    }
  );

  // -------------------------------------------------------------------------
  // Tool 10: list_issues
  // -------------------------------------------------------------------------


  server.tool(
    "list_issues",
    "List all tracked issues and their status",
    {
      status: z
        .string()
        .optional()
        .describe(
          "Optional task status filter (pending, in_progress, completed, failed, review). " +
            "When provided, only issues that have at least one task with this status are returned."
        ),
    },
    async ({ status }) => {
      try {
        // Load all context rows directly from the DB for a consistent view.
        const contextRows = loadAllContexts();

        if (contextRows.length === 0) {
          return {
            content: [{ type: "text" as const, text: "No issues tracked yet." }],
          };
        }

        const issues = contextRows.map(row => {
          const taskRows = loadTasks(row.issue_id);
          const statusCounts: Record<string, number> = {};
          for (const t of taskRows) {
            statusCounts[t.status] = (statusCounts[t.status] ?? 0) + 1;
          }
          return {
            issueId: row.issue_id,
            totalTasks: taskRows.length,
            statusCounts,
            hasArchitecture: row.architecture !== null,
            updatedAt: row.updated_at,
            createdAt: row.created_at,
          };
        });

        // Apply optional status filter.
        const filtered = status
          ? issues.filter(i => (i.statusCounts[status] ?? 0) > 0)
          : issues;

        const output = {
          total: filtered.length,
          issues: filtered,
        };

        return {
          content: [{ type: "text" as const, text: JSON.stringify(output, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error("[list_issues] error:", message);
        return {
          content: [{ type: "text" as const, text: `Error in list_issues: ${message}` }],
          isError: true,
        };
      }
    }
  );

  // -------------------------------------------------------------------------
  // Tool 11: apply_artifacts
  // -------------------------------------------------------------------------

  server.tool(
    "apply_artifacts",
    "Write generated artifacts to the filesystem under a target directory",
    {
      issueId: z.string().describe("Issue ID whose artifacts should be written"),
      targetDir: z
        .string()
        .optional()
        .describe(
          "Directory to write files into. Defaults to ./output/{issueId}/ if omitted " +
            "and no projectRoot is set."
        ),
      projectRoot: z
        .string()
        .optional()
        .describe(
          "Optional absolute path to the existing project directory. " +
            "When provided, artifact paths are resolved relative to this directory, " +
            "writing files directly into the project. Takes precedence over the default " +
            "output/{issueId}/ fallback but is overridden by an explicit targetDir."
        ),
      taskIds: z
        .array(z.string())
        .optional()
        .describe(
          "Optional list of task IDs. When provided, only artifacts belonging to " +
            "those tasks are written. Defaults to all artifacts for the issue."
        ),
      dryRun: z
        .boolean()
        .optional()
        .describe(
          "When true, return the list of files that would be written without " +
            "actually touching the filesystem."
        ),
    },
    async ({ issueId, targetDir, projectRoot, taskIds, dryRun }) => {
      try {
        const context = ctx.get(issueId);
        if (!context) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Error: No context found for issue ${issueId}. Run analyze_issue first.`,
              },
            ],
            isError: true,
          };
        }

        // Determine which artifacts to export.
        let artifacts: Artifact[] = context.artifacts;

        if (taskIds && taskIds.length > 0) {
          const taskIdSet = new Set(taskIds);
          artifacts = artifacts.filter(a => taskIdSet.has(a.taskId));
        }

        // Exclude review/doc artifacts that have no meaningful filesystem path.
        // Callers who want docs can filter in; the default behaviour is code only.
        const exportable = artifacts.filter(a => a.type !== "doc");

        if (exportable.length === 0) {
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  { issueId, filesWouldWrite: 0, files: [], message: "No code artifacts found." },
                  null,
                  2
                ),
              },
            ],
          };
        }

        // Resolution order: explicit targetDir > projectRoot > default output/{issueId}/
        const resolvedDir = resolve(
          targetDir ?? projectRoot ?? context.projectContext?.rootPath ?? join("./output", issueId)
        );

        if (dryRun) {
          // Dry-run: just report what would be written.
          const preview = exportable.map(a => ({
            path: join(resolvedDir, a.path),
            taskId: a.taskId,
            type: a.type,
            bytes: Buffer.byteLength(a.content, "utf8"),
          }));

          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    issueId,
                    dryRun: true,
                    targetDir: resolvedDir,
                    filesWouldWrite: preview.length,
                    files: preview,
                  },
                  null,
                  2
                ),
              },
            ],
          };
        }

        // Real write path.
        const filesWritten: string[] = [];
        let totalBytes = 0;

        for (const artifact of exportable) {
          const destPath = join(resolvedDir, artifact.path);
          mkdirSync(dirname(destPath), { recursive: true });
          writeFileSync(destPath, artifact.content, "utf8");
          filesWritten.push(destPath);
          totalBytes += Buffer.byteLength(artifact.content, "utf8");
        }

        console.error(
          `[apply_artifacts] Wrote ${filesWritten.length} file(s) to ${resolvedDir}`
        );

        // Update the digest to record what was written, if a digest exists.
        const applyDigestRoot = projectRoot ?? context.projectContext?.rootPath;
        const applyExistingDigest = applyDigestRoot
          ? ctx.getProjectDigest(issueId) ?? loadDigest(applyDigestRoot)
          : null;
        if (applyDigestRoot && applyExistingDigest) {
          const applyChanges: DigestUpdate = {
            newFiles: exportable.map(a => ({
              path: a.path,
              description: `${a.type} artifact written by ${a.createdBy}`,
            })),
            modifiedFiles: [],
          };
          const updatedDigest = updateDigest(applyDigestRoot, applyExistingDigest, applyChanges);
          ctx.setProjectDigest(issueId, updatedDigest);
        }

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  issueId,
                  targetDir: resolvedDir,
                  filesWritten: filesWritten.length,
                  totalBytes,
                  paths: filesWritten,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error("[apply_artifacts] error:", message);
        return {
          content: [{ type: "text" as const, text: `Error in apply_artifacts: ${message}` }],
          isError: true,
        };
      }
    }
  );

  // -------------------------------------------------------------------------
  // Tool 12: export_project
  // -------------------------------------------------------------------------

  server.tool(
    "export_project",
    "Export all artifacts for an issue as a complete project structure on disk",
    {
      issueId: z.string().describe("Issue ID to export"),
      targetDir: z.string().describe("Destination directory for the exported project"),
      overwrite: z
        .boolean()
        .optional()
        .describe(
          "When false (default), refuse to overwrite files that already exist and " +
            "report conflicts. When true, existing files are silently overwritten."
        ),
    },
    async ({ issueId, targetDir, overwrite }) => {
      try {
        const context = ctx.get(issueId);
        if (!context) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Error: No context found for issue ${issueId}. Run analyze_issue first.`,
              },
            ],
            isError: true,
          };
        }

        const resolvedDir = resolve(targetDir);
        const shouldOverwrite = overwrite ?? false;

        // Split artifacts into code (writable) and docs (manifest-only).
        const codeArtifacts = context.artifacts.filter(a => a.type !== "doc");

        // Conflict detection when overwrite is false.
        if (!shouldOverwrite) {
          const conflicts: string[] = [];
          for (const artifact of codeArtifacts) {
            const destPath = join(resolvedDir, artifact.path);
            if (existsSync(destPath)) {
              conflicts.push(destPath);
            }
          }
          if (conflicts.length > 0) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: JSON.stringify(
                    {
                      issueId,
                      error:
                        "Conflict: the following files already exist. " +
                        "Set overwrite: true to replace them.",
                      conflicts,
                    },
                    null,
                    2
                  ),
                },
              ],
              isError: true,
            };
          }
        }

        // Write all code artifacts.
        const written: {
          path: string;
          taskId: string;
          type: string;
          bytes: number;
        }[] = [];
        let totalBytes = 0;

        for (const artifact of codeArtifacts) {
          const destPath = join(resolvedDir, artifact.path);
          mkdirSync(dirname(destPath), { recursive: true });
          writeFileSync(destPath, artifact.content, "utf8");
          const bytes = Buffer.byteLength(artifact.content, "utf8");
          written.push({
            path: destPath,
            taskId: artifact.taskId,
            type: artifact.type,
            bytes,
          });
          totalBytes += bytes;
        }

        // Generate _manifest.json at the root of the export directory.
        const manifest = {
          issueId,
          exportedAt: new Date().toISOString(),
          targetDir: resolvedDir,
          files: context.artifacts.map(a => ({
            path: a.path,
            taskId: a.taskId,
            type: a.type,
            createdBy: a.createdBy,
            createdAt: a.createdAt,
          })),
        };

        const manifestPath = join(resolvedDir, "_manifest.json");
        mkdirSync(resolvedDir, { recursive: true });
        writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

        console.error(
          `[export_project] Exported ${written.length} file(s) + manifest to ${resolvedDir}`
        );

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  issueId,
                  targetDir: resolvedDir,
                  filesWritten: written.length,
                  totalBytes,
                  manifestPath,
                  files: written,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error("[export_project] error:", message);
        return {
          content: [{ type: "text" as const, text: `Error in export_project: ${message}` }],
          isError: true,
        };
      }
    }
  );

  // -------------------------------------------------------------------------
  // Tool 13: auto_fix
  // -------------------------------------------------------------------------

  server.tool(
    "auto_fix",
    "Re-run failed or rejected tasks through the assigned agent with review feedback",
    {
      issueId: z.string().describe("Issue ID containing the tasks to fix"),
      taskIds: z
        .array(z.string())
        .optional()
        .describe(
          "Optional list of task IDs to fix. " +
            "If omitted, all tasks with status 'failed' or 'review' are included."
        ),
    },
    async ({ issueId, taskIds }) => {
      try {
        const context = ctx.get(issueId);
        if (!context) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Error: No context found for issue ${issueId}.`,
              },
            ],
            isError: true,
          };
        }

        // Collect tasks eligible for auto-fix: status is "failed" or "review".
        const eligibleStatuses: TaskStatus[] = ["failed", "review"];
        let candidates: Task[];

        if (taskIds && taskIds.length > 0) {
          const taskIdSet = new Set(taskIds);
          candidates = context.tasks.filter(
            t => taskIdSet.has(t.id) && eligibleStatuses.includes(t.status)
          );

          // Report any requested IDs that were not eligible.
          const found = new Set(candidates.map(t => t.id));
          const notEligible = taskIds.filter(id => !found.has(id));
          if (notEligible.length > 0) {
            console.error(
              `[auto_fix] Skipping IDs not in eligible state: ${notEligible.join(", ")}`
            );
          }
        } else {
          candidates = context.tasks.filter(t => eligibleStatuses.includes(t.status));
        }

        if (candidates.length === 0) {
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    issueId,
                    fixed: [],
                    message:
                      "No tasks with status 'failed' or 'review' found (matching the requested IDs).",
                  },
                  null,
                  2
                ),
              },
            ],
          };
        }

        // Find the most recent review artifact for the issue.
        // Reviews are stored as doc artifacts created by "reviewer".
        const reviewArtifacts = context.artifacts
          .filter(a => a.type === "doc" && a.createdBy === "reviewer")
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

        const latestReview = reviewArtifacts[0];

        let reviewFeedback = "";
        if (latestReview) {
          try {
            const parsed = JSON.parse(latestReview.content) as {
              summary?: string;
              issues?: { severity: string; file: string; description: string; suggestion: string }[];
            };
            const lines: string[] = [];
            if (parsed.summary) {
              lines.push(`**Review Summary**: ${parsed.summary}`);
            }
            if (parsed.issues && parsed.issues.length > 0) {
              lines.push("", "**Issues identified by reviewer:**");
              for (const issue of parsed.issues) {
                lines.push(
                  `- [${issue.severity.toUpperCase()}] \`${issue.file}\`: ${issue.description}`,
                  `  Suggestion: ${issue.suggestion}`
                );
              }
            }
            reviewFeedback = lines.join("\n");
          } catch {
            // Fallback: use raw content if JSON parsing fails.
            reviewFeedback = latestReview.content.slice(0, 2000);
          }
        }

        let contextPrompt = buildIssueContextPrompt(
          issueId,
          context.tasks,
          context.architecture
        );
        const fixDigest = ctx.getProjectDigest(issueId);
        const fixCodebasePrompt = buildContextPrompt(fixDigest, context.projectContext ?? null);
        if (fixCodebasePrompt) {
          contextPrompt = fixCodebasePrompt + "\n\n" + contextPrompt;
        }

        const fixSummary: {
          taskId: string;
          title: string;
          status: "fixed" | "failed";
          error?: string;
          artifactsAdded: number;
        }[] = [];

        // Process each candidate sequentially to avoid context conflicts.
        for (const task of candidates) {
          const role = task.assignedTo;

          // Only developer agents produce file artifacts we can meaningfully re-run.
          if (role !== "frontend" && role !== "backend") {
            fixSummary.push({
              taskId: task.id,
              title: task.title,
              status: "failed",
              error: `Task is assigned to "${role}" — only frontend/backend tasks can be auto-fixed.`,
              artifactsAdded: 0,
            });
            continue;
          }

          // Retrieve the previous output for this task (if any).
          const previousArtifacts = ctx.getArtifactsForTask(issueId, task.id);
          const previousOutputSection =
            previousArtifacts.length > 0
              ? previousArtifacts
                  .map(a => `### \`${a.path}\`\n\`\`\`\n${a.content}\n\`\`\``)
                  .join("\n\n")
              : task.output
                ? `\`\`\`json\n${task.output}\n\`\`\``
                : "_No previous output available._";

          const fixPrompt = [
            `Fix the following task based on the reviewer's feedback.`,
            ``,
            `## Original Task`,
            `**Title**: ${task.title}`,
            `**Type**: ${task.type}`,
            `**Description**: ${task.description}`,
            ``,
            `## Previous Output`,
            previousOutputSection,
            ``,
            reviewFeedback
              ? `## Reviewer Feedback\n${reviewFeedback}`
              : "## Reviewer Feedback\n_No review feedback available — re-implement from scratch._",
            ``,
            `Produce a complete, corrected implementation that addresses all the issues above.`,
          ].join("\n");

          try {
            ctx.updateTask(issueId, task.id, { status: "in_progress" });

            const response = await runAgentJSON<DeveloperResponse>(
              role,
              fixPrompt,
              contextPrompt
            );

            let artifactsAdded = 0;
            for (const file of response.files) {
              ctx.addArtifact(issueId, {
                taskId: task.id,
                type: "code",
                path: file.path,
                content: file.content,
                createdBy: role,
              });
              artifactsAdded++;
            }

            ctx.updateTask(issueId, task.id, {
              status: "completed",
              output: JSON.stringify(response, null, 2),
            });

            fixSummary.push({
              taskId: task.id,
              title: task.title,
              status: "fixed",
              artifactsAdded,
            });

            console.error(
              `[auto_fix] Fixed task ${task.id} ("${task.title}"), ${artifactsAdded} artifact(s) added.`
            );
          } catch (taskErr) {
            const errMsg = taskErr instanceof Error ? taskErr.message : String(taskErr);
            console.error(`[auto_fix] Task ${task.id} failed to fix: ${errMsg}`);
            try {
              ctx.updateTask(issueId, task.id, { status: "failed" });
            } catch {
              // Ignore secondary error.
            }
            fixSummary.push({
              taskId: task.id,
              title: task.title,
              status: "failed",
              error: errMsg,
              artifactsAdded: 0,
            });
          }
        }

        const fixedCount = fixSummary.filter(s => s.status === "fixed").length;
        const failedCount = fixSummary.filter(s => s.status === "failed").length;

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  issueId,
                  attempted: candidates.length,
                  fixedCount,
                  failedCount,
                  results: fixSummary,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error("[auto_fix] error:", message);
        return {
          content: [{ type: "text" as const, text: `Error in auto_fix: ${message}` }],
          isError: true,
        };
      }
    }
  );
}
