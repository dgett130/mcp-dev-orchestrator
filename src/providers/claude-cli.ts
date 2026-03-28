/**
 * Claude CLI provider — runs agent prompts through `claude -p` so they
 * use the user's existing Claude subscription. No API keys, ever.
 *
 * Each call spawns `claude -p` with:
 *   --output-format text      → plain text response
 *   --system-prompt            → the agent's system prompt
 *   --strict-mcp-config        → only use MCP from --mcp-config (empty)
 *   --tools ""                 → disable all built-in tools
 *
 * The user prompt is piped via stdin to avoid shell escaping issues.
 * MCP servers are disabled in the subprocess to prevent recursion.
 */

import { spawn } from "node:child_process";

export function callClaude(opts: {
  systemPrompt: string;
  userPrompt: string;
}): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = [
      "-p",
      "--output-format", "text",
      // Prevent recursion: no MCP servers, no tools — but NOT --bare
      // (--bare disables OAuth/subscription and forces API key auth)
      "--mcp-config", JSON.stringify({ mcpServers: {} }),
      "--strict-mcp-config",
      "--tools", "",
    ];

    if (opts.systemPrompt) {
      args.push("--system-prompt", opts.systemPrompt);
    }

    console.error(`[claude-cli] Spawning claude -p`);

    // Strip API key env vars so claude CLI uses OAuth/subscription auth
    // instead of API credits.
    const cleanEnv = { ...process.env };
    delete cleanEnv.ANTHROPIC_API_KEY;
    delete cleanEnv.OPENAI_API_KEY;

    const child = spawn("claude", args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: cleanEnv,
    });

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (data: Buffer) => {
      stdout += data.toString();
    });

    child.stderr.on("data", (data: Buffer) => {
      stderr += data.toString();
    });

    child.on("error", (err) => {
      reject(new Error(`Failed to spawn claude CLI: ${err.message}`));
    });

    child.on("close", (code) => {
      if (code === 0) {
        console.error(`[claude-cli] Response received (${stdout.length} chars)`);
        resolve(stdout);
      } else {
        console.error(`[claude-cli] Exit code ${code}. stderr: ${stderr.slice(0, 500)}`);
        reject(
          new Error(
            `claude CLI exited with code ${code}: ${stderr.slice(0, 500)}`
          )
        );
      }
    });

    child.stdin.write(opts.userPrompt);
    child.stdin.end();
  });
}
