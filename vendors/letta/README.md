# Letta (`@letta-ai/letta-client`, formerly MemGPT) — LongMemEval-S & Persona Vendor Reproduction Adapter

Fair, self-contained reproduction adapter for [Letta](https://github.com/letta-ai/letta) (`@letta-ai/letta-client`) on **LongMemEval-S** (`--benchmark longmemeval-s`, default) and the multi-session **persona** benchmark (`--benchmark persona`). Outputs run JSON in the exact `agentos-bench` schema so LongMemEval-S runs can be compared directly with `agentos-bench compare` and cross-graded with a second judge (for example `claude-sonnet-5-5`).

## Fairness and Maintainer Contributions

This adapter uses Letta's documented stateful agent API — persistent Core Memory blocks (`persona` and `human`) plus vector-indexed Archival Memory passages (`passages.create` / `passages.search`) — with zero adversarial throttling or prompt handicaps:

- **Per-case agent isolation**: every case provisions a fresh Letta agent with dedicated Core Memory blocks and Archival Memory passages, then deletes the agent on completion with retry logic and per-case `cleanupStatus` logging (`config.cleanupFailures` records any failed delete), so memories never bleed across cases.
- **Session date and role fidelity**: every turn preserves its dataset role (`user`, `assistant`, `system`, `tool`) and `[<session_date>]` prefix in archival passage text and tags (`session:*`, `date:*`, `role:*`).
- **Native Core Memory persona mapping (`--benchmark persona`)**: maps each `persona-pack/1` character card (`systemText`, `facts`, `styleRules`) directly into Letta's `persona` Core Memory block and participant info into the `human` block, stores historical exchanges in Archival Memory, clears working turns at every session break, and relies on Letta's Core + Archival Memory across sessions.
- **Shared reader and judge**: on `longmemeval-s`, retrieved Letta archival passages are passed into the exact v11 dataset-agnostic reader prompt (`src/benchmarks/longmemeval/LongMemEvalS.ts`) and graded with the verbatim LongMemEval upstream judge rubric (`src/judges/rubrics/longmemeval.ts`).
- **Transparent cost and latency**: end-to-end case latency (`latencyMs`) matches AgentOS's full-cognitive timer while ingest latency (`ingestLatencyMs`) and query latency (`queryLatencyMs`) are reported separately. Installed package versions are recorded in `config.sdkVersions`, and every completed case checkpoints atomically to disk.

**Upstream maintainers welcome:** If you maintain Letta (`letta-ai/letta`) and believe a different configuration (for example sleep-time memory agents, full `agents.messages.create` agent-loop answering, custom passage chunking, or `top_k` / model defaults) represents Letta more accurately on LongMemEval-S or persona benchmarks, please open a pull request updating this directory.

## Setup

Requires **Node.js >= 22.13.0**. Dependencies are isolated in `vendors/letta/package.json` so root CI stays fast and zero-bloat.

```bash
cd vendors/letta
npm install
```

### Local Docker Letta Server (Recommended for Self-Hosted Runs)

Bind the local Letta server strictly to loopback (`127.0.0.1:8283`) so ingested conversations and the local API are never exposed on the LAN, and pass `OPENAI_API_KEY` from your environment (never hardcode keys or passwords):

```bash
export OPENAI_API_KEY=sk-...

docker run -d --name agentos-bench-letta \
  -p 127.0.0.1:8283:8283 \
  -v "${HOME}/.letta/.persist/pgdata:/var/lib/postgresql/data" \
  -e "OPENAI_API_KEY=${OPENAI_API_KEY}" \
  letta/letta:0.34.98
```

For any non-local or shared host, always enable Letta server authentication (`SECURE=true` with `LETTA_SERVER_PASSWORD` supplied via secrets management), TLS (`https://`), and network firewalling. Pass the self-hosted bearer token via `LETTA_LOCAL_API_KEY` (the adapter never sends `LETTA_API_KEY` to self-hosted endpoints).

### Letta Cloud Mode

To run against managed Letta Cloud instead of local Docker, unset `LETTA_BASE_URL`, export `LETTA_API_KEY`, and pass `--mode cloud` (or omit `LETTA_BASE_URL` so `--mode auto` detects `LETTA_API_KEY`).

## Environment Variables

- `OPENAI_API_KEY` (required): used for the reader/reply model (`--reader`), the inline judge model (`--judge-model`, unless `--skip-judge`), and passed to the local Docker Letta container for embeddings.
- `LETTA_BASE_URL` (optional, default `http://127.0.0.1:8283` in local mode): base URL of the Letta server. Plaintext `http://` is permitted only for loopback hosts (`127.0.0.1`, `localhost`, `::1`); remote servers require `https://`.
- `LETTA_LOCAL_API_KEY` (optional): bearer credential for an authenticated self-hosted Letta server (distinct from `LETTA_API_KEY`).
- `LETTA_API_KEY` (optional): API key for Letta Cloud (required when `--mode cloud` is selected; strictly bound to verified HTTPS Letta Cloud origins and never sent to self-hosted endpoints).

Never hardcode credentials in source files or commit `.env` files.

## CLI Flags

| Flag | Default | Description |
| --- | --- | --- |
| `--dataset <path>` | required | Path to `longmemeval_s.json` or `persona-pack/1` JSON |
| `--output <path>` | required | Output run JSON path |
| `--benchmark <longmemeval-s\|persona>` | `longmemeval-s` | Benchmark mode (`longmemeval-s` or multi-session `persona`) |
| `--ids-file <path>` | unset | Optional JSON array, `{ "tuning": [...] }`, or newline-separated case/script IDs |
| `--limit <n>` | unset | Optional cap on cases processed (for smoke checks) |
| `--reader <model>` | `gpt-6.2-sol` | Reader / character reply model |
| `--embedder <model>` | `text-embedding-3-small` | OpenAI embedding model configured on each Letta agent |
| `--agent-model <model>` | `openai/gpt-4o-mini` | Letta stateful agent LLM handle |
| `--judge-model <model>` | `gpt-6.2-sol` | Judge model (verbatim LongMemEval rubric) |
| `--skip-judge` | `false` | Skip judging and save answers/transcripts for external cross-grading |
| `--top-k <n>` | `20` | Maximum archival passages retrieved per query |
| `--mode <auto\|local\|cloud>` | `auto` | `cloud` if `LETTA_API_KEY` is set without `LETTA_BASE_URL`, else `local` |
| `--keep-remote` | `false` | Skip deleting the per-case Letta agent after each case |
| `--bootstrap-resamples <n>` | `10000` | Resamples for 95% bootstrap CI (seed 42) |

## Reproducing

```bash
export OPENAI_API_KEY=sk-...
export LETTA_BASE_URL=http://127.0.0.1:8283

# 1. LongMemEval-S head-to-head run against local Docker Letta server
node run-letta.mjs \
  --dataset ../../data/longmemeval/longmemeval_s.json \
  --ids-file ../../data/longmemeval/ids.json \
  --reader gpt-6.2-sol \
  --embedder text-embedding-3-small \
  --judge-model gpt-6.2-sol \
  --output ../../results/runs/$(date -u +%Y-%m-%dT%H-%M-%S-000)--longmemeval-s--letta.json

# 2. Letta Cloud mode in a subshell with LETTA_BASE_URL unset so local configuration stays intact below
(
  unset LETTA_BASE_URL
  export LETTA_API_KEY=...
  node run-letta.mjs \
    --mode cloud \
    --dataset ../../data/longmemeval/longmemeval_s.json \
    --limit 25 \
    --skip-judge \
    --output ../../results/runs/letta-cloud-smoke.json
)

# 3. Multi-session persona benchmark mode (maps persona-pack/1 cards to Core Memory blocks)
node run-letta.mjs \
  --benchmark persona \
  --dataset ../../path/to/persona-pack.json \
  --skip-judge \
  --output ../../results/runs/letta-persona.json
```

## Apples-to-Apples Notes

- **Identical (`longmemeval-s`)**: dataset file, `--ids-file` case ordering, v11 reader prompt, reader model, embedder model (`openai/text-embedding-3-small`), LongMemEval upstream judge rubric, OpenAI pricing table, and Mulberry32 bootstrap CI (seed 42).
- **Vendor-specific**: Letta runs as an out-of-process server (local Docker or Letta Cloud) that computes archival passage embeddings inside the server process. Those server-side embedding calls are billed via the server's `OPENAI_API_KEY` (or Letta Cloud usage) and are not visible in local Node HTTP response headers, so run artifacts explicitly set `costCompleteness: "partial"` and `config.costScope: "partial-client-only"` (with `config.unmeasuredCosts: ["letta-server-embeddings", "letta-server-agent-llm"]`) so downstream comparisons never confuse client-only spend with full end-to-end cost. In `--benchmark persona`, the pack is validated against the exact `persona-pack/1` layout/gold/cue rules, `card.styleRules` are evaluated post-hoc rather than placed in Core Memory, dry scripts are preserved in `cases` without counting toward scored accuracy, and transcripts + probe metadata are written in the vendor run JSON schema (distinct from `persona-run/1` consumed by `pnpm bench persona emit`).
