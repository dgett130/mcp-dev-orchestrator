/**
 * src/core/digest.ts
 *
 * Project digest system — condenses a full ProjectContext (which can be
 * 30k+ tokens of raw file content) into a compact, agent-friendly Markdown
 * summary targeting 1500-2500 tokens (~100-180 lines).
 *
 * The digest replaces raw file content in every agent call, dramatically
 * reducing per-call token usage while preserving the structural knowledge
 * agents need (API shapes, file locations, conventions).
 */

import {
  writeFileSync,
  readFileSync,
  mkdirSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import type { ProjectContext, DigestUpdate, KeyFile } from "../types/index.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DIGEST_DIR = ".dev-orchestrator";
const DIGEST_FILE = "project-digest.md";

/** Maximum number of dependencies to list in the digest. */
const MAX_DEPS = 20;

/** Maximum file-tree depth to include in the digest. */
const TREE_MAX_DEPTH = 3;

/** Maximum lines the Recent Changes section may occupy before summarisation. */
const MAX_RECENT_CHANGES_LINES = 30;

// ---------------------------------------------------------------------------
// Signature extraction
// ---------------------------------------------------------------------------

/**
 * Extract only declaration/signature lines from source content.
 * Strips function bodies, class bodies, and implementation details.
 * Returns a compact representation of the public API surface.
 */
export function extractSignatures(content: string, language: string): string {
  const lines = content.split("\n");
  const result: string[] = [];
  const lang = language.toLowerCase();

  if (lang === "typescript" || lang === "javascript") {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trimStart();

      // Exported types, interfaces, enums
      if (
        /^export\s+(type|interface|enum|class|abstract\s+class)\s+/.test(trimmed) ||
        /^export\s+default\s+(class|function)\s+/.test(trimmed)
      ) {
        result.push(line);
        continue;
      }

      // Exported function / arrow function declarations
      if (/^export\s+(async\s+)?function\s+\w+/.test(trimmed)) {
        // Keep only the signature line (stop before the opening brace body)
        const sig = line.replace(/\s*\{.*$/, "").trimEnd();
        result.push(sig + (sig.endsWith("{") ? " ... }" : " { ... }"));
        continue;
      }

      // Exported const / let declarations (arrow functions, objects)
      if (/^export\s+(const|let|var)\s+/.test(trimmed)) {
        // Collapse to a single summary line
        const sig = line.replace(/\s*=\s*.*$/, "").trimEnd();
        result.push(sig + " = ...");
        continue;
      }

      // Method signatures inside a class/interface (indented)
      if (
        /^\s+(public|private|protected|static|async|readonly|abstract)/.test(line) &&
        /[^{]*\(/.test(line)
      ) {
        const sig = line.replace(/\s*\{.*$/, "").trimEnd();
        result.push(sig + (sig.includes("(") ? " { ... }" : ""));
        continue;
      }
    }
  } else if (lang === "java" || lang === "kotlin") {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trimStart();

      // Class / interface declarations (include preceding @Entity, @Table etc. via look-back)
      if (
        /^(public|private|protected)?\s*(class|interface|enum|record|abstract\s+class|@interface)\s+/.test(trimmed)
      ) {
        result.push(line);
        continue;
      }

      // Spring Boot HTTP mapping annotations — include these so agents see endpoint paths
      if (
        /^@(GetMapping|PostMapping|PutMapping|PatchMapping|DeleteMapping|RequestMapping)\s*/.test(trimmed)
      ) {
        result.push(line);
        continue;
      }

      // JPA/Hibernate annotations relevant to schema understanding
      if (
        /^@(Entity|Table|Column|Id|GeneratedValue|ManyToOne|OneToMany|ManyToMany|OneToOne|MapsId|JoinColumn|Embedded|Embeddable|Enumerated|Lob|Transient)\b/.test(trimmed)
      ) {
        result.push(line);
        continue;
      }

      // Persistence-relevant field declarations (detect field lines: type fieldName)
      // Only include non-private or annotated fields to keep the output compact.
      if (
        /^(private|protected|public)\s+\S+\s+\w+\s*[=;,)]/.test(trimmed) &&
        // Skip boilerplate-looking lines like logger fields
        !/Logger|log\s*=/.test(trimmed) &&
        !trimmed.startsWith("//") &&
        !trimmed.startsWith("*")
      ) {
        // Keep only the declaration part, trim any initializer.
        const fieldSig = line.replace(/\s*=\s*.+$/, "").replace(/\s*\{.*$/, "").trimEnd();
        result.push(fieldSig + (fieldSig.endsWith(";") ? "" : ";"));
        continue;
      }

      // Public/protected method declarations
      if (
        /^(public|protected|static|final|abstract|override|fun\s+)\s*/.test(trimmed) &&
        /\w+\s*\(/.test(trimmed) &&
        !trimmed.startsWith("//") &&
        !trimmed.startsWith("*")
      ) {
        const sig = line.replace(/\s*\{.*$/, "").trimEnd();
        result.push(sig + (sig.includes("{") ? " { ... }" : ""));
        continue;
      }

      // Other annotations (Spring, Lombok, validation, etc.) — skip @Override to reduce noise
      if (
        trimmed.startsWith("@") &&
        !trimmed.startsWith("@Override") &&
        !trimmed.startsWith("@SuppressWarnings")
      ) {
        result.push(line);
        continue;
      }

      // Spring Data repository interface extends clause
      if (/extends\s+\w+Repository/.test(trimmed)) {
        result.push(line);
        continue;
      }
    }
  } else if (lang === "python") {
    for (const line of lines) {
      const trimmed = line.trimStart();
      if (trimmed.startsWith("class ") || trimmed.startsWith("def ") || trimmed.startsWith("async def ")) {
        result.push(line);
      }
    }
  } else if (lang === "go") {
    for (const line of lines) {
      const trimmed = line.trimStart();
      if (
        trimmed.startsWith("func ") ||
        trimmed.startsWith("type ") ||
        trimmed.startsWith("var ") ||
        trimmed.startsWith("const ")
      ) {
        result.push(line.replace(/\s*\{.*$/, "").trimEnd());
      }
    }
  } else if (lang === "rust") {
    for (const line of lines) {
      const trimmed = line.trimStart();
      if (
        trimmed.startsWith("pub fn ") ||
        trimmed.startsWith("pub struct ") ||
        trimmed.startsWith("pub enum ") ||
        trimmed.startsWith("pub trait ") ||
        trimmed.startsWith("fn ") ||
        trimmed.startsWith("struct ") ||
        trimmed.startsWith("enum ")
      ) {
        result.push(line.replace(/\s*\{.*$/, "").trimEnd());
      }
    }
  } else {
    // Generic: keep only non-blank, non-comment lines that look like declarations.
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith("//") && !trimmed.startsWith("#") && !trimmed.startsWith("*")) {
        result.push(line);
      }
    }
  }

  return result.join("\n");
}

// ---------------------------------------------------------------------------
// Language detection helper
// ---------------------------------------------------------------------------

function languageFromPath(filePath: string): string {
  const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    ts: "typescript",
    tsx: "typescript",
    js: "javascript",
    mjs: "javascript",
    java: "java",
    kt: "kotlin",
    py: "python",
    go: "go",
    rs: "rust",
  };
  return map[ext] ?? "text";
}

// ---------------------------------------------------------------------------
// File-tree compactor
// ---------------------------------------------------------------------------

/**
 * Trim a full file-tree string to at most `maxDepth` levels of nesting.
 * The tree is already formatted as `  ├── name/` lines by the scanner.
 */
function compactFileTree(fullTree: string, maxDepth: number): string {
  const lines = fullTree.split("\n");
  const result: string[] = [];

  for (const line of lines) {
    // Depth = number of 2-space indent units before the ├── marker
    const indent = line.match(/^( *)/)?.[1].length ?? 0;
    const depth = Math.floor(indent / 2);
    if (depth <= maxDepth) {
      result.push(line);
    }
  }

  return result.join("\n");
}

// ---------------------------------------------------------------------------
// Dependency categorisation
// ---------------------------------------------------------------------------

const DEP_CATEGORIES: { label: string; patterns: RegExp[] }[] = [
  {
    label: "framework",
    patterns: [
      /^@angular/, /^react(-dom)?$/, /^vue$/, /^svelte$/, /^next$/, /^nuxt/,
      /^@nestjs/, /^express$/, /^fastify$/, /^hono$/,
    ],
  },
  {
    label: "database / ORM",
    patterns: [/^prisma/, /^@prisma/, /^typeorm$/, /^drizzle-orm$/, /^mongoose$/, /^pg$/, /^postgres$/, /^mysql/, /^better-sqlite3$/, /^redis/, /^ioredis$/],
  },
  {
    label: "auth",
    patterns: [/^jsonwebtoken$/, /^passport/, /^jose$/, /^bcrypt/, /^argon2$/],
  },
  {
    label: "testing",
    patterns: [/^jest/, /^vitest$/, /^mocha$/, /^chai$/, /^supertest$/, /^@testing-library/],
  },
  {
    label: "tooling",
    patterns: [/^vite$/, /^webpack$/, /^esbuild$/, /^typescript$/, /^ts-node$/, /^zod$/],
  },
];

/**
 * Select up to `MAX_DEPS` of the most relevant dependencies and group them
 * by category. Dependencies that don't match any category are labelled "other".
 */
function categorizeDeps(
  dependencies: Record<string, string>
): { label: string; deps: string[] }[] {
  const entries = Object.entries(dependencies);
  const assigned = new Set<string>();
  const groups: { label: string; deps: string[] }[] = [];

  for (const { label, patterns } of DEP_CATEGORIES) {
    const matched = entries
      .filter(([name]) => patterns.some(p => p.test(name)) && !assigned.has(name))
      .map(([name, version]) => `${name}@${version}`);

    if (matched.length > 0) {
      matched.forEach(d => assigned.add(d.split("@")[0]));
      groups.push({ label, deps: matched });
    }
  }

  // Remaining unclassified deps — cap at what's left of the budget
  const used = groups.reduce((acc, g) => acc + g.deps.length, 0);
  const remaining = entries
    .filter(([name]) => !assigned.has(name))
    .map(([name, version]) => `${name}@${version}`)
    .slice(0, Math.max(0, MAX_DEPS - used));

  if (remaining.length > 0) {
    groups.push({ label: "other", deps: remaining });
  }

  return groups;
}

// ---------------------------------------------------------------------------
// Spring Boot digest helpers
// ---------------------------------------------------------------------------

/** Max lines of migration file content to include verbatim in the digest. */
const MIGRATION_MAX_LINES = 100;

/**
 * Extract a terse one-line summary of an entity class from its raw content.
 * Looks for @Table(name=...) and field names to build a compact description.
 */
function summarizeEntity(className: string, content: string): string {
  // Try to find @Table(name="...") for the actual table name.
  const tableMatch = content.match(/@Table\s*\(\s*(?:name\s*=\s*)?["']?([\w.]+)["']?/);
  const tableName = tableMatch ? tableMatch[1] : className.replace(/Entity$/, "").toLowerCase();

  // Collect non-trivial field names (skip id, audit fields).
  const skipFields = new Set(["id", "createdAt", "updatedAt", "deletedAt", "version"]);
  const fieldNames: string[] = [];
  for (const match of content.matchAll(/private\s+\S+\s+(\w+)\s*[=;]/g)) {
    const name = match[1];
    if (!skipFields.has(name) && fieldNames.length < 8) {
      fieldNames.push(name);
    }
  }

  return `(table: ${tableName})${fieldNames.length > 0 ? ` — fields: ${fieldNames.join(", ")}` : ""}`;
}

/**
 * Extract the extends clause from a Spring Data repository interface.
 */
function summarizeRepository(content: string): string {
  const extendsMatch = content.match(/\bextends\s+([\w<>, ]+)/);
  return extendsMatch ? `extends ${extendsMatch[1].trim()}` : "";
}

/**
 * Extract HTTP endpoint paths from a controller class.
 * Returns a compact list of "METHOD /path" strings.
 */
function extractEndpoints(content: string): string[] {
  const endpoints: string[] = [];
  const lines = content.split("\n");

  // Base path from class-level @RequestMapping.
  let basePath = "";
  for (const line of lines.slice(0, 30)) {
    const baseMatch = line.match(/@RequestMapping\s*\(\s*(?:value\s*=\s*)?["']?([^"'\s,)]+)/);
    if (baseMatch) { basePath = baseMatch[1]; break; }
  }

  for (const line of lines) {
    const trimmed = line.trim();
    const methodMap: Record<string, string> = {
      "@GetMapping": "GET", "@PostMapping": "POST", "@PutMapping": "PUT",
      "@PatchMapping": "PATCH", "@DeleteMapping": "DELETE",
    };
    for (const [annotation, method] of Object.entries(methodMap)) {
      if (trimmed.startsWith(annotation)) {
        const pathMatch = trimmed.match(/["']([^"']+)["']/);
        const path = pathMatch ? pathMatch[1] : "/";
        endpoints.push(`${method} ${basePath}${path}`);
        break;
      }
    }
  }
  return endpoints;
}

/**
 * Extract public method signatures from a service class (non-private only).
 */
function extractServiceMethods(content: string): string[] {
  const methods: string[] = [];
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (
      /^public\s+/.test(trimmed) &&
      /\w+\s*\(/.test(trimmed) &&
      !trimmed.startsWith("//") &&
      !trimmed.startsWith("*") &&
      !trimmed.startsWith("public class") &&
      !trimmed.startsWith("public interface")
    ) {
      const sig = trimmed.replace(/\s*\{.*$/, "").trim();
      if (sig.includes("(")) {
        methods.push(sig);
      }
    }
  }
  return methods;
}

/**
 * Generate the Spring Boot-specific digest sections:
 *  4b. Database Schema (migration file contents)
 *  4c. Application Layers (entities, repositories, services, controllers, DTOs)
 *
 * These are MANDATORY for Spring Boot so that agents cannot hallucinate
 * schema or layer details that conflict with what already exists.
 */
function generateSpringBootSections(keyFiles: KeyFile[]): string[] {
  const lines: string[] = [];

  // --- Section 4b: Database Schema ---
  const migrationFiles = keyFiles.filter(f => f.role === "migration");
  if (migrationFiles.length > 0) {
    lines.push("## 4b. Database Schema (Existing Migrations — DO NOT RECREATE)", "");
    lines.push(
      "> CRITICAL: These migration files define the current database schema.",
      "> When adding new schema objects, EXTEND with a new migration file.",
      "> NEVER recreate tables or columns that already exist.",
      ""
    );
    for (const mf of migrationFiles) {
      const ext = mf.path.split(".").pop()?.toLowerCase() ?? "yaml";
      const lang = ext === "xml" ? "xml" : ext === "sql" ? "sql" : "yaml";
      const contentLines = mf.content.split("\n");
      const truncated = contentLines.length > MIGRATION_MAX_LINES;
      const displayContent = truncated
        ? contentLines.slice(0, MIGRATION_MAX_LINES).join("\n") +
          `\n... (truncated, ${contentLines.length - MIGRATION_MAX_LINES} more lines)`
        : mf.content;
      lines.push(`### \`${mf.path}\``);
      lines.push("```" + lang);
      lines.push(displayContent);
      lines.push("```", "");
    }
  }

  // --- Section 4c: Application Layers ---
  const entityFiles = keyFiles.filter(f => f.role === "entity");
  const repositoryFiles = keyFiles.filter(f => f.role === "repository");
  const serviceFiles = keyFiles.filter(f => f.role === "service");
  const controllerFiles = keyFiles.filter(f => f.role === "controller");
  const dtoFiles = keyFiles.filter(f => f.role === "dto");
  const mapperFiles = keyFiles.filter(f => f.role === "mapper");

  const hasLayers =
    entityFiles.length + repositoryFiles.length + serviceFiles.length +
    controllerFiles.length + dtoFiles.length + mapperFiles.length > 0;

  if (!hasLayers) return lines;

  lines.push("## 4c. Application Layers (Existing — DO NOT DUPLICATE)", "");

  if (entityFiles.length > 0) {
    lines.push("### Entities");
    for (const ef of entityFiles) {
      const className = ef.path.split("/").pop()?.replace(/\.(java|kt)$/, "") ?? ef.path;
      const summary = summarizeEntity(className, ef.content);
      lines.push(`- \`${className}\` ${summary}`);
    }
    lines.push("");
  }

  if (repositoryFiles.length > 0) {
    lines.push("### Repositories");
    for (const rf of repositoryFiles) {
      const className = rf.path.split("/").pop()?.replace(/\.(java|kt)$/, "") ?? rf.path;
      const ext = summarizeRepository(rf.content);
      // Extract custom query methods (findBy..., countBy..., etc.)
      const customMethods: string[] = [];
      for (const line of rf.content.split("\n")) {
        const t = line.trim();
        if (
          /\b(find|count|delete|exists|get|query)By\w+\s*\(/.test(t) &&
          !t.startsWith("//") && !t.startsWith("*")
        ) {
          customMethods.push(t.replace(/\s*\{.*$/, "").trim());
        }
      }
      const methodSummary = customMethods.length > 0
        ? ` — custom methods: ${customMethods.slice(0, 4).join(", ")}`
        : "";
      lines.push(`- \`${className}\`${ext ? ` ${ext}` : ""}${methodSummary}`);
    }
    lines.push("");
  }

  if (serviceFiles.length > 0) {
    lines.push("### Services");
    for (const sf of serviceFiles) {
      const className = sf.path.split("/").pop()?.replace(/\.(java|kt)$/, "") ?? sf.path;
      const methods = extractServiceMethods(sf.content);
      const methodStr = methods.length > 0
        ? ` — methods: ${methods.slice(0, 5).join(", ")}`
        : "";
      lines.push(`- \`${className}\`${methodStr}`);
    }
    lines.push("");
  }

  if (controllerFiles.length > 0) {
    lines.push("### Controllers");
    for (const cf of controllerFiles) {
      const className = cf.path.split("/").pop()?.replace(/\.(java|kt)$/, "") ?? cf.path;
      const endpoints = extractEndpoints(cf.content);
      const endpointStr = endpoints.length > 0
        ? ` — endpoints: ${endpoints.join(", ")}`
        : "";
      lines.push(`- \`${className}\`${endpointStr}`);
    }
    lines.push("");
  }

  if (dtoFiles.length > 0) {
    lines.push("### DTOs / Requests / Responses");
    for (const df of dtoFiles) {
      const className = df.path.split("/").pop()?.replace(/\.(java|kt)$/, "") ?? df.path;
      // Try to list fields briefly.
      const fieldNames: string[] = [];
      for (const match of df.content.matchAll(/(?:private|public)\s+\S+\s+(\w+)\s*[=;,)]/g)) {
        if (fieldNames.length < 8) fieldNames.push(match[1]);
      }
      const fieldStr = fieldNames.length > 0 ? ` — fields: ${fieldNames.join(", ")}` : "";
      lines.push(`- \`${className}\`${fieldStr}`);
    }
    lines.push("");
  }

  if (mapperFiles.length > 0) {
    lines.push("### Mappers");
    for (const mf of mapperFiles) {
      const className = mf.path.split("/").pop()?.replace(/\.(java|kt)$/, "") ?? mf.path;
      lines.push(`- \`${className}\``);
    }
    lines.push("");
  }

  return lines;
}

// ---------------------------------------------------------------------------
// generateDigest
// ---------------------------------------------------------------------------

/**
 * Generate a compact, agent-friendly Markdown digest from a full ProjectContext.
 * Target size: 1500-2500 tokens for most projects; up to ~4000 tokens for
 * Spring Boot projects where existing schema information is critical.
 */
export function generateDigest(projectContext: ProjectContext): string {
  const lines: string[] = [];
  const {
    name, framework, techStack, conventions, dependencies, keyFiles, fileTree, scripts,
    modules, basePackage,
  } = projectContext;

  const isSpringBoot =
    framework === "Spring Boot" ||
    techStack.includes("Spring Boot") ||
    conventions.framework === "spring-boot";

  // ------------------------------------------------------------------
  // Section 1: Project Overview
  // ------------------------------------------------------------------
  lines.push("# Project Digest", "");
  lines.push("## 1. Project Overview", "");
  lines.push(`**Name**: ${name}`);
  if (framework) lines.push(`**Framework**: ${framework}`);
  lines.push(`**Language**: ${conventions.language}`);
  if (conventions.moduleSystem) lines.push(`**Module System**: ${conventions.moduleSystem}`);
  lines.push(`**Tech Stack**: ${techStack.join(", ")}`);
  if (basePackage) lines.push(`**Base Package**: ${basePackage}`);

  // Multi-module summary (Gradle/Maven)
  if (modules && modules.length > 0) {
    lines.push(`**Modules**: ${modules.map(m => `${m.name} (${m.type})`).join(", ")}`);
  }

  // Framework layer pattern hint for agents
  if (conventions.frameworkPatterns) {
    lines.push(`**Layer Pattern**: ${conventions.frameworkPatterns}`);
  }

  // One-line description from the README key file (first non-heading line)
  const readme = keyFiles.find(f => f.path.toLowerCase().endsWith("readme.md"));
  if (readme) {
    const descLine = readme.content
      .split("\n")
      .find(l => l.trim() && !l.startsWith("#"));
    if (descLine) {
      lines.push(`**Description**: ${descLine.trim().slice(0, 200)}`);
    }
  }
  lines.push("");

  // ------------------------------------------------------------------
  // Section 2: Tech Stack & Dependencies
  // ------------------------------------------------------------------
  lines.push("## 2. Tech Stack & Dependencies", "");
  const depGroups = categorizeDeps(dependencies);
  if (depGroups.length > 0) {
    for (const group of depGroups) {
      lines.push(`**${group.label}**: ${group.deps.join(", ")}`);
    }
  } else {
    lines.push("_No dependencies detected._");
  }

  if (scripts && Object.keys(scripts).length > 0) {
    const scriptNames = Object.keys(scripts).slice(0, 8).join(", ");
    lines.push(`**Scripts**: ${scriptNames}`);
  }
  lines.push("");

  // ------------------------------------------------------------------
  // Section 3: Architecture
  // ------------------------------------------------------------------
  lines.push("## 3. Architecture", "");

  // Identify top-level directories from the file tree
  const treeLines = fileTree.split("\n").slice(1); // skip the root line
  const topLevelDirs = treeLines
    .filter(l => {
      const indent = l.match(/^( *)/)?.[1].length ?? 0;
      return indent === 0 && l.includes("/");
    })
    .map(l => l.replace(/^[├└─\s]+/, "").replace(/\/$/, "").trim())
    .filter(Boolean);

  if (topLevelDirs.length > 0) {
    lines.push("**Top-level directories:**");
    for (const dir of topLevelDirs) {
      // Guess a one-line purpose from the name
      const purpose = guessDirectoryPurpose(dir);
      lines.push(`- \`${dir}/\` — ${purpose}`);
    }
    lines.push("");
  }

  // Entry points
  const entryPoints = keyFiles.filter(f => f.role === "entry-point");
  if (entryPoints.length > 0) {
    lines.push(`**Entry points**: ${entryPoints.map(f => f.path).join(", ")}`);
    lines.push("");
  }

  // ------------------------------------------------------------------
  // Section 4: Key Interfaces (signatures only)
  // ------------------------------------------------------------------
  lines.push("## 4. Key Interfaces", "");

  // Prioritize: entry-point > model/type > controller/service > config
  const priorityOrder = ["entry-point", "model", "controller", "service", "config", "source"];
  const sortedKeyFiles = [...keyFiles].sort((a, b) => {
    const pa = priorityOrder.indexOf(a.role);
    const pb = priorityOrder.indexOf(b.role);
    return (pa === -1 ? 99 : pa) - (pb === -1 ? 99 : pb);
  });

  for (const kf of sortedKeyFiles) {
    const lang = languageFromPath(kf.path);
    const isCode = ["typescript", "javascript", "java", "kotlin", "python", "go", "rust"].includes(lang);
    const isConfig = kf.role === "config";

    if (isConfig) {
      // Config files: just the path and a one-line summary
      lines.push(`### \`${kf.path}\` (config)`);
      lines.push(summarizeConfig(kf.path, kf.content));
      lines.push("");
      continue;
    }

    if (!isCode) continue;

    const sigs = extractSignatures(kf.content, lang);
    if (!sigs.trim()) continue;

    lines.push(`### \`${kf.path}\``);
    lines.push("```" + lang);
    lines.push(sigs);
    lines.push("```");
    lines.push("");
  }

  // ------------------------------------------------------------------
  // Sections 4b & 4c: Spring Boot — Database Schema and Application Layers
  // These are injected after Section 4 so they are prominent and agents
  // cannot miss the existing schema before generating any code.
  // ------------------------------------------------------------------
  if (isSpringBoot) {
    const springBootLines = generateSpringBootSections(keyFiles);
    if (springBootLines.length > 0) {
      lines.push(...springBootLines);
    }
  }

  // ------------------------------------------------------------------
  // Section 5: Conventions
  // ------------------------------------------------------------------
  lines.push("## 5. Conventions", "");
  const convParts: string[] = [`Language: ${conventions.language}`];
  if (conventions.moduleSystem) convParts.push(`Modules: ${conventions.moduleSystem}`);
  if (conventions.namingStyle) convParts.push(`Naming: ${conventions.namingStyle}`);
  if (conventions.testFramework) convParts.push(`Tests: ${conventions.testFramework}`);
  if (conventions.indentation) convParts.push(`Indent: ${conventions.indentation}`);
  lines.push(convParts.join(" | "));
  lines.push("");

  // ------------------------------------------------------------------
  // Section 6: File Tree (shallow)
  // ------------------------------------------------------------------
  lines.push("## 6. File Tree (top 3 levels)", "");
  lines.push("```");
  lines.push(compactFileTree(fileTree, TREE_MAX_DEPTH));
  lines.push("```");
  lines.push("");

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Helpers for Section 3 & 4
// ---------------------------------------------------------------------------

/** Guess a one-line purpose for a top-level directory based on its name. */
function guessDirectoryPurpose(dir: string): string {
  const lower = dir.toLowerCase();
  const known: Record<string, string> = {
    src: "main source code",
    lib: "shared library code",
    app: "application code",
    test: "test suites",
    tests: "test suites",
    spec: "test suites",
    docs: "documentation",
    doc: "documentation",
    scripts: "build/utility scripts",
    config: "configuration files",
    infra: "infrastructure definitions",
    migrations: "database migrations",
    public: "static public assets",
    assets: "static assets",
    dist: "compiled output",
    build: "build artifacts",
    types: "shared TypeScript types",
    components: "UI components",
    pages: "page-level components",
    hooks: "React/Vue hooks",
    stores: "state management stores",
    services: "service/business logic layer",
    api: "API route handlers",
    routes: "HTTP routing definitions",
    models: "data models/entities",
    controllers: "request controllers",
    middleware: "HTTP middleware",
    utils: "utility helpers",
    helpers: "utility helpers",
    core: "core domain logic",
    data: "data files or database",
    docker: "Docker configuration",
    k8s: "Kubernetes manifests",
    ".github": "GitHub Actions and templates",
    ".dev-orchestrator": "MCP Dev Orchestrator state",
  };
  return known[lower] ?? "project module";
}

/** Produce a one-line summary for a config file. */
function summarizeConfig(filePath: string, content: string): string {
  const name = filePath.split("/").pop()?.toLowerCase() ?? "";
  if (name === "package.json") {
    try {
      const pkg = JSON.parse(content) as { name?: string; version?: string; description?: string };
      return `npm package: ${pkg.name ?? "unknown"} v${pkg.version ?? "?"}${pkg.description ? ` — ${pkg.description.slice(0, 80)}` : ""}`;
    } catch {
      return "npm package manifest";
    }
  }
  if (name === "tsconfig.json") return "TypeScript compiler configuration";
  if (name === "angular.json") return "Angular workspace configuration";
  if (name.startsWith(".env")) return "environment variable definitions";
  if (name.includes("docker-compose")) return "Docker Compose service definitions";
  if (name === "dockerfile") return "Docker image build instructions";
  if (name === "cargo.toml") return "Rust crate manifest";
  if (name === "go.mod") return "Go module definition";
  if (name === "pom.xml") return "Maven project object model";
  if (name.startsWith("build.gradle")) return "Gradle build script";
  if (name === "requirements.txt") return "Python dependencies";
  if (name === "pyproject.toml") return "Python project configuration";
  if (name.startsWith("vite.config")) return "Vite bundler configuration";
  if (name.startsWith("next.config")) return "Next.js configuration";
  return `configuration: ${filePath}`;
}

// ---------------------------------------------------------------------------
// saveDigest / loadDigest
// ---------------------------------------------------------------------------

/**
 * Write the digest string to `{projectRoot}/.dev-orchestrator/project-digest.md`.
 * Creates the directory if it does not exist.
 */
export function saveDigest(projectRoot: string, digest: string): void {
  const dir = join(projectRoot, DIGEST_DIR);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, DIGEST_FILE), digest, "utf8");
}

/**
 * Read the digest file if it exists. Returns null if the file is absent.
 */
export function loadDigest(projectRoot: string): string | null {
  const filePath = join(projectRoot, DIGEST_DIR, DIGEST_FILE);
  if (!existsSync(filePath)) return null;
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// updateDigest
// ---------------------------------------------------------------------------

/**
 * Append or replace a `## Recent Changes` section at the end of the digest.
 * If the section already exceeds MAX_RECENT_CHANGES_LINES lines it is
 * summarised to a single bullet before the new entries are appended.
 */
export function updateDigest(
  projectRoot: string,
  existingDigest: string,
  changes: DigestUpdate
): string {
  const SECTION_HEADER = "## Recent Changes";
  const now = new Date().toISOString().slice(0, 16).replace("T", " ");

  // Build the new entries block
  const newLines: string[] = [`### ${now}`];

  if (changes.newFiles.length > 0) {
    newLines.push("**New files:**");
    for (const f of changes.newFiles) {
      newLines.push(`- \`${f.path}\` — ${f.description}`);
    }
  }

  if (changes.modifiedFiles.length > 0) {
    newLines.push("**Modified files:**");
    for (const f of changes.modifiedFiles) {
      newLines.push(`- \`${f.path}\` — ${f.description}`);
    }
  }

  if (changes.newDependencies && changes.newDependencies.length > 0) {
    newLines.push(`**New dependencies:** ${changes.newDependencies.join(", ")}`);
  }

  if (changes.architectureNotes) {
    newLines.push(`**Notes:** ${changes.architectureNotes}`);
  }

  // Split the digest at the existing Recent Changes section (if any)
  const sectionIdx = existingDigest.indexOf(`\n${SECTION_HEADER}`);
  let baseDigest: string;
  let existingSection: string;

  if (sectionIdx !== -1) {
    baseDigest = existingDigest.slice(0, sectionIdx).trimEnd();
    existingSection = existingDigest.slice(sectionIdx + 1); // skip the leading \n
  } else {
    baseDigest = existingDigest.trimEnd();
    existingSection = "";
  }

  // Count existing recent-changes lines
  const existingLines = existingSection.split("\n").filter(Boolean);
  let finalSection: string;

  if (existingLines.length > MAX_RECENT_CHANGES_LINES) {
    // Summarise older changes to a single bullet
    const count = existingLines.filter(l => l.startsWith("### ")).length;
    finalSection = [
      SECTION_HEADER,
      "",
      `_${count} older change set(s) summarised — see git history for details._`,
      "",
      ...newLines,
      "",
    ].join("\n");
  } else if (existingSection) {
    finalSection = [
      existingSection.trimEnd(),
      "",
      ...newLines,
      "",
    ].join("\n");
  } else {
    finalSection = [SECTION_HEADER, "", ...newLines, ""].join("\n");
  }

  const updated = `${baseDigest}\n\n${finalSection}`;

  // Persist to disk
  saveDigest(projectRoot, updated);

  return updated;
}
