# Mastra (`@mastra/memory` + `@mastra/libsql`) — LongMemEval-S Vendor Reproduction Adapter

Fair, self-contained reproduction adapter for [Mastra](https://github.com/mastra-ai/mastra) (`@mastra/core`, `@mastra/memory`, `@mastra/libsql`) on **LongMemEval-S**. Outputs run JSON in the exact `agentos-bench` schema so results can be compared directly with `agentos-bench compare` and cross-graded with a second judge (for example `claude-sonnet-5-5`).

## Fairness and Maintainer Contributions

This adapter uses Mastra's documented `Memory` + `LibSQLStore` + `LibSQLVector` APIs cleanly without altering retrieval ranking or handicapping prompts:

- **Per-case isolation**: each case uses a fresh temporary SQLite database file (for both `LibSQLStore` and `LibSQLVector`) and a unique `resourceId`, removed after the case finishes so cases never bleed into each other.
- **Session and date fidelity**: each LongMemEval haystack session is created as a Mastra thread under the case's `resourceId` (`scope: 'resource'` so semantic recall searches across every session), with `createdAt` derived from the session date and `[<session_date>]` preserved in each message.
- **Shared reader and judge**: recalled messages are passed to the same v11 dataset-agnostic reader prompt (`src/benchmarks/longmemeval/LongMemEvalS.ts`) and graded with the same verbatim LongMemEval upstream judge rubric (`src/judges/rubrics/longmemeval.ts`).
- **Transparent cost and latency**: end-to-end case latency (`latencyMs`) matches AgentOS's full-cognitive timer while ingest latency (`ingestLatencyMs`) and query latency (`queryLatencyMs`) are also reported separately. OpenAI embedding usage issued by Mastra is captured alongside the reader and inline judge calls using `agentos-bench`'s exact pricing table (`src/core/CostTracker.ts`), and installed SDK versions are recorded in `config.sdkVersions`.

**Upstream maintainers welcome:** If you maintain Mastra and want to tune `semanticRecall` (`topK`, `messageRange`, `minScore`), or add an `Agent`-lifecycle path for Observational Memory (which executes via Mastra's Agent input/output processors rather than direct `Memory.saveMessages()`/`Memory.recall()`), please open a pull request updating this directory.

## Setup

Requires **Node.js >= 22.13.0** (matching `@mastra/core`). Dependencies are isolated in `vendors/mastra/package.json` so root CI stays fast and zero-bloat.

```bash
cd vendors/mastra
npm install
```

## Environment Variables

- `OPENAI_API_KEY` (required): used for the reader model, judge model (unless `--skip-judge`), and OpenAI embeddings (`openai/text-embedding-3-small`).

Never hardcode keys in source files or commit `.env` files.

## CLI Flags

| Flag | Default | Description |
| --- | --- | --- |
| `--dataset <path>` | required | Path to `longmemeval_s.json` |
| `--output <path>` | required | Output run JSON path |
| `--ids-file <path>` | unset | Optional JSON array, `{ "tuning": [...] }`, or newline-separated case IDs |
| `--limit <n>` | unset | Optional cap on cases run (for smoke checks) |
| `--reader <model>` | `gpt-6.2-sol` | Reader model answering from recalled memories |
| `--embedder <model>` | `text-embedding-3-small` | OpenAI embedding model passed to Mastra `Memory` |
| `--judge-model <model>` | `gpt-6.2-sol` | Judge model (verbatim LongMemEval rubric) |
| `--skip-judge` | `false` | Skip judging and save answers for external cross-grading |
| `--top-k <n>` | `20` | Semantic recall `topK` per question |
| `--mode <semantic-recall>` | `semantic-recall` | Mastra memory mode (`observational-memory` is rejected until an Agent-lifecycle path is added) |
| `--bootstrap-resamples <n>` | `10000` | Resamples for 95% bootstrap CI (seed 42) |

## Reproducing

```bash
export OPENAI_API_KEY=sk-...

# Default resource-scoped semantic recall on LibSQL
node run-mastra.mjs \
  --dataset ../../data/longmemeval/longmemeval_s.json \
  --ids-file ../../data/longmemeval/ids.json \
  --reader gpt-6.2-sol \
  --embedder text-embedding-3-small \
  --judge-model gpt-6.2-sol \
  --output ../../results/runs/$(date -u +%Y-%m-%dT%H-%M-%S-000)--longmemeval-s--mastra.json

# Or skip inline judging to cross-grade cached answers later with claude-sonnet-5-5
node run-mastra.mjs \
  --dataset ../../data/longmemeval/longmemeval_s.json \
  --limit 25 \
  --skip-judge \
  --output ../../results/runs/mastra-smoke.json
```

## Apples-to-Apples Notes

- **Identical**: dataset file, `--ids-file` case ordering, v11 reader prompt, reader model, embedder model (`text-embedding-3-small`), LongMemEval upstream judge rubric, OpenAI pricing table, and Mulberry32 bootstrap CI (seed 42).
- **Vendor-specific**: Mastra's `semanticRecall` indexes individual turns into `LibSQLVector` and returns surrounding context (`messageRange: { before: 1, after: 1 }`) across threads under the same `resourceId` (queried from a fresh empty query thread so `perPage` never mixes in unrelated recent turns). Observational Memory (`@mastra/memory >= 1.1.0`) executes inside Mastra's `Agent` processor lifecycle rather than direct `Memory.saveMessages()`/`Memory.recall()` calls, so `--mode observational-memory` is explicitly rejected until an Agent-lifecycle adapter is contributed.
