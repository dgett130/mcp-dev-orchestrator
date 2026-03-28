// Type definitions for MCP Dev Orchestrator

export type AgentRole = "orchestrator" | "architect" | "frontend" | "backend" | "reviewer";
export type ProviderName = "anthropic" | "openai" | "ollama" | "custom";

export interface ProviderConfig {
  name: ProviderName;
  model: string;
  apiKey?: string;
  baseUrl?: string;
  temperature?: number;
  maxTokens?: number;
}

export interface AgentConfig {
  role: AgentRole;
  provider: ProviderConfig;
  systemPrompt: string;
}

export type TaskStatus = "pending" | "in_progress" | "completed" | "failed" | "review";
export type TaskType = "architecture" | "frontend" | "backend" | "review" | "integration";

export interface Task {
  id: string;
  type: TaskType;
  title: string;
  description: string;
  assignedTo: AgentRole;
  status: TaskStatus;
  dependencies: string[];
  input: Record<string, unknown>;
  output?: string;
  createdAt: string;
  updatedAt: string;
}

export interface Issue {
  id: string;
  title: string;
  description: string;
  requirements?: string[];
  constraints?: string[];
  techStack?: string[];
}

export interface ArchitectureDesign {
  overview: string;
  components: ComponentSpec[];
  dataFlow: string;
  techDecisions: TechDecision[];
  interfaces: InterfaceSpec[];
}

export interface ComponentSpec {
  name: string;
  responsibility: string;
  type: "frontend" | "backend" | "shared" | "infrastructure";
  dependencies: string[];
}

export interface TechDecision {
  area: string;
  decision: string;
  rationale: string;
}

export interface InterfaceSpec {
  name: string;
  type: "api" | "event" | "shared_type";
  description: string;
  contract: string;
}

// ---------------------------------------------------------------------------
// Project scanner types
// ---------------------------------------------------------------------------

export interface ScanOptions {
  maxFileSize?: number;      // bytes, default 100 KB
  maxFiles?: number;         // max key files to read, default 50
  includePatterns?: string[];
  excludePatterns?: string[];
}

export interface KeyFile {
  path: string;     // relative to project root
  content: string;  // file content, possibly truncated
  role: string;     // "entry-point" | "config" | "model" | "controller" | "service" | "test" | "docs"
}

export interface ProjectConventions {
  language: string;
  moduleSystem?: string;   // "esm" | "commonjs"
  testFramework?: string;
  namingStyle?: string;    // "camelCase" | "kebab-case" | "PascalCase"
  indentation?: string;    // "2-spaces" | "4-spaces" | "tabs"
  framework?: string;      // "spring-boot" | "angular" | "next.js" etc.
  frameworkPatterns?: string;  // description of the framework's layer pattern
}

/** A Gradle/Maven submodule detected in a multi-module project. */
export interface ProjectModule {
  name: string;   // e.g. "scoring-service"
  path: string;   // relative path from project root, e.g. "services/scoring-service"
  type: string;   // e.g. "spring-boot", "library"
}

export interface ProjectContext {
  rootPath: string;
  name: string;
  techStack: string[];
  framework?: string;
  fileTree: string;
  keyFiles: KeyFile[];
  conventions: ProjectConventions;
  dependencies: Record<string, string>;
  scripts?: Record<string, string>;
  summary: string;
  modules?: ProjectModule[];   // submodules in a multi-module Gradle/Maven project
  basePackage?: string;        // most common Java/Kotlin package prefix, e.g. "com.kartbook"
}

// ---------------------------------------------------------------------------
// Shared context
// ---------------------------------------------------------------------------

export interface SharedContext {
  issueId: string;
  architecture?: ArchitectureDesign;
  tasks: Task[];
  artifacts: Artifact[];
  decisions: string[];
  projectContext?: ProjectContext;
}

export interface Artifact {
  id: string;
  taskId: string;
  type: "code" | "config" | "doc" | "test";
  path: string;
  content: string;
  createdBy: AgentRole;
  createdAt: string;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

// ---------------------------------------------------------------------------
// Digest update
// ---------------------------------------------------------------------------

export interface DigestUpdate {
  newFiles: { path: string; description: string }[];
  modifiedFiles: { path: string; description: string }[];
  newDependencies?: string[];
  architectureNotes?: string;
}

export interface LLMProvider {
  name: ProviderName;
  complete(messages: ChatMessage[], config: ProviderConfig): Promise<string>;
}
