# ElizaOS (`@elizaos/core`) — LongMemEval-S & Persona Vendor Reproduction Adapter

Fair, self-contained reproduction adapter for [ElizaOS](https://github.com/elizaOS/eliza) (`@elizaos/core`) on **LongMemEval-S** (`--benchmark longmemeval-s`, default) and the multi-session **persona** benchmark (`--benchmark persona`). Outputs run JSON in the exact `agentos-bench` schema so LongMemEval-S runs can be compared directly with `agentos-bench compare` and cross-graded with a second judge (for example `claude-sonnet-5-5`).

## Fairness and Maintainer Contributions

This adapter uses ElizaOS's `AgentRuntime`, `Character` schema (`bio`, `lore`, `knowledge`, `style`), and memory APIs (`createMemory` / `searchMemories`) cleanly with zero adversarial throttling or prompt handicaps:

- **Per-case isolation**: every case receives deterministic, unique `agentId`, `roomId`, `userEntityId`, and `assistantEntityId` UUIDs and a fresh in-memory vector database adapter, torn down after each case with `cleanupStatus` tracking so memories never bleed across cases.
- **Session date and role fidelity**: every turn preserves its dataset role (`user`, `assistant`, `system`, `tool`) and `[<session_date>]` prefix in `content.text` and `content.metadata.sessionDate`.
- **Native persona mapping (`--benchmark persona`)**: maps each `persona-pack/1` character card directly onto an ElizaOS `Character` object (`bio`, `lore`, `knowledge`, `style.all`, `style.chat`), seeds card facts into ElizaOS `knowledge` and historical exchanges into `messages`, clears working context at every session break, and relies on ElizaOS `searchMemories` for cross-session recall.
- **Shared reader and judge**: on `longmemeval-s`, retrieved ElizaOS memories are passed into the exact v11 dataset-agnostic reader prompt (`src/benchmarks/longmemeval/LongMemEvalS.ts`) and graded with the verbatim LongMemEval upstream judge rubric (`src/judges/rubrics/longmemeval.ts`).
- **Transparent cost and latency**: end-to-end case latency (`latencyMs`) matches AgentOS's full-cognitive timer while ingest latency (`ingestLatencyMs`) and query latency (`queryLatencyMs`) are reported separately. OpenAI embedding tokens are captured alongside direct reader and inline judge tokens using `agentos-bench`'s exact pricing table (`src/core/CostTracker.ts`), with installed package versions recorded in `config.sdkVersions`.

**Upstream maintainers welcome:** If you maintain ElizaOS (`elizaOS/eliza`) and believe a different plugin stack (for example `@elizaos/plugin-sql` + PGlite/pgvector, `@elizaos/plugin-knowledge` chunking, custom memory providers, or `matchThreshold` / `topK` defaults) represents ElizaOS more accurately on LongMemEval-S or persona benchmarks, please open a pull request updating this directory.

## Setup

Requires **Node.js >= 22.13.0**. Dependencies are isolated in `vendors/elizaos/package.json` so root CI stays fast and zero-bloat.

```bash
cd vendors/elizaos
npm install
```

## Environment Variables

- `OPENAI_API_KEY` (required): used for OpenAI embeddings (`--embedder`, default `text-embedding-3-small`), the reader/reply model (`--reader`), and the inline judge model (`--judge-model`, unless `--skip-judge`).

Never hardcode keys in source files or commit `.env` files.

## CLI Flags

| Flag | Default | Description |
| --- | --- | --- |
| `--dataset <path>` | required | Path to `longmemeval_s.json` or `persona-pack/1` JSON |
| `--output <path>` | required | Output run JSON path |
| `--benchmark <longmemeval-s\|persona>` | `longmemeval-s` | Benchmark mode (`longmemeval-s` or multi-session `persona`) |
| `--ids-file <path>` | unset | Optional JSON array, `{ "tuning": [...] }`, or newline-separated case/script IDs |
| `--limit <n>` | unset | Optional cap on cases processed (for smoke checks) |
| `--reader <model>` | `gpt-6.2-sol` | Reader / character reply model |
| `--embedder <model>` | `text-embedding-3-small` | OpenAI embedding model for ElizaOS memory vectors |
| `--judge-model <model>` | `gpt-6.2-sol` | Judge model (verbatim LongMemEval rubric) |
| `--skip-judge` | `false` | Skip judging and save answers/transcripts for external cross-grading |
| `--top-k <n>` | `20` | Maximum ElizaOS memories retrieved per query |
| `--memory-table <messages\|facts\|knowledge\|documents>` | `messages` | ElizaOS memory table name |
| `--match-threshold <n>` | `0` | Minimum cosine similarity threshold passed to `searchMemories` |
| `--allow-adapter-fallback` | `false` | Allow falling back to direct `dbAdapter` calls if `AgentRuntime` throws (logged & counted in metadata/config) |
| `--bootstrap-resamples <n>` | `10000` | Resamples for 95% bootstrap CI (seed 42) |

## Reproducing

```bash
export OPENAI_API_KEY=sk-...

# 1. LongMemEval-S head-to-head run (default benchmark)
node run-elizaos.mjs \
  --dataset ../../data/longmemeval/longmemeval_s.json \
  --ids-file ../../data/longmemeval/ids.json \
  --reader gpt-6.2-sol \
  --embedder text-embedding-3-small \
  --judge-model gpt-6.2-sol \
  --output ../../results/runs/$(date -u +%Y-%m-%dT%H-%M-%S-000)--longmemeval-s--elizaos.json

# 2. Skip inline judging to cross-grade cached answers later with claude-sonnet-5-5
node run-elizaos.mjs \
  --dataset ../../data/longmemeval/longmemeval_s.json \
  --limit 25 \
  --skip-judge \
  --output ../../results/runs/elizaos-smoke.json

# 3. Multi-session persona benchmark mode (maps persona-pack/1 cards to ElizaOS Character)
node run-elizaos.mjs \
  --benchmark persona \
  --dataset ../../path/to/persona-pack.json \
  --skip-judge \
  --output ../../results/runs/elizaos-persona.json
```

## Apples-to-Apples Notes

- **Identical (`longmemeval-s`)**: dataset file, `--ids-file` case ordering, v11 reader prompt, reader model, embedder model (`text-embedding-3-small`), LongMemEval upstream judge rubric, OpenAI pricing table, and Mulberry32 bootstrap CI (seed 42).
- **Vendor-specific**: ElizaOS delegates vector persistence and similarity search to a database adapter (`IDatabaseAdapter`). To stay self-contained without requiring an external PostgreSQL/pgvector service, this adapter wires an exact in-memory cosine-similarity `IDatabaseAdapter` into `AgentRuntime` so `createMemory` and `searchMemories` run with zero approximate-index recall loss and zero cross-case state bleed. In `--benchmark persona`, the pack is validated against the exact `persona-pack/1` layout/gold/cue rules, `card.styleRules` are evaluated post-hoc rather than shown to the model, dry scripts are preserved in `cases` without counting toward scored accuracy, and transcripts + probe metadata are written in the vendor run JSON schema (distinct from `persona-run/1` consumed by `pnpm bench persona emit`).
