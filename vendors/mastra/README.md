# Mastra (`@mastra/memory` + `@mastra/libsql`) — LongMemEval-S Vendor Reproduction Adapter

Fair, self-contained reproduction adapter for [Mastra](https://github.com/mastra-ai/mastra) (`@mastra/core`, `@mastra/memory`, `@mastra/libsql`) on **LongMemEval-S**. Outputs run JSON in the exact `agentos-bench` schema so results can be compared directly with `agentos-bench compare` and cross-graded with a second judge (for example `claude-sonnet-5-5`).

## Fairness and Maintainer Contributions

This adapter uses Mastra's documented `Memory` + `LibSQLStore` + `LibSQLVector` APIs cleanly without altering retrieval ranking or handicapping prompts:

- **Per-case isolation**: each case uses a fresh temporary SQLite database file (for both `LibSQLStore` and `LibSQLVector`) and a unique `resourceId`, removed after the case finishes so cases never bleed into each other.
- **Session and date fidelity**: each LongMemEval haystack session is created as a Mastra thread under the case's `resourceId` (`scope: 'resource'` so semantic recall searches across every session), with `createdAt` derived from the session date and `[<session_date>]` preserved in each message.
- **Shared reader and judge**: recalled messages are passed to the same v11 dataset-agnostic reader prompt (`src/benchmarks/longmemeval/LongMemEvalS.ts`) and graded with the same verbatim LongMemEval upstream judge rubric (`src/judges/rubrics/longmemeval.ts`).
- **Transparent cost and latency**: ingest latency (`ingestLatencyMs`) and query latency (`queryLatencyMs`) are measured separately, and OpenAI embedding/observer token usage issued by Mastra is captured alongside the reader call using `agentos-bench`'s exact pricing table (`src/core/CostTracker.ts`).

**Upstream maintainers welcome:** If you maintain Mastra and want to tune `semanticRecall` (`topK`, `messageRange`, `minScore`), wire an alternate `observationalMemory` observer/reflector recipe, or test a full `Agent.generate()` flow on LongMemEval-S, please open a pull request updating this directory.

## Setup

Dependencies are isolated in `vendors/mastra/package.json` so root CI stays fast and zero-bloat.

```bash
cd vendors/mastra
npm install
```

## Environment Variables

- `OPENAI_API_KEY` (required): used for the reader model, judge model (unless `--skip-judge`), OpenAI embeddings (`openai/text-embedding-3-small`), and optional observational-memory observer.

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
| `--mode <semantic-recall\|observational-memory>` | `semantic-recall` | Mastra memory mode |
| `--observer-model <model>` | `gpt-6-luna` | Observer model when `--mode observational-memory` |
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

# Observational Memory mode (or --skip-judge for external claude-sonnet-5-5 cross-grading)
node run-mastra.mjs \
  --dataset ../../data/longmemeval/longmemeval_s.json \
  --mode observational-memory \
  --limit 25 \
  --skip-judge \
  --output ../../results/runs/mastra-om-smoke.json
```

## Apples-to-Apples Notes

- **Identical**: dataset file, `--ids-file` case ordering, v11 reader prompt, reader model, embedder model (`text-embedding-3-small`), LongMemEval upstream judge rubric, OpenAI pricing table, and Mulberry32 bootstrap CI (seed 42).
- **Vendor-specific**: Mastra's default `semanticRecall` indexes individual turns into `LibSQLVector` and returns surrounding context (`messageRange: { before: 1, after: 1 }`) across threads under the same `resourceId`. When `--mode observational-memory` is selected, background Observer/Reflector compression runs during ingest and is included in `ingestLatencyMs` and `totalUsd`.
