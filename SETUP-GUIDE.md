# MCP Dev Orchestrator - Guida Setup da Zero

Questa guida spiega come installare e configurare la pipeline MCP Dev Orchestrator su un PC nuovo, partendo da zero. Non servono API key — usa il tuo abbonamento Claude.

---

## 1. Prerequisiti

| Software | Versione minima | Download |
|----------|----------------|----------|
| Node.js | 18+ | https://nodejs.org |
| npm | 9+ | (incluso con Node.js) |
| Git | qualsiasi | https://git-scm.com |
| Claude Code | ultima | https://claude.ai/download |

Devi avere un abbonamento Claude attivo (Pro o Max) e aver fatto login in Claude Code.

Verifica dopo l'installazione:

```bash
node --version    # deve essere >= 18
npm --version     # deve essere >= 9
claude --version  # deve rispondere
```

---

## 2. Clona e builda il server MCP

```bash
git clone https://github.com/dgett130/mcp-dev-orchestrator.git
cd mcp-dev-orchestrator
npm install
npm run build
```

Se la compilazione termina senza errori, il server e pronto. Nessun file `.env` da configurare.

---

## 3. Registra il server MCP in Claude Code

Registra il server una volta per tutti i progetti:

```bash
claude mcp add dev-orchestrator -s user -- node /PERCORSO/COMPLETO/mcp-dev-orchestrator/build/index.js
```

> Sostituisci `/PERCORSO/COMPLETO/` con il path reale dove hai clonato il repo.
> Il flag `-s user` lo rende disponibile per tutti i progetti.

### Verifica

```bash
claude mcp list
```

Devi vedere `dev-orchestrator` nella lista con stato `Connected`.

---

## 4. Prepara il tuo progetto

La pipeline legge i requisiti da una cartella `requirements/` nella root del tuo progetto:

```
mio-progetto/
├── requirements/          <-- crea questa cartella
│   ├── overview.md        <-- requisiti generali
│   ├── features.md        <-- funzionalita richieste
│   └── constraints.txt    <-- vincoli, note tecniche
├── src/                   <-- codice esistente (se presente)
└── ...
```

I file dentro `requirements/` possono essere `.md`, `.txt` o `.rst`. Vengono letti tutti e concatenati in ordine alfabetico.

### Consigli per scrivere i requisiti

- Usa un heading `#` come prima riga del file principale: diventa il titolo della pipeline
- Scrivi i requisiti in modo chiaro e strutturato
- Puoi usare piu file per organizzare: uno per le feature, uno per i vincoli, uno per il tech stack desiderato
- Piu dettagli dai, migliore sara il risultato

**Esempio** `requirements/overview.md`:

```markdown
# Sistema di Gestione Ristorante

Applicazione web per gestire ordini, menu e prenotazioni di un ristorante.

## Requisiti Funzionali

- Dashboard con ordini in tempo reale
- CRUD menu con categorie e prezzi
- Sistema prenotazioni con calendario
- Notifiche al personale per nuovi ordini

## Vincoli Tecnici

- Frontend: React + TypeScript
- Backend: Node.js + Express
- Database: PostgreSQL
- Autenticazione: JWT
```

---

## 5. Lancia la pipeline

```bash
cd /percorso/mio-progetto
claude
> lancia la pipeline
```

Claude Code chiamera automaticamente `run_pipeline`, che:

1. **Scan** - analizza la struttura del progetto e rileva il tech stack
2. **Analyze** - l'Orchestrator legge i requisiti e li scompone in task
3. **Design** - l'Architect progetta l'architettura
4. **Execute** - Frontend Dev e Backend Dev implementano i task in parallelo
5. **Review** - il Reviewer verifica qualita e sicurezza
6. **Export** - i file generati vengono scritti nella cartella del progetto

---

## 6. Dopo la pipeline

Alla fine della pipeline troverai:

- I file di codice generati direttamente nel tuo progetto
- Un report JSON con lo stato di ogni stage
- Un review con eventuali issue trovate

Se il reviewer ha trovato problemi, puoi lanciare:

> esegui auto_fix

Per correggere automaticamente i task falliti o con issue.

---

## Troubleshooting

### "requirements folder not found"
Crea la cartella `requirements/` nella root del progetto e inserisci almeno un file `.md` o `.txt`.

### "no requirement files found"
La cartella `requirements/` esiste ma e vuota o non contiene file con estensione `.md`, `.txt` o `.rst`.

### "Credit balance is too low"
Il subprocess `claude -p` sta usando una API key invece del tuo abbonamento. Verifica di non avere `ANTHROPIC_API_KEY` nell'ambiente. Il server rimuove automaticamente questa variabile, ma se persiste:
```bash
unset ANTHROPIC_API_KEY
```

### Il server MCP non compare in `claude mcp list`
- Verifica il path nel comando di registrazione
- Assicurati di aver fatto `npm run build`
- Controlla che Node.js sia nel PATH di sistema

### Errori di compilazione
```bash
cd /percorso/mcp-dev-orchestrator
rm -rf build node_modules
npm install
npm run build
```

---

## Riepilogo rapido

```bash
# Una tantum: setup server
git clone https://github.com/dgett130/mcp-dev-orchestrator.git
cd mcp-dev-orchestrator
npm install && npm run build
claude mcp add dev-orchestrator -s user -- node $(pwd)/build/index.js

# Per ogni progetto: prepara e lancia
cd /mio-progetto
mkdir -p requirements
# ... scrivi i tuoi requisiti in requirements/*.md ...
claude
> lancia la pipeline
```
