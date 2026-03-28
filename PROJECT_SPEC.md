# MCP Dev Orchestrator — Project Spec

> Questo file è un prompt completo da dare a Claude Code / Claude CLI per generare l'intero progetto.
> Uso: `cat PROJECT_SPEC.md | claude` oppure `claude "Leggi PROJECT_SPEC.md e genera il progetto completo"`

---

## Obiettivo

Crea un **server MCP (Model Context Protocol)** in TypeScript che orchestra più agenti IA per gestire un flusso completo di sviluppo software: dall'analisi dei requisiti al deploy.

Ogni agente ha un ruolo specifico e può usare un provider LLM diverso (Anthropic, OpenAI, Ollama, o qualsiasi endpoint OpenAI-compatible).

---

## Stack tecnologico

- **Runtime**: Node.js (ES2022, ESM modules)
- **Linguaggio**: TypeScript strict
- **MCP SDK**: `@modelcontextprotocol/sdk` (v1.x stabile, import da `@modelcontextprotocol/sdk/server/mcp.js`)
- **Validazione**: `zod`
- **Persistenza**: `better-sqlite3` per salvare contesti, task e artifact
- **Transport**: stdio (per Claude Desktop / Claude Code)
- **No framework aggiuntivi**: niente Express, niente LangChain — tutto nativo

---

## Struttura progetto

Genera esattamente questa struttura:

```
mcp-dev-orchestrator/
├── package.json
├── tsconfig.json
├── .env.example
├── README.md
├── src/
│   ├── index.ts                    # Entry point: crea McpServer, connette StdioServerTransport
│   ├── types/
│   │   └── index.ts                # Tutti i tipi TypeScript
│   ├── core/
│   │   ├── context.ts              # ContextManager — gestione stato condiviso
│   │   └── db.ts                   # Database SQLite — persistenza
│   ├── agents/
│   │   ├── prompts.ts              # System prompt per ogni ruolo agente
│   │   └── runner.ts               # Esecuzione agenti via LLM + parsing JSON
│   ├── providers/
│   │   ├── anthropic.ts            # Provider Anthropic (Claude API)
│   │   ├── openai.ts               # Provider OpenAI-compatible (OpenAI, Ollama, custom)
│   │   └── registry.ts             # Factory/registry dei provider
│   └── tools/
│       └── dev-workflow.ts         # Definizione di tutti i tool MCP
```

---

## Tipi TypeScript (`src/types/index.ts`)

Definisci questi tipi principali:

### Ruoli e provider

- `AgentRole`: union type `"orchestrator" | "architect" | "frontend" | "backend" | "reviewer"`
- `ProviderName`: union type `"anthropic" | "openai" | "ollama" | "custom"`
- `ProviderConfig`: `{ name: ProviderName, model: string, apiKey?: string, baseUrl?: string, temperature?: number, maxTokens?: number }`
- `AgentConfig`: `{ role: AgentRole, provider: ProviderConfig, systemPrompt: string }`

### Task e issue

- `TaskStatus`: `"pending" | "in_progress" | "completed" | "failed" | "review"`
- `TaskType`: `"architecture" | "frontend" | "backend" | "review" | "integration"`
- `Task`: `{ id: string, type: TaskType, title: string, description: string, assignedTo: AgentRole, status: TaskStatus, dependencies: string[], input: Record<string, unknown>, output?: string, createdAt: string, updatedAt: string }`
- `Issue`: `{ id: string, title: string, description: string, requirements?: string[], constraints?: string[], techStack?: string[] }`

### Architettura

- `ArchitectureDesign`: `{ overview: string, components: ComponentSpec[], dataFlow: string, techDecisions: TechDecision[], interfaces: InterfaceSpec[] }`
- `ComponentSpec`: `{ name: string, responsibility: string, type: "frontend" | "backend" | "shared" | "infrastructure", dependencies: string[] }`
- `TechDecision`: `{ area: string, decision: string, rationale: string }`
- `InterfaceSpec`: `{ name: string, type: "api" | "event" | "shared_type", description: string, contract: string }`

### Contesto condiviso

- `SharedContext`: `{ issueId: string, architecture?: ArchitectureDesign, tasks: Task[], artifacts: Artifact[], decisions: string[] }`
- `Artifact`: `{ id: string, taskId: string, type: "code" | "config" | "doc" | "test", path: string, content: string, createdBy: AgentRole, createdAt: string }`

### LLM

- `ChatMessage`: `{ role: "system" | "user" | "assistant", content: string }`
- `LLMProvider` (interface): `{ name: ProviderName, complete(messages: ChatMessage[], config: ProviderConfig): Promise<string> }`

---

## Provider LLM (`src/providers/`)

### `anthropic.ts`
- Implementa `LLMProvider`
- Usa `fetch` nativo verso `https://api.anthropic.com/v1/messages`
- Header: `x-api-key`, `anthropic-version: 2023-06-01`
- Estrai il system message separatamente (campo `system` nel body, non nei `messages`)
- API key da `config.apiKey` o `process.env.ANTHROPIC_API_KEY`
- Model default: `claude-sonnet-4-20250514`

### `openai.ts`
- Implementa `LLMProvider`
- Usa `fetch` nativo verso `${baseUrl}/chat/completions`
- Funziona con OpenAI, Ollama (`http://localhost:11434/v1`), e qualsiasi endpoint OpenAI-compatible
- API key da config o `process.env.OPENAI_API_KEY`, default `"ollama"` per Ollama locale
- Model default: `gpt-4o`

### `registry.ts`
- Factory function `llmComplete(messages, config)` che istanzia il provider giusto basandosi su `config.name`
- Cache dei provider creati per evitare ri-istanziazione
- `"ollama"` e `"custom"` usano entrambi `OpenAIProvider` con `baseUrl` diverso

---

## System Prompts (`src/agents/prompts.ts`)

Crea un oggetto `SYSTEM_PROMPTS: Record<AgentRole, string>` con prompt dettagliati per ogni ruolo:

### Orchestrator
- Analizza issue/requisiti e li scompone in task discreti
- Classifica ogni task per tipo (architecture, frontend, backend, review)
- Identifica dipendenze tra task
- Deve rispondere in **JSON** con: `{ analysis: string, tasks: [{ type, title, description, assignedTo, dependencies, priority }] }`
- Inizia sempre con un task di architettura per feature nuove

### Architect
- Definisce architettura e struttura componenti
- Decisioni tecnologiche con rationale
- Definisce interfacce/contratti tra componenti
- Risponde in **JSON**: `{ overview, components: [{ name, responsibility, type, dependencies }], dataFlow, techDecisions: [{ area, decision, rationale }], interfaces: [{ name, type, description, contract }] }`

### Frontend Developer
- Implementa componenti UI secondo il design dell'Architect
- Segue interfacce e contratti definiti
- Risponde in **JSON**: `{ approach, files: [{ path, content, type }], notes, questionsForArchitect }`

### Backend Developer
- Implementa API, servizi, modelli dati
- Segue interfacce e contratti definiti
- Risponde in **JSON**: `{ approach, files: [{ path, content, type }], notes, questionsForArchitect }`

### Code Reviewer / QA
- Review codice per bug, sicurezza, performance
- Verifica aderenza all'architettura
- Risponde in **JSON**: `{ approved: boolean, summary, issues: [{ severity, file, description, suggestion }], testCoverage, securityNotes }`

---

## Agent Runner (`src/agents/runner.ts`)

### Configurazione default dei provider per agente

```typescript
orchestrator → anthropic, claude-sonnet-4-20250514, temperature: 0.3
architect    → anthropic, claude-sonnet-4-20250514, temperature: 0.5
frontend     → openai, gpt-4o, temperature: 0.4
backend      → openai, gpt-4o, temperature: 0.4
reviewer     → anthropic, claude-sonnet-4-20250514, temperature: 0.2
```

### Funzioni

- `buildAgentConfig(role, providerOverride?)`: costruisce `AgentConfig` con merge delle configurazioni
- `runAgent(role, userPrompt, context?, providerOverride?)`: esegue l'agente, ritorna la risposta raw string. Se c'è contesto, lo inserisce come primo messaggio user + una risposta assistant di acknowledgement
- `runAgentJSON<T>(role, userPrompt, context?, providerOverride?)`: come sopra ma parsa la risposta JSON (gestendo eventuali code fence markdown ```json...```)

---

## Database SQLite (`src/core/db.ts`)

Usa `better-sqlite3` per persistenza. Crea queste tabelle all'init:

```sql
CREATE TABLE IF NOT EXISTS contexts (
  issue_id TEXT PRIMARY KEY,
  architecture TEXT,  -- JSON serializzato
  decisions TEXT,     -- JSON array
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  issue_id TEXT NOT NULL,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  assigned_to TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  dependencies TEXT, -- JSON array
  input TEXT,        -- JSON
  output TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (issue_id) REFERENCES contexts(issue_id)
);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  issue_id TEXT NOT NULL,
  type TEXT NOT NULL,
  path TEXT NOT NULL,
  content TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now'))
);
```

Esponi metodi: `initDb()`, `saveContext()`, `loadContext()`, `saveTasks()`, `loadTasks()`, `saveArtifact()`, `loadArtifacts()`.

Il path del database è configurabile via env `MCP_DB_PATH`, default `./data/orchestrator.db`.

---

## Context Manager (`src/core/context.ts`)

Gestisce lo stato condiviso tra gli agenti. Usa il DB per persistenza e mantiene una cache in-memory.

Metodi:
- `create(issueId)` → crea un nuovo contesto (in memory + DB)
- `get(issueId)` → carica da cache o DB
- `getOrCreate(issueId)` → get con fallback a create
- `setArchitecture(issueId, design)` → salva il design architetturale
- `addTask(issueId, task)` → aggiunge un task (genera ID con `randomUUID().slice(0, 8)`)
- `updateTask(issueId, taskId, update)` → aggiorna stato/output di un task
- `addArtifact(issueId, artifact)` → salva un artifact prodotto da un agente
- `getSummary(issueId)` → genera un riassunto markdown dello stato corrente

---

## MCP Tools (`src/tools/dev-workflow.ts`)

Funzione `registerTools(server: McpServer, ctx: ContextManager)` che registra tutti i tool.

### Tool 1: `analyze_issue`
- **Descrizione**: "Analyze a software requirement and decompose it into development tasks"
- **Input** (zod): `issueId: string, title: string, description: string, requirements?: string[], constraints?: string[], techStack?: string[]`
- **Logica**: Passa tutto all'Orchestrator Agent, parsa la risposta JSON, salva i task nel contesto
- **Output**: JSON con analysis + lista task creati

### Tool 2: `design_architecture`
- **Descrizione**: "Generate architecture design for a decomposed issue"
- **Input**: `issueId: string, additionalGuidance?: string`
- **Logica**: Carica il contesto, passa i task all'Architect Agent, salva il design. Marca i task di tipo "architecture" come completati
- **Output**: JSON del design architetturale

### Tool 3: `execute_task`
- **Descrizione**: "Execute a specific development task using the assigned agent"
- **Input**: `issueId: string, taskId: string`
- **Logica**: Verifica dipendenze (blocca se non soddisfatte), esegue il task tramite l'agente assegnato (frontend/backend), salva l'output
- **Output**: Risposta dell'agente

### Tool 4: `execute_parallel`
- **Descrizione**: "Execute multiple independent tasks in parallel"
- **Input**: `issueId: string, taskIds?: string[]` (se vuoto, esegue tutti i pending senza dipendenze non soddisfatte)
- **Logica**: Filtra i task eseguibili (dipendenze soddisfatte), li esegue in parallelo con `Promise.allSettled`, aggiorna gli stati. Logga risultati e fallimenti separatamente.
- **Output**: Riepilogo con task completati e falliti

### Tool 5: `review_code`
- **Descrizione**: "Review completed tasks and artifacts for quality and correctness"
- **Input**: `issueId: string, taskIds?: string[]`
- **Logica**: Raccoglie i task completati, li passa al Reviewer Agent, salva la review come artifact
- **Output**: Review del codice

### Tool 6: `get_context`
- **Descrizione**: "Get the current shared context and status for an issue"
- **Input**: `issueId: string`
- **Output**: Summary markdown del contesto

### Tool 7: `run_pipeline`
- **Descrizione**: "Run the full development pipeline: analyze → design → execute all → review"
- **Input**: `issueId: string, title: string, description: string, techStack?: string[]`
- **Logica**: Esegue in sequenza:
  1. Analisi (orchestrator)
  2. Design architettura (architect)
  3. Esecuzione parallela di tutti i dev task (frontend + backend in parallelo)
  4. Review (reviewer)
- **Output**: Report completo del pipeline con tutti gli step

### Tool 8: `list_issues`
- **Descrizione**: "List all tracked issues and their status"
- **Input**: nessuno (o `status?: string` opzionale per filtrare)
- **Logica**: Query dal DB tutti i contesti
- **Output**: Lista issue con conteggio task per stato

---

## Entry Point (`src/index.ts`)

```typescript
#!/usr/bin/env node
// 1. Importa McpServer, StdioServerTransport
// 2. Importa e inizializza il database (initDb)
// 3. Crea ContextManager con riferimento al DB
// 4. Crea McpServer({ name: "mcp-dev-orchestrator", version: "0.1.0" })
// 5. Registra i tool via registerTools(server, contextManager)
// 6. Connetti con StdioServerTransport
// 7. Log su stderr (mai stdout con stdio transport!)
```

---

## Configurazione

### `package.json`
```json
{
  "name": "mcp-dev-orchestrator",
  "version": "0.1.0",
  "type": "module",
  "bin": { "mcp-dev-orchestrator": "./build/index.js" },
  "scripts": {
    "build": "tsc",
    "dev": "tsc --watch",
    "start": "node build/index.js",
    "inspector": "npx @modelcontextprotocol/inspector build/index.js"
  }
}
```

Dipendenze: `@modelcontextprotocol/sdk`, `zod`, `better-sqlite3`
DevDeps: `@types/node`, `@types/better-sqlite3`, `typescript`

### `tsconfig.json`
- target: ES2022, module: Node16, moduleResolution: Node16
- strict: true, outDir: ./build, rootDir: ./src
- declaration: true, sourceMap: true

### `.env.example`
```
ANTHROPIC_API_KEY=sk-ant-...
OPENAI_API_KEY=sk-...
MCP_DB_PATH=./data/orchestrator.db
# OLLAMA_BASE_URL=http://localhost:11434/v1
```

---

## README.md

Genera un README completo con:
- Diagramma ASCII dell'architettura
- Quick start (install, config, build, connect a Claude Desktop)
- Tabella dei tool MCP con descrizione
- Tabella agent ↔ provider mapping
- Struttura progetto
- Esempio di configurazione Claude Desktop (`claude_desktop_config.json`)
- Esempio di configurazione Claude Code (`.claude/settings.json` con `mcpServers`)
- Sezione "Next steps" con TODO futuri

---

## Regole di implementazione

1. **Usa SOLO `fetch` nativo** per le chiamate API — niente axios, niente SDK wrapper
2. **Niente `console.log`** — il server usa stdio, quindi logga solo su `console.error`
3. **Tutti gli import con estensione `.js`** — obbligatorio per ESM con Node16 moduleResolution
4. **Gestione errori**: ogni tool deve fare try/catch e ritornare errori leggibili, mai crash
5. **ID generati con `randomUUID().slice(0, 8)`** — corti e leggibili
6. **JSON parsing robusto**: gestisci risposte LLM wrappate in code fence markdown
7. **Commenti in inglese**, nomi variabili in inglese, ma i prompt degli agenti possono menzionare contesti italiani se l'issue lo richiede
8. **Il database deve creare la directory `data/` automaticamente** se non esiste
9. **Ogni file deve avere un commento header** che spiega il suo scopo

---

## Dopo la generazione

Una volta generato il progetto:
1. `npm install`
2. `cp .env.example .env` e inserisci le API key
3. `npm run build`
4. Testa con `npm run inspector`
5. Connetti a Claude Desktop o Claude Code
