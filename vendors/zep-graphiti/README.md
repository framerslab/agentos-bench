# Zep / Graphiti (`graphiti-core`) — LongMemEval-S Vendor Reproduction Adapter

Fair, self-contained reproduction adapter for [Zep / Graphiti](https://github.com/getzep/graphiti) (`graphiti-core`) on **LongMemEval-S**. Outputs run JSON in the exact `agentos-bench` schema so results can be compared directly with `agentos-bench compare` and cross-graded with a second judge (for example `claude-sonnet-5-5`).

## Fairness and Maintainer Contributions

This adapter uses Graphiti's documented bi-temporal knowledge-graph APIs (`add_episode` and `search`) cleanly without weakening extraction or retrieval:

- **Per-case graph isolation**: every case receives a unique `group_id`, so entity nodes and temporal facts never bleed across cases.
- **Bi-temporal episode fidelity**: every LongMemEval session is ingested as an `EpisodeType.message` episode with its parsed UTC `reference_time`, preserving Graphiti's `valid_at` / `invalid_at` edge supersession tracking on `temporal-reasoning` and `knowledge-update` cases.
- **Shared reader and judge**: retrieved `EntityEdge` facts (with their `valid_at` / `invalid_at` timestamps) are passed to the same v11 dataset-agnostic reader prompt (`src/benchmarks/longmemeval/LongMemEvalS.ts`) and graded with the same verbatim LongMemEval upstream judge rubric (`src/judges/rubrics/longmemeval.ts`).
- **Transparent cost and latency**: end-to-end case latency (`latencyMs`) matches AgentOS's full-cognitive timer while ingest latency (`ingestLatencyMs`) and query latency (`queryLatencyMs`) are also reported separately. OpenAI token usage spent by Graphiti's extraction LLM and embedder is instrumented directly on Graphiti's `AsyncOpenAI` client and priced with `agentos-bench`'s exact pricing table (`src/core/CostTracker.ts`), with installed SDK versions recorded in `config.sdkVersions`.

**Upstream maintainers welcome:** If you maintain Zep or Graphiti and believe a different `search_config` recipe (for example `COMBINED_HYBRID_SEARCH_CROSS_ENCODER`, custom node search, `num_results`, or extraction model) represents Graphiti more accurately on LongMemEval-S, please open a pull request updating this directory.

## Setup

Python dependencies are isolated in `vendors/zep-graphiti/requirements.txt` so root Node CI stays fast and zero-bloat.

```bash
cd vendors/zep-graphiti
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
# If using FalkorDB instead of Neo4j:
# pip install "graphiti-core[falkordb]"
```

Start a local graph database (Neo4j or FalkorDB), bound strictly to loopback (`127.0.0.1`) so the ingested conversation graph is never exposed on the LAN:

```bash
# Option A: Neo4j (supply your own local password via NEO4J_PASSWORD)
export NEO4J_PASSWORD="<your-local-neo4j-password>"
docker run -d --name graphiti-neo4j \
  -p 127.0.0.1:7474:7474 -p 127.0.0.1:7687:7687 \
  -e "NEO4J_AUTH=neo4j/${NEO4J_PASSWORD}" \
  neo4j:5.26

# Option B: FalkorDB (bound to loopback; configure --requirepass / FALKORDB_PASSWORD for any non-local host)
docker run -d --name graphiti-falkordb \
  -p 127.0.0.1:6379:6379 \
  falkordb/falkordb:latest
```

For any non-local or shared host, always enable database authentication (strong `NEO4J_PASSWORD` or FalkorDB `requirepass` + `FALKORDB_PASSWORD`), TLS, and network firewalling.

## Environment Variables

- `OPENAI_API_KEY` (required): used for Graphiti extraction, embeddings, reader, and judge (unless `--skip-judge`).
- **Neo4j backend** (`--backend neo4j`, or `--backend auto` when `NEO4J_URI` is set):
  - `NEO4J_URI` (required, e.g. `bolt://localhost:7687`)
  - `NEO4J_USER` (required, e.g. `neo4j`)
  - `NEO4J_PASSWORD` (required)
- **FalkorDB backend** (`--backend falkordb`, or `--backend auto` when `FALKORDB_HOST` is set and `NEO4J_URI` is unset):
  - `FALKORDB_HOST` (required, e.g. `localhost`)
  - `FALKORDB_PORT` (optional, default `6379`)
  - `FALKORDB_USERNAME` / `FALKORDB_PASSWORD` (optional)

Never hardcode credentials in source files or commit `.env` files.

## CLI Flags

| Flag | Default | Description |
| --- | --- | --- |
| `--dataset <path>` | required | Path to `longmemeval_s.json` |
| `--output <path>` | required | Output run JSON path |
| `--ids-file <path>` | unset | Optional JSON array, `{ "tuning": [...] }`, or newline-separated case IDs |
| `--limit <n>` | unset | Optional cap on cases run (for smoke checks) |
| `--reader <model>` | `gpt-6.2-sol` | Reader model answering from retrieved graph facts |
| `--embedder <model>` | `text-embedding-3-small` | OpenAI embedding model passed to Graphiti |
| `--extractor-model <model>` | `gpt-4o-mini` | Graphiti entity/fact extraction LLM |
| `--small-model <model>` | `gpt-4o-mini` | Graphiti small model for deduplication/summarization |
| `--judge-model <model>` | `gpt-6.2-sol` | Judge model (verbatim LongMemEval rubric) |
| `--skip-judge` | `false` | Skip judging and save answers for external cross-grading |
| `--top-k <n>` | `20` | Number of `EntityEdge` results returned by `graphiti.search()` |
| `--backend <auto\|neo4j\|falkordb>` | `auto` | Graph database backend driver |
| `--bootstrap-resamples <n>` | `10000` | Resamples for 95% bootstrap CI (seed 42) |

## Reproducing

```bash
export OPENAI_API_KEY=sk-...
export NEO4J_URI=bolt://127.0.0.1:7687
export NEO4J_USER=neo4j
export NEO4J_PASSWORD="<your-local-neo4j-password>"

python run_graphiti.py \
  --dataset ../../data/longmemeval/longmemeval_s.json \
  --ids-file ../../data/longmemeval/ids.json \
  --reader gpt-6.2-sol \
  --embedder text-embedding-3-small \
  --judge-model gpt-6.2-sol \
  --output ../../results/runs/$(date -u +%Y-%m-%dT%H-%M-%S-000)--longmemeval-s--zep-graphiti.json

# Or skip inline judging to cross-grade cached answers later with claude-sonnet-5-5
python run_graphiti.py \
  --dataset ../../data/longmemeval/longmemeval_s.json \
  --limit 25 \
  --skip-judge \
  --output ../../results/runs/zep-graphiti-smoke.json
```

## Apples-to-Apples Notes

- **Identical**: dataset file, `--ids-file` case ordering, v11 reader prompt, reader model, embedder model (`text-embedding-3-small`), LongMemEval upstream judge rubric, OpenAI pricing table, and Mulberry32 bootstrap CI (seed 42).
- **Vendor-specific**: Graphiti extracts entities, relationships, and temporal validity windows during `add_episode()`, which incurs LLM calls during ingestion (reflected in `ingestLatencyMs` and `totalUsd`) while keeping query-time retrieval (`queryLatencyMs`) over the pre-built graph fast.
