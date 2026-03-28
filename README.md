# MCP Dev Orchestrator

Server MCP (Model Context Protocol) in TypeScript che orchestra 5 agenti IA per gestire un flusso completo di sviluppo software: dall'analisi dei requisiti al code review. Usa il tuo abbonamento Claude — nessuna API key necessaria.

## Come funziona

```
┌─────────────────────────────────┐
│         Claude Code CLI         │
└───────────────┬─────────────────┘
                │ MCP (stdio)
                v
┌─────────────────────────────────┐
│      MCP Dev Orchestrator       │
│                                 │
│  ┌──────────┐  ┌─────────────┐  │
│  │ 12 Tools │  │  SQLite DB  │  │
│  └────┬─────┘  └──────┬──────┘  │
│       │   Context      │        │
│       │   Manager      │        │
│       └───────┬────────┘        │
└───────────────┼─────────────────┘
                │  claude -p (subscription)
    ┌───────────┼───────────┐
    v           v           v
┌────────┐ ┌──────────┐ ┌─────────┐
│Orchestr│ │ Architect│ │Reviewer │
└───┬────┘ └────┬─────┘ └─────────┘
    │           │
    │    ┌──────┴──────┐
    v    v             v
  ┌──────────┐  ┌──────────┐
  │ Frontend │  │ Backend  │
  │   Dev    │  │   Dev    │
  └──────────┘  └──────────┘
```

**Flusso**: Requisiti (da cartella) → Orchestrator scompone in task → Architect progetta → Frontend/Backend implementano in parallelo → Reviewer verifica qualita e sicurezza → Codice scritto nel progetto.

Tutti gli agenti usano `claude -p` internamente, quindi funzionano con il tuo abbonamento Claude (Pro/Max). Nessuna API key, nessun costo extra.

## Quick Start

```bash
# 1. Clona e installa
git clone https://github.com/dgett130/mcp-dev-orchestrator.git
cd mcp-dev-orchestrator
npm install

# 2. Compila
npm run build

# 3. Registra in Claude Code (una volta sola)
claude mcp add dev-orchestrator -s user -- node /percorso/mcp-dev-orchestrator/build/index.js

# 4. Verifica
claude mcp list
```

Nessun file `.env` da configurare. Nessuna API key.

## Utilizzo

### 1. Prepara i requisiti

Crea una cartella `requirements/` nella root del tuo progetto con file `.md`, `.txt` o `.rst`:

```
mio-progetto/
├── requirements/
│   ├── overview.md
│   ├── features.md
│   └── constraints.txt
├── src/
└── ...
```

### 2. Lancia la pipeline

```bash
cd mio-progetto
claude
> lancia la pipeline
```

`run_pipeline` legge automaticamente tutti i file da `requirements/`, scansiona il progetto, e orchestra tutti gli agenti. Zero parametri.

## MCP Tools

| Tool | Descrizione | Agente |
|------|-------------|--------|
| `run_pipeline` | Pipeline completa zero-config: scan → analyze → design → execute → review → export | Tutti |
| `scan_project` | Scansiona un progetto per capire struttura, tech stack e convenzioni | - |
| `analyze_issue` | Analizza un requisito e lo scompone in task di sviluppo | Orchestrator |
| `design_architecture` | Genera il design architetturale per un issue scomposto | Architect |
| `execute_task` | Esegue un singolo task usando l'agente assegnato | Frontend/Backend |
| `execute_parallel` | Esegue piu task indipendenti in parallelo | Frontend/Backend |
| `review_code` | Review dei task completati per qualita, sicurezza e correttezza | Reviewer |
| `auto_fix` | Ri-esegue task falliti o respinti con il feedback del reviewer | Frontend/Backend |
| `get_context` | Stato corrente e summary di un issue | - |
| `list_issues` | Lista tutti gli issue tracciati con conteggio task per stato | - |
| `apply_artifacts` | Scrive gli artifact generati su disco | - |
| `export_project` | Esporta tutti gli artifact come struttura progetto su disco | - |

### run_pipeline (il tool principale)

Zero parametri. Quando lo chiami:

1. **Scan** — rileva tech stack e struttura del progetto corrente
2. **Analyze** — l'Orchestrator legge `requirements/` e scompone in task
3. **Design** — l'Architect progetta l'architettura
4. **Execute** — Frontend Dev e Backend Dev implementano in parallelo
5. **Review** — il Reviewer verifica qualita e sicurezza
6. **Export** — i file generati vengono scritti nel progetto

Il titolo viene estratto dal primo heading `#` nei requisiti. L'issue ID e il tech stack sono auto-generati.

## Agenti

| Agente | Ruolo |
|--------|-------|
| Orchestrator | Analisi requisiti, scomposizione in task |
| Architect | Design sistema, componenti, interfacce, decisioni tecniche |
| Frontend Dev | Componenti UI, logica client, styling |
| Backend Dev | API, servizi, modelli dati, database |
| Reviewer | Code review, sicurezza, performance, aderenza architettura |

Tutti gli agenti usano il tuo abbonamento Claude tramite `claude -p`. Il server MCP rimuove automaticamente eventuali API key dall'ambiente del subprocess per garantire l'uso dell'autenticazione OAuth.

## Stack

| Componente | Tecnologia |
|------------|------------|
| Runtime | Node.js (ES2022, ESM) |
| Linguaggio | TypeScript strict |
| MCP SDK | `@modelcontextprotocol/sdk` v1.x |
| Validazione | `zod` |
| Persistenza | `better-sqlite3` |
| Transport | stdio |
| LLM | `claude -p` (abbonamento utente) |

## Struttura Progetto

```
mcp-dev-orchestrator/
├── package.json
├── tsconfig.json
├── .env.example
├── README.md
├── SETUP-GUIDE.md
├── data/                        # SQLite DB (auto-creata a runtime)
│   └── orchestrator.db
├── build/                       # Output compilato
└── src/
    ├── index.ts                 # Entry point: McpServer + StdioServerTransport
    ├── types/
    │   └── index.ts             # Tipi TypeScript
    ├── core/
    │   ├── db.ts                # Schema SQLite + CRUD helpers
    │   ├── context.ts           # ContextManager: stato condiviso in-memory + DB
    │   ├── scanner.ts           # Project scanner
    │   └── digest.ts            # Project digest generator
    ├── agents/
    │   ├── prompts.ts           # System prompt per ogni ruolo agente
    │   └── runner.ts            # Esecuzione agenti via claude CLI
    ├── providers/
    │   └── claude-cli.ts        # Provider: spawna claude -p (subscription)
    └── tools/
        └── dev-workflow.ts      # Registrazione 12 tool MCP
```

## Database

SQLite con 3 tabelle:

| Tabella | Contenuto |
|---------|-----------|
| `contexts` | Un record per issue: architettura (JSON), decisioni |
| `tasks` | Tutti i task: tipo, stato, dipendenze, output agente |
| `artifacts` | File prodotti dagli agenti: codice, config, doc, test |

La directory `data/` viene creata automaticamente al primo avvio.

## Script

| Script | Comando | Descrizione |
|--------|---------|-------------|
| Build | `npm run build` | Compila TypeScript in `build/` |
| Watch | `npm run dev` | Rebuild incrementale |
| Start | `npm run start` | Avvia il server |
| Inspector | `npm run inspector` | Testing interattivo MCP |

## License

MIT
