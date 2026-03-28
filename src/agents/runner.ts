/**
 * src/agents/runner.ts
 *
 * Agent runner — executes agents via `claude -p` CLI so they use the
 * user's Claude subscription. No API keys, ever.
 */

import { callClaude } from "../providers/claude-cli.js";
import { SYSTEM_PROMPTS } from "./prompts.js";
import type { AgentRole } from "../types/index.js";

// ---------------------------------------------------------------------------
// runAgent
// ---------------------------------------------------------------------------

/**
 * Executes an agent via `claude -p` (user's subscription).
 */
export async function runAgent(
  role: AgentRole,
  userPrompt: string,
  context?: string,
): Promise<string> {
  const systemPrompt = SYSTEM_PROMPTS[role];

  let fullPrompt = "";
  if (context && context.trim().length > 0) {
    fullPrompt += `## Project Context\n\n${context}\n\n---\n\n`;
  }
  fullPrompt += userPrompt;

  console.error(`[runner] Agent "${role}" using claude CLI (user subscription)`);

  return callClaude({ systemPrompt, userPrompt: fullPrompt });
}

// ---------------------------------------------------------------------------
// stripCodeFences
// ---------------------------------------------------------------------------

function stripCodeFences(raw: string): string {
  const trimmed = raw.trim();

  const fenceRegex = /```(?:json|JSON)?\s*\r?\n([\s\S]*?)\r?\n\s*```/g;
  let lastMatch: RegExpExecArray | null = null;
  let m: RegExpExecArray | null;
  while ((m = fenceRegex.exec(trimmed)) !== null) {
    lastMatch = m;
  }
  if (lastMatch) {
    return lastMatch[1].trim();
  }

  const simpleFence = /```(?:json|JSON)?\s*([\s\S]*?)\s*```/;
  const simpleMatch = trimmed.match(simpleFence);
  if (simpleMatch) {
    return simpleMatch[1].trim();
  }

  const jsonStart = trimmed.search(/[\[{]/);
  if (jsonStart >= 0) {
    const jsonCandidate = trimmed.slice(jsonStart);
    const lastBrace = jsonCandidate.lastIndexOf(jsonCandidate[0] === "[" ? "]" : "}");
    if (lastBrace > 0) {
      return jsonCandidate.slice(0, lastBrace + 1);
    }
  }

  return trimmed;
}

// ---------------------------------------------------------------------------
// runAgentJSON
// ---------------------------------------------------------------------------

/**
 * Executes an agent and parses the response as JSON.
 */
export async function runAgentJSON<T>(
  role: AgentRole,
  userPrompt: string,
  context?: string,
): Promise<T> {
  const raw = await runAgent(role, userPrompt, context);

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
