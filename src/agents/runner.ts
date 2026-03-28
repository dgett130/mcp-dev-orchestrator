/**
 * src/agents/runner.ts
 *
 * Agent runner — builds per-role LLM configurations and executes agents
 * against the appropriate provider. Supports raw-string and JSON-parsed
 * response modes.
 *
 * Default provider assignments:
 *   orchestrator → Anthropic / claude-sonnet-4-20250514  (temp 0.3)
 *   architect    → Anthropic / claude-sonnet-4-20250514  (temp 0.5)
 *   frontend     → Anthropic / claude-sonnet-4-20250514  (temp 0.4)
 *   backend      → Anthropic / claude-sonnet-4-20250514  (temp 0.4)
 *   reviewer     → Anthropic / claude-sonnet-4-20250514  (temp 0.2)
 */

import { llmComplete } from "../providers/registry.js";
import { SYSTEM_PROMPTS } from "./prompts.js";
import type {
  AgentRole,
  AgentConfig,
  ProviderConfig,
  ChatMessage,
} from "../types/index.js";

// ---------------------------------------------------------------------------
// Default provider configs per agent role
// ---------------------------------------------------------------------------

const DEFAULT_PROVIDER_CONFIGS: Record<AgentRole, ProviderConfig> = {
  orchestrator: {
    name: "anthropic",
    model: "claude-sonnet-4-20250514",
    temperature: 0.3,
  },
  architect: {
    name: "anthropic",
    model: "claude-sonnet-4-20250514",
    temperature: 0.5,
  },
  frontend: {
    name: "anthropic",
    model: "claude-sonnet-4-20250514",
    temperature: 0.4,
  },
  backend: {
    name: "anthropic",
    model: "claude-sonnet-4-20250514",
    temperature: 0.4,
  },
  reviewer: {
    name: "anthropic",
    model: "claude-sonnet-4-20250514",
    temperature: 0.2,
  },
};

// ---------------------------------------------------------------------------
// buildAgentConfig
// ---------------------------------------------------------------------------

/**
 * Constructs an AgentConfig for the given role by merging the default
 * provider configuration with any caller-supplied overrides.
 *
 * The override is a shallow merge: individual fields (model, temperature,
 * apiKey, etc.) replace their defaults, but omitted fields keep the default.
 */
export function buildAgentConfig(
  role: AgentRole,
  providerOverride?: Partial<ProviderConfig>
): AgentConfig {
  const defaultConfig = DEFAULT_PROVIDER_CONFIGS[role];

  const provider: ProviderConfig = providerOverride
    ? { ...defaultConfig, ...providerOverride }
    : { ...defaultConfig };

  return {
    role,
    provider,
    systemPrompt: SYSTEM_PROMPTS[role],
  };
}

// ---------------------------------------------------------------------------
// runAgent
// ---------------------------------------------------------------------------

/**
 * Executes an agent by sending the system prompt + optional context + user
 * prompt to the configured LLM provider.
 *
 * If `context` is provided it is inserted as the first user message followed
 * by a short assistant acknowledgement, giving the model grounding before the
 * actual task prompt arrives.
 *
 * @param role            - Which agent role to run.
 * @param userPrompt      - The task/instruction for this invocation.
 * @param context         - Optional shared context (architecture design, prior
 *                          tasks, etc.) serialized as a string.
 * @param providerOverride - Optional partial ProviderConfig to override defaults.
 * @returns               Raw LLM response string.
 */
export async function runAgent(
  role: AgentRole,
  userPrompt: string,
  context?: string,
  providerOverride?: Partial<ProviderConfig>
): Promise<string> {
  const config = buildAgentConfig(role, providerOverride);

  const messages: ChatMessage[] = [];

  // If context is provided, prepend it with an acknowledgement turn so the
  // model treats it as established background before the real task arrives.
  if (context && context.trim().length > 0) {
    messages.push({
      role: "user",
      content: `Here is the current project context that you must use as background for your work:\n\n${context}`,
    });
    messages.push({
      role: "assistant",
      content:
        "I have read and understood the project context. I am ready to proceed with the task.",
    });
  }

  // The actual task prompt.
  messages.push({
    role: "user",
    content: userPrompt,
  });

  // Prepend the system prompt as the first message; providers extract it
  // as needed (Anthropic moves it to the top-level `system` field).
  const fullMessages: ChatMessage[] = [
    { role: "system", content: config.systemPrompt },
    ...messages,
  ];

  return llmComplete(fullMessages, config.provider);
}

// ---------------------------------------------------------------------------
// runAgentJSON
// ---------------------------------------------------------------------------

/**
 * Strips markdown code fences from a string if present.
 *
 * LLMs frequently wrap JSON output in ```json ... ``` or ``` ... ``` blocks.
 * This function handles both variants and returns the raw JSON content.
 */
function stripCodeFences(raw: string): string {
  // Match ```json ... ``` or ``` ... ``` anywhere in the string.
  // Handles \r\n, optional whitespace, and text before/after the fence block.
  const fenceRegex = /```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?\s*```/;
  const match = raw.trim().match(fenceRegex);
  if (match) {
    return match[1].trim();
  }
  return raw.trim();
}

/**
 * Executes an agent and parses the response as JSON.
 *
 * Handles LLM responses that wrap valid JSON in markdown code fences
 * (` ```json ... ``` ` or ` ``` ... ``` `). Throws a descriptive error if
 * JSON parsing fails, including the raw response for debugging.
 *
 * @param role            - Which agent role to run.
 * @param userPrompt      - The task/instruction for this invocation.
 * @param context         - Optional shared context string.
 * @param providerOverride - Optional partial ProviderConfig to override defaults.
 * @returns               Parsed JSON object of type T.
 */
export async function runAgentJSON<T>(
  role: AgentRole,
  userPrompt: string,
  context?: string,
  providerOverride?: Partial<ProviderConfig>
): Promise<T> {
  const raw = await runAgent(role, userPrompt, context, providerOverride);

  const cleaned = stripCodeFences(raw);

  try {
    return JSON.parse(cleaned) as T;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Agent "${role}" returned non-JSON output.\n` +
        `Parse error: ${message}\n` +
        `Raw response (first 500 chars): ${raw.slice(0, 500)}`
    );
  }
}
