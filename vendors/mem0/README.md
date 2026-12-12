# Mem0 (`mem0ai`) — LongMemEval-S Vendor Reproduction Adapter

Fair, self-contained reproduction adapter for [Mem0](https://github.com/mem0ai/mem0) (`mem0ai`) on **LongMemEval-S**. Outputs run JSON in the exact `agentos-bench` schema so results can be compared directly with `agentos-bench compare` and cross-graded with a second judge (for example `claude-sonnet-5-5`).

## Fairness and Maintainer Contributions

This adapter uses Mem0's documented default `add()` and `search()` APIs with zero adversarial throttling or prompt handicaps:

- **Per-case isolation**: every case gets a fresh in-memory SQLite vector store (`dbPath: ':memory:'`) and unique `userId` in OSS mode (or unique `user_id` with synchronous `async_mode: false` ingest and post-case `deleteAll` cleanup in Cloud mode), so memories never bleed across cases.
- **Session date preservation**: each turn carries its LongMemEval session date prefix (`[<session_date>]`) and session metadata so Mem0 can track temporal updates fairly.
- **Shared reader and judge**: retrieved memories are passed to the same v11 dataset-agnostic reader prompt (`src/benchmarks/longmemeval/LongMemEvalS.ts`) and graded with the same verbatim LongMemEval upstream judge rubric (`src/judges/rubrics/longmemeval.ts`).
- **Transparent cost and latency**: end-to-end case latency (`latencyMs`) matches AgentOS's full-cognitive timer while ingest latency (`ingestLatencyMs`) and query latency (`queryLatencyMs`) are also reported separately. In OSS mode, OpenAI token usage from Mem0's extraction LLM and embedder calls is captured directly on Mem0's OpenAI clients alongside the reader and inline judge calls using `agentos-bench`'s exact pricing table (`src/core/CostTracker.ts`), with installed SDK versions recorded in `config.sdkVersions`.

**Upstream maintainers welcome:** If you maintain Mem0 and believe a different default configuration (for example graph memory, custom extraction prompts, `topK`, or extractor model) represents Mem0 more accurately on LongMemEval-S, please open a pull request updating this directory.

## Setup

Dependencies are isolated in `vendors/mem0/package.json` so root CI stays fast and zero-bloat.

```bash
cd vendors/mem0
npm install
```

## Environment Variables

- `OPENAI_API_KEY` (required): used for the reader model, judge model (unless `--skip-judge`), and Mem0 OSS extractor/embedder.
- `MEM0_API_KEY` (optional): when set (or with `--mode cloud`), runs against Mem0's managed Cloud API via `MemoryClient` instead of local `mem0ai/oss`.

Never hardcode keys in source files or commit `.env` files.

## CLI Flags

| Flag | Default | Description |
| --- | --- | --- |
| `--dataset <path>` | required | Path to `longmemeval_s.json` |
| `--output <path>` | required | Output run JSON path |
| `--ids-file <path>` | unset | Optional JSON array, `{ "tuning": [...] }`, or newline-separated case IDs |
| `--limit <n>` | unset | Optional cap on cases run (for smoke checks) |
| `--reader <model>` | `gpt-6.2-sol` | Reader model answering from retrieved memories |
| `--embedder <model>` | `text-embedding-3-small` | Embedding model in OSS mode |
| `--extractor-model <model>` | `gpt-4o-mini` | Fact extraction LLM in OSS mode |
| `--judge-model <model>` | `gpt-6.2-sol` | Judge model (verbatim LongMemEval rubric) |
| `--skip-judge` | `false` | Skip judging and save answers for external cross-grading |
| `--top-k <n>` | `20` | Maximum memories retrieved per question |
| `--mode <auto\|oss\|cloud>` | `auto` | `cloud` if `MEM0_API_KEY` is set, otherwise `oss` |
| `--keep-remote` | `false` | In cloud mode, skip `deleteAll` cleanup after each case |
| `--bootstrap-resamples <n>` | `10000` | Resamples for 95% bootstrap CI (seed 42) |

## Reproducing

```bash
export OPENAI_API_KEY=sk-...

# OSS local mode (default when MEM0_API_KEY is unset)
node run-mem0.mjs \
  --dataset ../../data/longmemeval/longmemeval_s.json \
  --ids-file ../../data/longmemeval/ids.json \
  --reader gpt-6.2-sol \
  --embedder text-embedding-3-small \
  --judge-model gpt-6.2-sol \
  --output ../../results/runs/$(date -u +%Y-%m-%dT%H-%M-%S-000)--longmemeval-s--mem0.json

# Or skip inline judging to cross-grade cached answers later with claude-sonnet-5-5
node run-mem0.mjs \
  --dataset ../../data/longmemeval/longmemeval_s.json \
  --limit 25 \
  --skip-judge \
  --output ../../results/runs/mem0-smoke.json
```

## Apples-to-Apples Notes

- **Identical**: dataset file, `--ids-file` case ordering, v11 reader prompt, reader model, embedder model (OSS mode), LongMemEval upstream judge rubric, OpenAI pricing table, and Mulberry32 bootstrap CI (seed 42).
- **Vendor-specific**: Mem0 performs LLM-based fact extraction on every `add()` call (`--extractor-model`, default `gpt-4o-mini`), which shifts work into `ingestLatencyMs` and increases ingest token cost relative to pure chunk-embedding pipelines. In Cloud mode (`MEM0_API_KEY`), Mem0's managed server-side extraction/embedding tokens are billed separately by Mem0 and are not visible in OpenAI response headers; `totalUsd` in Cloud mode reflects only the OpenAI reader and inline judge calls (managed Mem0 Cloud charges are explicitly excluded).
