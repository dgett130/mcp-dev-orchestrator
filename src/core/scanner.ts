/**
 * src/core/scanner.ts
 *
 * Project scanner — analyzes a directory on disk and builds a rich
 * ProjectContext that agents can use to understand an existing codebase
 * before generating or modifying code.
 *
 * Key design decisions:
 * - Uses only synchronous Node.js fs APIs (readdirSync / statSync / readFileSync)
 *   so the caller can await a single top-level async wrapper without nested
 *   async complexity inside the tree walk.
 * - File content is truncated to MAX_LINES_PER_FILE to keep context manageable.
 * - The directory tree is capped at MAX_DEPTH levels.
 * - A fixed set of directories is always excluded (node_modules, .git, etc.).
 */

import {
  readdirSync,
  statSync,
  readFileSync,
  existsSync,
} from "node:fs";
import { join, relative, extname, basename } from "node:path";
import type { ProjectContext, KeyFile, ProjectConventions, ProjectModule, ScanOptions } from "../types/index.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const MAX_DEPTH = 5;
const MAX_LINES_PER_FILE = 200;
/** Extended line limit for migration and entity files in Spring Boot projects. */
const MAX_LINES_MIGRATION_ENTITY = 300;
const DEFAULT_MAX_FILE_SIZE = 100 * 1024; // 100 KB
const DEFAULT_MAX_FILES = 50;
/** Increased key-file budget for Spring Boot projects (schema info is critical). */
const SPRING_BOOT_MAX_FILES = 80;

/** Directories that are always excluded from scanning. */
const ALWAYS_EXCLUDE_DIRS = new Set([
  "node_modules",
  ".git",
  "build",
  "dist",
  "target",
  ".next",
  "__pycache__",
  ".gradle",
  ".idea",
  ".vscode",
  "out",
  "coverage",
  ".nyc_output",
  ".cache",
  ".parcel-cache",
  "vendor",
  ".dart_tool",
  ".pub-cache",
]);

// ---------------------------------------------------------------------------
// Gitignore helpers
// ---------------------------------------------------------------------------

/**
 * Read .gitignore in the project root (if present) and return a set of
 * simple glob-free patterns.  We only handle the most common cases:
 * exact directory/file names and patterns with a single leading slash.
 * Complex globs are skipped — correctness here is best-effort.
 */
function readGitignorePatterns(projectRoot: string): Set<string> {
  const gitignorePath = join(projectRoot, ".gitignore");
  const patterns = new Set<string>();
  if (!existsSync(gitignorePath)) return patterns;

  try {
    const content = readFileSync(gitignorePath, "utf8");
    for (const raw of content.split("\n")) {
      const line = raw.trim();
      // Skip comments and empty lines.
      if (!line || line.startsWith("#")) continue;
      // Strip leading slash for path-anchored patterns.
      const normalized = line.startsWith("/") ? line.slice(1) : line;
      // Skip patterns containing wildcards — too complex to evaluate here.
      if (normalized.includes("*") || normalized.includes("?")) continue;
      // Strip trailing slash (directory markers).
      patterns.add(normalized.replace(/\/$/, ""));
    }
  } catch {
    // Non-fatal — proceed without gitignore filtering.
  }

  return patterns;
}

// ---------------------------------------------------------------------------
// Directory tree walk
// ---------------------------------------------------------------------------

interface WalkEntry {
  absolutePath: string;
  relativePath: string;
  isDirectory: boolean;
}

/**
 * Recursively walk a directory tree up to `maxDepth` levels deep.
 * Returns a flat list of all non-excluded files and directories.
 */
function walkDirectory(
  dir: string,
  rootPath: string,
  depth: number,
  maxDepth: number,
  gitignorePatterns: Set<string>,
  excludePatterns: string[]
): WalkEntry[] {
  if (depth > maxDepth) return [];

  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }

  const results: WalkEntry[] = [];

  for (const name of entries) {
    // Apply exclusion rules — always-exclude set, gitignore, and caller patterns.
    if (ALWAYS_EXCLUDE_DIRS.has(name)) continue;
    if (gitignorePatterns.has(name)) continue;
    if (excludePatterns.some(p => name === p || name.endsWith(p))) continue;

    const absolutePath = join(dir, name);
    const relativePath = relative(rootPath, absolutePath).replace(/\\/g, "/");

    let stat;
    try {
      stat = statSync(absolutePath);
    } catch {
      continue;
    }

    results.push({ absolutePath, relativePath, isDirectory: stat.isDirectory() });

    if (stat.isDirectory()) {
      results.push(
        ...walkDirectory(absolutePath, rootPath, depth + 1, maxDepth, gitignorePatterns, excludePatterns)
      );
    }
  }

  return results;
}

// ---------------------------------------------------------------------------
// File tree formatter
// ---------------------------------------------------------------------------

/**
 * Build a `tree`-style ASCII representation of the directory structure.
 * Only directories and files up to MAX_DEPTH are included.
 */
function buildFileTree(entries: WalkEntry[], rootName: string): string {
  const lines: string[] = [`${rootName}/`];

  // Group entries by their parent path for indentation.
  for (const entry of entries) {
    const parts = entry.relativePath.split("/");
    const depth = parts.length - 1;
    const indent = "  ".repeat(depth);
    const prefix = entry.isDirectory ? "├── " : "├── ";
    lines.push(`${indent}${prefix}${parts[parts.length - 1]}${entry.isDirectory ? "/" : ""}`);
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Tech-stack detection
// ---------------------------------------------------------------------------

interface TechStackInfo {
  techStack: string[];
  framework?: string;
  dependencies: Record<string, string>;
  scripts?: Record<string, string>;
}

/**
 * Read well-known config files from the project root to identify the tech
 * stack, framework, and dependency list.
 */
function detectTechStack(projectRoot: string): TechStackInfo {
  const techStack: string[] = [];
  const dependencies: Record<string, string> = {};
  let framework: string | undefined;
  let scripts: Record<string, string> | undefined;

  // --- package.json (Node.js / npm) ---
  const packageJsonPath = join(projectRoot, "package.json");
  if (existsSync(packageJsonPath)) {
    try {
      const pkg = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
        scripts?: Record<string, string>;
        name?: string;
        type?: string;
      };

      techStack.push("Node.js");

      // Merge runtime + dev dependencies.
      Object.assign(dependencies, pkg.dependencies ?? {}, pkg.devDependencies ?? {});

      scripts = pkg.scripts;

      // Detect TypeScript.
      if (dependencies["typescript"] || dependencies["@types/node"]) {
        techStack.push("TypeScript");
      }

      // Detect specific frameworks.
      if (dependencies["@angular/core"]) {
        techStack.push("Angular");
        framework = "Angular";
      } else if (dependencies["next"]) {
        techStack.push("Next.js");
        framework = "Next.js";
      } else if (dependencies["nuxt"]) {
        techStack.push("Nuxt.js");
        framework = "Nuxt.js";
      } else if (dependencies["react"]) {
        techStack.push("React");
        framework = "React";
      } else if (dependencies["vue"]) {
        techStack.push("Vue");
        framework = "Vue";
      } else if (dependencies["svelte"]) {
        techStack.push("Svelte");
        framework = "Svelte";
      }

      // Detect backend frameworks.
      if (dependencies["express"]) techStack.push("Express");
      if (dependencies["fastify"]) techStack.push("Fastify");
      if (dependencies["@nestjs/core"]) { techStack.push("NestJS"); framework ??= "NestJS"; }
      if (dependencies["hono"]) techStack.push("Hono");

      // Detect databases / ORMs.
      if (dependencies["pg"] || dependencies["postgres"]) techStack.push("PostgreSQL");
      if (dependencies["mysql2"] || dependencies["mysql"]) techStack.push("MySQL");
      if (dependencies["mongoose"] || dependencies["mongodb"]) techStack.push("MongoDB");
      if (dependencies["redis"] || dependencies["ioredis"]) techStack.push("Redis");
      if (dependencies["better-sqlite3"] || dependencies["sqlite3"]) techStack.push("SQLite");
      if (dependencies["prisma"] || dependencies["@prisma/client"]) techStack.push("Prisma");
      if (dependencies["typeorm"]) techStack.push("TypeORM");
      if (dependencies["drizzle-orm"]) techStack.push("Drizzle");

      // Detect test frameworks.
      if (dependencies["jest"] || dependencies["@jest/core"]) techStack.push("Jest");
      if (dependencies["vitest"]) techStack.push("Vitest");
      if (dependencies["mocha"]) techStack.push("Mocha");

      // Detect tooling.
      if (dependencies["zod"]) techStack.push("Zod");
      if (dependencies["vite"]) techStack.push("Vite");
      if (dependencies["webpack"]) techStack.push("Webpack");
      if (dependencies["esbuild"]) techStack.push("esbuild");
    } catch {
      // Malformed JSON — skip.
    }
  }

  // --- pom.xml (Java / Maven) ---
  const pomPath = join(projectRoot, "pom.xml");
  if (existsSync(pomPath)) {
    techStack.push("Java", "Maven");
    try {
      const content = readFileSync(pomPath, "utf8").slice(0, 3000);
      if (content.includes("spring-boot")) { techStack.push("Spring Boot"); framework ??= "Spring Boot"; }
      if (content.includes("quarkus")) { techStack.push("Quarkus"); framework ??= "Quarkus"; }
      if (content.includes("micronaut")) { techStack.push("Micronaut"); framework ??= "Micronaut"; }
    } catch {
      // Skip.
    }
  }

  // --- build.gradle / build.gradle.kts (Java/Kotlin / Gradle) ---
  const gradlePath = join(projectRoot, "build.gradle");
  const gradleKtsPath = join(projectRoot, "build.gradle.kts");
  if (existsSync(gradlePath) || existsSync(gradleKtsPath)) {
    const usedPath = existsSync(gradleKtsPath) ? gradleKtsPath : gradlePath;
    techStack.push(existsSync(gradleKtsPath) ? "Kotlin" : "Java", "Gradle");
    try {
      const content = readFileSync(usedPath, "utf8").slice(0, 3000);
      if (content.includes("spring-boot")) { techStack.push("Spring Boot"); framework ??= "Spring Boot"; }
    } catch {
      // Skip.
    }
  }

  // --- Cargo.toml (Rust) ---
  if (existsSync(join(projectRoot, "Cargo.toml"))) {
    techStack.push("Rust");
    try {
      const content = readFileSync(join(projectRoot, "Cargo.toml"), "utf8").slice(0, 2000);
      if (content.includes("actix-web")) { techStack.push("Actix Web"); framework ??= "Actix Web"; }
      if (content.includes("axum")) { techStack.push("Axum"); framework ??= "Axum"; }
      if (content.includes("rocket")) { techStack.push("Rocket"); framework ??= "Rocket"; }
    } catch {
      // Skip.
    }
  }

  // --- go.mod (Go) ---
  if (existsSync(join(projectRoot, "go.mod"))) {
    techStack.push("Go");
    try {
      const content = readFileSync(join(projectRoot, "go.mod"), "utf8").slice(0, 2000);
      if (content.includes("gin-gonic")) { techStack.push("Gin"); framework ??= "Gin"; }
      if (content.includes("echo")) { techStack.push("Echo"); framework ??= "Echo"; }
      if (content.includes("fiber")) { techStack.push("Fiber"); framework ??= "Fiber"; }
    } catch {
      // Skip.
    }
  }

  // --- Python ---
  if (existsSync(join(projectRoot, "requirements.txt"))) {
    techStack.push("Python");
    try {
      const content = readFileSync(join(projectRoot, "requirements.txt"), "utf8");
      if (content.includes("fastapi")) { techStack.push("FastAPI"); framework ??= "FastAPI"; }
      if (content.includes("django")) { techStack.push("Django"); framework ??= "Django"; }
      if (content.includes("flask")) { techStack.push("Flask"); framework ??= "Flask"; }
    } catch {
      // Skip.
    }
  }
  if (existsSync(join(projectRoot, "pyproject.toml"))) {
    if (!techStack.includes("Python")) techStack.push("Python");
  }

  // --- Docker ---
  if (existsSync(join(projectRoot, "Dockerfile"))) techStack.push("Docker");
  if (
    existsSync(join(projectRoot, "docker-compose.yml")) ||
    existsSync(join(projectRoot, "docker-compose.yaml"))
  ) {
    techStack.push("Docker Compose");
  }

  // --- tsconfig.json ---
  if (existsSync(join(projectRoot, "tsconfig.json"))) {
    if (!techStack.includes("TypeScript")) techStack.push("TypeScript");
  }

  // Deduplicate while preserving insertion order.
  return {
    techStack: [...new Set(techStack)],
    framework,
    dependencies,
    scripts,
  };
}

// ---------------------------------------------------------------------------
// Convention detection
// ---------------------------------------------------------------------------

/**
 * Infer coding conventions from the project's file names and config files.
 */
function detectConventions(
  projectRoot: string,
  entries: WalkEntry[],
  dependencies: Record<string, string>
): ProjectConventions {
  // Determine primary language.
  let language = "JavaScript";
  if (
    existsSync(join(projectRoot, "tsconfig.json")) ||
    entries.some(e => e.relativePath.endsWith(".ts"))
  ) {
    language = "TypeScript";
  } else if (entries.some(e => e.relativePath.endsWith(".java"))) {
    language = "Java";
  } else if (entries.some(e => e.relativePath.endsWith(".py"))) {
    language = "Python";
  } else if (entries.some(e => e.relativePath.endsWith(".go"))) {
    language = "Go";
  } else if (entries.some(e => e.relativePath.endsWith(".rs"))) {
    language = "Rust";
  } else if (entries.some(e => e.relativePath.endsWith(".kt"))) {
    language = "Kotlin";
  }

  // Module system — check package.json "type" field.
  let moduleSystem: string | undefined;
  const packageJsonPath = join(projectRoot, "package.json");
  if (existsSync(packageJsonPath)) {
    try {
      const pkg = JSON.parse(readFileSync(packageJsonPath, "utf8")) as { type?: string };
      moduleSystem = pkg.type === "module" ? "esm" : "commonjs";
    } catch {
      // Skip.
    }
  }

  // Test framework — check devDependencies first, then file patterns.
  let testFramework: string | undefined;
  if (dependencies["vitest"]) {
    testFramework = "vitest";
  } else if (dependencies["jest"] || dependencies["@jest/core"] || dependencies["ts-jest"]) {
    testFramework = "jest";
  } else if (dependencies["mocha"]) {
    testFramework = "mocha";
  } else if (
    entries.some(e =>
      e.relativePath.includes(".test.") || e.relativePath.includes(".spec.")
    )
  ) {
    // Guess from file patterns if deps didn't tell us.
    testFramework = "jest";
  } else if (
    entries.some(e =>
      e.relativePath.endsWith("Test.java") || e.relativePath.endsWith("Tests.java")
    )
  ) {
    testFramework = "junit";
  }

  // Naming style — sample file names in src/ to guess convention.
  const srcFiles = entries
    .filter(e => !e.isDirectory && e.relativePath.startsWith("src/"))
    .map(e => basename(e.relativePath, extname(e.relativePath)));

  let namingStyle: string | undefined;
  if (srcFiles.some(n => /^[a-z][a-zA-Z0-9]*$/.test(n) && /[A-Z]/.test(n))) {
    namingStyle = "camelCase";
  } else if (srcFiles.some(n => /^[a-z][a-z0-9-]*$/.test(n) && n.includes("-"))) {
    namingStyle = "kebab-case";
  } else if (srcFiles.some(n => /^[A-Z][a-zA-Z0-9]*$/.test(n))) {
    namingStyle = "PascalCase";
  }

  // Indentation — read the first TypeScript/JavaScript file we can find and
  // check how many spaces are used, or whether tabs are present.
  let indentation: string | undefined;
  const sampleFile = entries.find(
    e => !e.isDirectory && (e.relativePath.endsWith(".ts") || e.relativePath.endsWith(".js"))
  );
  if (sampleFile) {
    try {
      const lines = readFileSync(sampleFile.absolutePath, "utf8").split("\n").slice(0, 30);
      for (const line of lines) {
        if (line.startsWith("\t")) { indentation = "tabs"; break; }
        const match = line.match(/^( {2,})\S/);
        if (match) {
          indentation = match[1].length === 2 ? "2-spaces" : "4-spaces";
          break;
        }
      }
    } catch {
      // Skip.
    }
  }

  return { language, moduleSystem, testFramework, namingStyle, indentation };
}

// ---------------------------------------------------------------------------
// Key file selection and reading
// ---------------------------------------------------------------------------

/** Priority roles assigned to files based on their name/path patterns. */
function classifyFileRole(relativePath: string): string {
  const lower = relativePath.toLowerCase();
  const name = basename(lower);

  if (name === "readme.md" || name === "claude.md" || name === "contributing.md") return "docs";
  if (
    name === "index.ts" || name === "index.js" || name === "main.ts" || name === "main.js" ||
    name === "app.ts" || name === "app.js" || name === "server.ts" || name === "server.js" ||
    name === "main.py" || name === "app.py" || name === "main.java" ||
    name === "main.go" || name === "main.rs"
  ) return "entry-point";

  if (
    name === "package.json" || name === "tsconfig.json" || name === "angular.json" ||
    name.startsWith(".env") || name === "docker-compose.yml" || name === "docker-compose.yaml" ||
    name === "dockerfile" || name === "cargo.toml" || name === "go.mod" ||
    name === "pom.xml" || name === "build.gradle" || name === "build.gradle.kts" ||
    name === "requirements.txt" || name === "pyproject.toml" || name === "vite.config.ts" ||
    name === "vite.config.js" || name.startsWith("next.config") ||
    // Spring Boot: application config files
    name === "application.yml" || name === "application.yaml" || name === "application.properties" ||
    /^application-.*\.(yml|yaml|properties)$/.test(name) ||
    name.endsWith("config.java") || name.endsWith("configuration.java") ||
    name.endsWith("config.kt") || name.endsWith("configuration.kt") ||
    name === "securityconfig.java" || name === "securityconfig.kt"
  ) return "config";

  // Spring Boot: Liquibase and Flyway migration files (must come before generic checks)
  if (
    (lower.includes("changelog") || lower.includes("migration") || lower.includes("flyway")) &&
    (name.endsWith(".xml") || name.endsWith(".yaml") || name.endsWith(".yml") || name.endsWith(".sql"))
  ) return "migration";

  // Spring Boot: JPA entities
  if (
    name.endsWith("entity.java") || name.endsWith("entity.kt") ||
    lower.includes("/entity/") || lower.includes("/entities/")
  ) return "entity";

  // Spring Boot: Spring Data repositories
  if (
    name.endsWith("repository.java") || name.endsWith("repository.kt") ||
    lower.includes("/repository/") || lower.includes("/repositories/")
  ) return "repository";

  // Spring Boot: DTOs, requests, responses
  if (
    name.endsWith("dto.java") || name.endsWith("dto.kt") ||
    name.endsWith("request.java") || name.endsWith("request.kt") ||
    name.endsWith("response.java") || name.endsWith("response.kt") ||
    lower.includes("/dto/") || lower.includes("/dtos/")
  ) return "dto";

  // Spring Boot: MapStruct mappers
  if (
    name.endsWith("mapper.java") || name.endsWith("mapper.kt") ||
    lower.includes("/mapper/") || lower.includes("/mappers/")
  ) return "mapper";

  if (
    lower.includes("controller") || lower.includes("route") || lower.includes("router") ||
    lower.includes("handler")
  ) return "controller";

  if (lower.includes("service")) return "service";

  if (
    lower.includes("model") || lower.includes("entity") || lower.includes("schema") ||
    lower.includes("type") || lower.includes("dto") || lower.includes("interface")
  ) return "model";

  if (
    lower.includes(".test.") || lower.includes(".spec.") ||
    lower.endsWith("test.java") || lower.endsWith("tests.java")
  ) return "test";

  return "source";
}

/** Priority score — lower is higher priority.
 *
 * Spring Boot-specific roles (migration, entity, repository, dto, mapper) are
 * slotted between the generic roles so they are loaded before tests but after
 * config and entry-point files.
 */
function filePriority(role: string): number {
  const order: Record<string, number> = {
    "entry-point": 0,
    "docs": 1,
    "config": 2,
    // Spring Boot critical layers — agents MUST know existing schema and entities
    "migration": 3,
    "entity": 4,
    "repository": 5,
    "service": 6,
    "controller": 7,
    "dto": 8,
    "mapper": 9,
    // Generic roles
    "model": 10,
    "source": 11,
    "test": 12,
  };
  return order[role] ?? 13;
}

/**
 * Read a file and return the first `maxLines` lines joined into a single string.
 * Returns null if the file cannot be read or exceeds maxFileSize.
 */
function readFileSafe(
  absolutePath: string,
  maxLines: number,
  maxFileSize: number
): string | null {
  try {
    const stat = statSync(absolutePath);
    if (stat.size > maxFileSize) return null;

    const content = readFileSync(absolutePath, "utf8");
    const lines = content.split("\n");
    if (lines.length > maxLines) {
      return lines.slice(0, maxLines).join("\n") + `\n... (truncated, ${lines.length - maxLines} more lines)`;
    }
    return content;
  } catch {
    return null;
  }
}

/** Roles that get an expanded line budget for richer schema/entity content. */
const EXPANDED_LINE_BUDGET_ROLES = new Set(["migration", "entity", "repository"]);

/**
 * Select the most important files from the walk results and read their contents.
 * Migration and entity files receive an expanded per-file line budget so that
 * agents can see the full schema before generating any code.
 */
function collectKeyFiles(
  entries: WalkEntry[],
  maxFiles: number,
  maxFileSize: number
): KeyFile[] {
  const fileEntries = entries.filter(e => !e.isDirectory);

  // Classify and sort by priority.
  const classified = fileEntries.map(e => ({
    entry: e,
    role: classifyFileRole(e.relativePath),
  }));

  classified.sort((a, b) => filePriority(a.role) - filePriority(b.role));

  // Move test files to the back so they only consume budget when room remains.
  const nonTests = classified.filter(c => c.role !== "test");
  const tests = classified.filter(c => c.role === "test");
  const ordered = [...nonTests, ...tests];

  const keyFiles: KeyFile[] = [];

  for (const { entry, role } of ordered) {
    if (keyFiles.length >= maxFiles) break;

    // Give migration/entity/repository files more lines so agents see full schema.
    const lineLimit = EXPANDED_LINE_BUDGET_ROLES.has(role)
      ? MAX_LINES_MIGRATION_ENTITY
      : MAX_LINES_PER_FILE;

    const content = readFileSafe(entry.absolutePath, lineLimit, maxFileSize);
    if (content === null) continue;

    keyFiles.push({ path: entry.relativePath, content, role });
  }

  return keyFiles;
}

// ---------------------------------------------------------------------------
// Summary generation
// ---------------------------------------------------------------------------

function generateSummary(
  name: string,
  techStack: string[],
  framework: string | undefined,
  conventions: ProjectConventions,
  keyFiles: KeyFile[],
  entries: WalkEntry[]
): string {
  const fileCount = entries.filter(e => !e.isDirectory).length;
  const dirCount = entries.filter(e => e.isDirectory).length;

  const parts: string[] = [];

  parts.push(
    `"${name}" is a ${conventions.language} project` +
    (framework ? ` built with ${framework}` : "") +
    ` (${techStack.join(", ")}).`
  );

  parts.push(
    `The project contains ${fileCount} files across ${dirCount} directories.`
  );

  if (conventions.moduleSystem) {
    parts.push(`It uses ${conventions.moduleSystem === "esm" ? "ES Modules (import/export)" : "CommonJS (require)"}.`);
  }

  if (conventions.testFramework) {
    parts.push(`Tests are written with ${conventions.testFramework}.`);
  }

  const entryPoints = keyFiles.filter(f => f.role === "entry-point");
  if (entryPoints.length > 0) {
    parts.push(`Entry point${entryPoints.length > 1 ? "s" : ""}: ${entryPoints.map(f => f.path).join(", ")}.`);
  }

  return parts.join(" ");
}

// ---------------------------------------------------------------------------
// Spring Boot: multi-module and base-package detection
// ---------------------------------------------------------------------------

/**
 * Detect Gradle/Maven submodules in a multi-module project.
 * A submodule is any direct child directory that contains its own build file.
 * The module type is inferred from the build file content (spring-boot vs library).
 */
function detectModules(
  projectRoot: string,
  entries: WalkEntry[]
): ProjectModule[] {
  const modules: ProjectModule[] = [];

  // Find direct subdirectories that have their own build file.
  const directSubdirs = entries.filter(e => {
    if (!e.isDirectory) return false;
    // Only look one level deep for module directories.
    return e.relativePath.split("/").length === 1;
  });

  for (const dir of directSubdirs) {
    const gradleKts = join(projectRoot, dir.relativePath, "build.gradle.kts");
    const gradle = join(projectRoot, dir.relativePath, "build.gradle");
    const pom = join(projectRoot, dir.relativePath, "pom.xml");

    const buildFile = existsSync(gradleKts) ? gradleKts
      : existsSync(gradle) ? gradle
      : existsSync(pom) ? pom
      : null;

    if (!buildFile) continue;

    let moduleType = "library";
    try {
      const content = readFileSync(buildFile, "utf8").slice(0, 2000);
      if (content.includes("spring-boot") || content.includes("org.springframework.boot")) {
        moduleType = "spring-boot";
      }
    } catch {
      // Skip unreadable build files.
    }

    modules.push({
      name: dir.relativePath,
      path: dir.relativePath,
      type: moduleType,
    });
  }

  return modules;
}

/**
 * Infer the base Java/Kotlin package from the most common package prefix
 * across all .java and .kt source files found in the walk.
 *
 * Algorithm: collect all `package com.example.foo;` declarations, then find
 * the longest common prefix shared by the majority of files.
 */
function detectBasePackage(
  projectRoot: string,
  entries: WalkEntry[]
): string | undefined {
  const javaKtFiles = entries.filter(
    e => !e.isDirectory && (e.relativePath.endsWith(".java") || e.relativePath.endsWith(".kt"))
  );

  // Limit sampling to avoid scanning the entire project.
  const sample = javaKtFiles.slice(0, 60);
  const packages: string[] = [];

  for (const entry of sample) {
    try {
      // Read only the first 5 lines — the package declaration is always at the top.
      const content = readFileSync(entry.absolutePath, "utf8");
      const firstLines = content.split("\n").slice(0, 5).join("\n");
      const match = firstLines.match(/^package\s+([\w.]+)/m);
      if (match) {
        packages.push(match[1]);
      }
    } catch {
      // Skip unreadable files.
    }
  }

  if (packages.length === 0) return undefined;

  // Find the longest common prefix (at package segment boundaries).
  const segments = packages.map(p => p.split("."));
  const minLength = Math.min(...segments.map(s => s.length));

  let commonPrefix: string[] = [];
  for (let i = 0; i < minLength; i++) {
    const seg = segments[0][i];
    if (segments.every(s => s[i] === seg)) {
      commonPrefix.push(seg);
    } else {
      break;
    }
  }

  // Return at least a 2-segment prefix (e.g. "com.example"), or nothing.
  return commonPrefix.length >= 2 ? commonPrefix.join(".") : undefined;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Scan a project directory and return a rich ProjectContext.
 *
 * @param projectRoot  - Absolute or relative path to the project root.
 * @param options      - Optional scan configuration.
 * @returns            A populated ProjectContext ready to inject into agent prompts.
 */
export async function scanProject(
  projectRoot: string,
  options: ScanOptions = {}
): Promise<ProjectContext> {
  const {
    maxFileSize = DEFAULT_MAX_FILE_SIZE,
    excludePatterns = [],
  } = options;

  // Resolve name from the last path segment.
  const name = basename(projectRoot);

  // Read .gitignore for additional exclusions.
  const gitignorePatterns = readGitignorePatterns(projectRoot);

  // Walk the directory tree.
  const allEntries = walkDirectory(
    projectRoot,
    projectRoot,
    0,
    MAX_DEPTH,
    gitignorePatterns,
    excludePatterns
  );

  // Build the file tree string.
  const fileTree = buildFileTree(allEntries, name);

  // Detect tech stack and dependencies.
  const { techStack, framework, dependencies, scripts } = detectTechStack(projectRoot);

  // Use an expanded file budget for Spring Boot projects so that migration,
  // entity, and repository files all fit within the key files list.
  const isSpringBoot = framework === "Spring Boot" || techStack.includes("Spring Boot");
  const maxFiles = options.maxFiles ?? (isSpringBoot ? SPRING_BOOT_MAX_FILES : DEFAULT_MAX_FILES);

  // Detect conventions, enriched with Spring Boot pattern info when relevant.
  const conventions = detectConventions(projectRoot, allEntries, dependencies);
  if (isSpringBoot) {
    conventions.framework = "spring-boot";
    conventions.frameworkPatterns =
      "Layered architecture: migration → entity → repository → dto → service → controller. " +
      "Each layer depends on the one below it. Migrations define the schema, entities map to tables, " +
      "repositories provide data access, services contain business logic, controllers expose REST endpoints.";
  }

  // Collect and read key files.
  const keyFiles = collectKeyFiles(allEntries, maxFiles, maxFileSize);

  // Detect multi-module structure (Gradle/Maven submodules).
  const modules = detectModules(projectRoot, allEntries);

  // Infer the base Java/Kotlin package.
  const basePackage = (isSpringBoot || techStack.includes("Java") || techStack.includes("Kotlin"))
    ? detectBasePackage(projectRoot, allEntries)
    : undefined;

  // Generate the human-readable summary.
  const summary = generateSummary(name, techStack, framework, conventions, keyFiles, allEntries);

  return {
    rootPath: projectRoot,
    name,
    techStack,
    framework,
    fileTree,
    keyFiles,
    conventions,
    dependencies,
    scripts,
    summary,
    modules: modules.length > 0 ? modules : undefined,
    basePackage,
  };
}
