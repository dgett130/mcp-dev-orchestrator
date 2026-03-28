# MCP Dev Orchestrator

Server MCP (Model Context Protocol) in TypeScript che orchestra 5 agenti IA per gestire un flusso completo di sviluppo software: dall'analisi dei requisiti al code review. Ogni agente usa un provider LLM indipendente (Anthropic, OpenAI, Ollama, o qualsiasi endpoint OpenAI-compatible).

## Architettura

```
┌─────────────────────────────────┐
│   Claude Desktop / Claude Code  │
└───────────────┬─────────────────┘
                │ MCP (stdio)
                v
┌─────────────────────────────────┐
│      MCP Dev Orchestrator       │
│                                 │
│  ┌───────────┐  ┌────────────┐  │
│  │  8 Tools  │  │  SQLite DB │  │
│  └─────┬─────┘  └──────┬─────┘  │
│        │    Context     │        │
│        │    Manager     │        │
│        └───────┬────────┘        │
└────────────────┼─────────────────┘
                 │
    ┌────────────┼────────────┐
    v            v            v
┌────────┐ ┌──────────┐ ┌─────────┐
│Orchestr│ │ Architect│ │Reviewer │  ← Anthropic (Claude)
└───┬────┘ └────┬─────┘ └─────────┘
    │            │
    │     ┌──────┴──────┐
    v     v             v
  ┌──────────┐   ┌──────────┐
  │ Frontend │   │ Backend  │        ← OpenAI (GPT-4o)
  │   Dev    │   │   Dev    │
  └──────────┘   └──────────┘
```

**Flusso**: Requisito → Orchestrator scompone in task → Architect progetta → Frontend/Backend implementano in parallelo → Reviewer verifica qualita e sicurezza.

## Stack

| Componente | Tecnologia |
|------------|------------|
| Runtime | Node.js (ES2022, ESM) |
| Linguaggio | TypeScript strict |
| MCP SDK | `@modelcontextprotocol/sdk` v1.x |
| Validazione | `zod` |
| Persistenza | `better-sqlite3` |
| Transport | stdio |
| HTTP | `fetch` nativo (zero dipendenze extra) |

## Struttura Progetto

```
mcp-dev-orchestrator/
├── package.json
├── tsconfig.json
├── .env.example
├── README.md
├── data/                        # SQLite DB (auto-creata a runtime)
│   └── orchestrator.db
├── build/                       # Output compilato
└── src/
    ├── index.ts                 # Entry point: McpServer + StdioServerTransport
    ├── types/
    │   └── index.ts             # Tutti i tipi TypeScript
    ├── core/
    │   ├── db.ts                # Schema SQLite + CRUD helpers
    │   └── context.ts           # ContextManager: stato condiviso in-memory + DB
    ├── agents/
    │   ├── prompts.ts           # System prompt per ogni ruolo agente
    │   └── runner.ts            # Esecuzione agenti + parsing JSON
    ├── providers/
    │   ├── anthropic.ts         # Provider Anthropic (fetch nativo)
    │   ├── openai.ts            # Provider OpenAI-compatible
    │   └── registry.ts          # Factory e cache dei provider
    └── tools/
        └── dev-workflow.ts      # Registrazione 8 tool MCP
```

**10 file sorgente**, compilazione pulita, zero errori.

## Quick Start

```bash
# 1. Installa dipendenze
npm install

# 2. Configura environment
cp .env.example .env
# Inserisci le API key nel file .env

# 3. Compila
npm run build

# 4. Testa con MCP Inspector
npm run inspector

# 5. Connetti a Claude Desktop o Claude Code (vedi sotto)
```

## MCP Tools

| Tool | Descrizione | Agente |
|------|-------------|--------|
| `analyze_issue` | Analizza un requisito software e lo scompone in task di sviluppo | Orchestrator |
| `design_architecture` | Genera il design architetturale per un issue scomposto | Architect |
| `execute_task` | Esegue un singolo task usando l'agente assegnato | Frontend/Backend |
| `execute_parallel` | Esegue piu task indipendenti in parallelo | Frontend/Backend |
| `review_code` | Review dei task completati per qualita, sicurezza e correttezza | Reviewer |
| `get_context` | Stato corrente e summary di un issue | - |
| `run_pipeline` | Pipeline completa: analyze → design → execute → review | Tutti |
| `list_issues` | Lista tutti gli issue tracciati con conteggio task per stato | - |

### Dettaglio Tool

**`analyze_issue`** — Input: `issueId`, `title`, `description`, `requirements?`, `constraints?`, `techStack?`. L'Orchestrator scompone il requisito in task tipizzati (architecture, frontend, backend, review) con dipendenze.

**`design_architecture`** — Input: `issueId`, `additionalGuidance?`. L'Architect produce: componenti, data flow, decisioni tecnologiche con rationale, interfacce/contratti.

**`execute_task`** — Input: `issueId`, `taskId`. Verifica che le dipendenze siano soddisfatte, poi esegue il task con l'agente assegnato. Salva output e artifact.

**`execute_parallel`** — Input: `issueId`, `taskIds?`. Se `taskIds` omesso, seleziona automaticamente tutti i task pending con dipendenze soddisfatte. Usa `Promise.allSettled`.

**`review_code`** — Input: `issueId`, `taskIds?`. Il Reviewer analizza codice per bug, sicurezza, performance, aderenza all'architettura. Salva la review come artifact.

**`run_pipeline`** — Input: `issueId`, `title`, `description`, `techStack?`. Esegue tutto in sequenza automatica con report consolidato.

## Agent ↔ Provider

| Agente | Provider | Modello | Temperature | Ruolo |
|--------|----------|---------|-------------|-------|
| Orchestrator | Anthropic | claude-sonnet-4-20250514 | 0.3 | Analisi requisiti, scomposizione task |
| Architect | Anthropic | claude-sonnet-4-20250514 | 0.5 | Design sistema, interfacce, decisioni tech |
| Frontend Dev | OpenAI | gpt-4o | 0.4 | Componenti UI, logica client |
| Backend Dev | OpenAI | gpt-4o | 0.4 | API, servizi, modelli dati |
| Reviewer | Anthropic | claude-sonnet-4-20250514 | 0.2 | Code review, sicurezza, QA |

Tutti i provider sono sovrascrivibili per-call tramite `providerOverride`.

## Database

SQLite con 3 tabelle:

| Tabella | Contenuto |
|---------|-----------|
| `contexts` | Un record per issue: architettura (JSON), decisioni |
| `tasks` | Tutti i task: tipo, stato, dipendenze, output agente |
| `artifacts` | File prodotti dagli agenti: codice, config, doc, test |

La directory `data/` viene creata automaticamente al primo avvio.

## Configurazione Claude Desktop

Modifica `claude_desktop_config.json`:

- **macOS**: `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows**: `%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "dev-orchestrator": {
      "command": "node",
      "args": ["C:/path/to/mcp-dev-orchestrator/build/index.js"],
      "env": {
        "ANTHROPIC_API_KEY": "sk-ant-...",
        "OPENAI_API_KEY": "sk-..."
      }
    }
  }
}
```

## Configurazione Claude Code

In `.claude/settings.json` (progetto o globale `~/.claude/settings.json`):

```json
{
  "mcpServers": {
    "dev-orchestrator": {
      "command": "node",
      "args": ["C:/path/to/mcp-dev-orchestrator/build/index.js"],
      "env": {
        "ANTHROPIC_API_KEY": "sk-ant-...",
        "OPENAI_API_KEY": "sk-..."
      }
    }
  }
}
```

Verifica:
```bash
claude mcp list
claude mcp call dev-orchestrator list_issues '{}'
```

## Ollama (locale)

Per usare modelli locali, configura in `.env`:

```env
OLLAMA_BASE_URL=http://localhost:11434/v1
```

Override per-call:
```json
{
  "name": "ollama",
  "model": "llama3.2",
  "baseUrl": "http://localhost:11434/v1"
}
```

## Script

| Script | Comando | Descrizione |
|--------|---------|-------------|
| Build | `npm run build` | Compila TypeScript in `build/` |
| Watch | `npm run dev` | Rebuild incrementale |
| Start | `npm run start` | Avvia il server |
| Inspector | `npm run inspector` | Testing interattivo MCP |

## Next Steps

- **Streaming**: risposte progressive per pipeline lunghe
- **Nuovi agenti**: DevOps (Docker, K8s, CI/CD), Test, Documentation, Security
- **Web UI**: dashboard locale con grafo dipendenze e stato pipeline
- **Multi-model eval**: stesso task su 2 provider, Reviewer sceglie il migliore
- **Human-in-the-loop**: checkpoint opzionali tra le fasi del pipeline
- **Export artifact**: scrittura automatica dei file generati su disco
- **Token tracking**: monitoraggio costi per agente/chiamata
- **MCP Resources/Prompts**: template pre-costruiti per workflow comuni

## License

MIT
