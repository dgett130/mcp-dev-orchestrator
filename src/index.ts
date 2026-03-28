#!/usr/bin/env node
/**
 * src/index.ts
 *
 * Entry point for the MCP Dev Orchestrator server.
 *
 * Startup sequence:
 *   1. Initialize the SQLite database (creates tables if needed)
 *   2. Create the shared ContextManager
 *   3. Instantiate the McpServer
 *   4. Register all development-workflow tools
 *   5. Connect a StdioServerTransport so Claude Desktop / Claude Code can talk to us
 *
 * IMPORTANT: This process communicates with MCP clients over stdio.
 * Never write to stdout except via the MCP SDK — any stray output will corrupt
 * the protocol framing. All diagnostic logging goes to stderr only.
 */

import { config } from "dotenv";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// Load .env from the server's own directory, not the caller's cwd
const __dirname = dirname(fileURLToPath(import.meta.url));
config({ path: join(__dirname, "..", ".env") });

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { initDb } from "./core/db.js";
import { ContextManager } from "./core/context.js";
import { registerTools } from "./tools/dev-workflow.js";

// Initialize the SQLite database. Creates the data/ directory and all tables
// if they do not already exist. Must be called before ContextManager is used.
initDb();

// Shared state manager — owns the in-memory cache and writes through to SQLite.
const contextManager = new ContextManager();

// MCP server instance. The name and version appear in client tool listings.
const server = new McpServer({
  name: "mcp-dev-orchestrator",
  version: "0.1.0",
});

// Register all 12 development-workflow tools.
registerTools(server, contextManager);

// Connect the server to the stdio transport and start the event loop.
async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("MCP Dev Orchestrator server running on stdio");
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error("Fatal error starting MCP Dev Orchestrator:", message);
  process.exit(1);
});
