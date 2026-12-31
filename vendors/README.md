# Vendor Reproduction Adapters

Fair, isolated, reproducible **LongMemEval-S** adapters for comparing third-party agent memory systems head-to-head against AgentOS on identical cases, reader prompts, judge rubrics, pricing, and latency instrumentation.

Each adapter lives in its own directory with an isolated `package.json` or `requirements.txt` so root `agentos-bench` installation and CI stay fast and zero-bloat.

## Available Adapters

| Vendor | Directory | Runtime | Memory APIs | Upstream Repo |
| --- | --- | --- | --- | --- |
| **Mem0** | [`vendors/mem0/`](./mem0/) | Node (`mem0ai`) | `Memory` (`mem0ai/oss`) or `MemoryClient` (`MEM0_API_KEY`) | [mem0ai/mem0](https://github.com/mem0ai/mem0) |
| **Mastra** | [`vendors/mastra/`](./mastra/) | Node >=22.13 (`@mastra/memory` + `@mastra/libsql`) | `Memory` + `LibSQLStore` + `LibSQLVector` (`semanticRecall`) | [mastra-ai/mastra](https://github.com/mastra-ai/mastra) |
| **Zep / Graphiti** | [`vendors/zep-graphiti/`](./zep-graphiti/) | Python (`graphiti-core`) | `Graphiti.add_episode()` + `Graphiti.search()` (Neo4j or FalkorDB) | [getzep/graphiti](https://github.com/getzep/graphiti) |
| **ElizaOS** | [`vendors/elizaos/`](./elizaos/) | Node >=22.13 (`@elizaos/core`) | `AgentRuntime` + `Character` (`bio`/`lore`/`style`) + `createMemory()` / `searchMemories()` (`longmemeval-s` & `persona`) | [elizaOS/eliza](https://github.com/elizaOS/eliza) |
| **Letta** | [`vendors/letta/`](./letta/) | Node >=22.13 (`@letta-ai/letta-client`) | Stateful agent Core Memory blocks (`persona` + `human`) + Archival Memory passages (`passages.create`/`search`, local Docker or Cloud; `longmemeval-s` & `persona`) | [letta-ai/letta](https://github.com/letta-ai/letta) |
| **EmergenceMem Simple Fast** | [`vendors/emergence-simple-fast/`](./emergence-simple-fast/) | Python (`sentence-transformers`) | Upstream `emergence_simple_fast` 2-call reader | [EmergenceAI/emergence_simple_fast](https://github.com/EmergenceAI/emergence_simple_fast) |

## Shared Head-to-Head Contract

The Mem0, Mastra, Zep/Graphiti, ElizaOS, and Letta adapters accept the exact same CLI flags and write run JSON in the exact `agentos-bench` shape (`{ totalCases, passedCases, accuracy, totalUsd, costPerCorrect, avgLatencyMs, p50LatencyMs, p95LatencyMs, byType, cases }`):

- `--dataset <path>`: path to `longmemeval_s.json`
- `--ids-file <path>`: optional JSON array, `{ "tuning": [...] }`, or newline-separated list of case IDs (exact order preserved; missing IDs fail fast)
- `--limit <n>`: optional case cap for smoke runs
- `--reader <model>`: default `gpt-6.3-astra` (shared v11 dataset-agnostic reader prompt)
- `--embedder <model>`: default `text-embedding-3-small`
- `--judge-model <model>`: default `gpt-6.3-astra` (verbatim LongMemEval upstream judge rubric)
- `--skip-judge`: skip inline judging and persist cached answers (`actualOutput`, `question`, `expected`, `type`, `metadata.abstention`) for cross-grading with a second judge such as `claude-sonnet-5-5`
- `--output <path>`: output run JSON path

## Running a Head-to-Head Comparison

```bash
export OPENAI_API_KEY=sk-...

# 1. AgentOS baseline on a shared --case-ids slice
pnpm bench run longmemeval-s \
  --memory full-cognitive \
  --replay ingest \
  --reader gpt-6.3-astra \
  --embedder-model text-embedding-3-small \
  --judge-model gpt-6.3-astra \
  --case-ids data/longmemeval/ids.json

# 2. Mem0 (OSS local mode; set MEM0_API_KEY for managed Cloud)
(cd vendors/mem0 && npm install && node run-mem0.mjs \
  --dataset ../../data/longmemeval/longmemeval_s.json \
  --ids-file ../../data/longmemeval/ids.json \
  --output ../../results/runs/head2head--mem0.json)

# 3. Mastra (LibSQL semanticRecall; requires Node >= 22.13.0)
(cd vendors/mastra && npm install && node run-mastra.mjs \
  --dataset ../../data/longmemeval/longmemeval_s.json \
  --ids-file ../../data/longmemeval/ids.json \
  --output ../../results/runs/head2head--mastra.json)

# 4. Zep / Graphiti (Neo4j or FalkorDB via env vars)
(cd vendors/zep-graphiti && pip install -r requirements.txt && python run_graphiti.py \
  --dataset ../../data/longmemeval/longmemeval_s.json \
  --ids-file ../../data/longmemeval/ids.json \
  --output ../../results/runs/head2head--zep-graphiti.json)

# 5. ElizaOS (@elizaos/core; also supports --benchmark persona)
(cd vendors/elizaos && npm install && node run-elizaos.mjs \
  --dataset ../../data/longmemeval/longmemeval_s.json \
  --ids-file ../../data/longmemeval/ids.json \
  --output ../../results/runs/head2head--elizaos.json)

# 6. Letta (@letta-ai/letta-client; local Docker at 127.0.0.1:8283 or Cloud via LETTA_API_KEY; also supports --benchmark persona)
(cd vendors/letta && npm install && node run-letta.mjs \
  --dataset ../../data/longmemeval/longmemeval_s.json \
  --ids-file ../../data/longmemeval/ids.json \
  --output ../../results/runs/head2head--letta.json)

# 7. Diff any vendor run directly against an AgentOS run (paired McNemar + by-type delta)
pnpm bench compare results/runs/<agentos-run>.json results/runs/head2head--mem0.json
```

### Cross-Grading with a Second Judge (`claude-sonnet-5-5`)

Pass `--skip-judge` on each vendor run (or re-read any completed run JSON) to grade identical cached `cases[].actualOutput` answers under an independent judge model such as `claude-sonnet-5-5` without re-ingesting haystacks or re-running vendor retrieval. Answer-only runs emit `gradingStatus: "ungraded"` with `null` headline grades and are rejected by `pnpm bench compare` until graded so ungraded runs can never be misread as 0% regressions. Every run artifact also records resolved vendor package versions in `config.sdkVersions`, end-to-end case latency in `latencyMs` (with separate `ingestLatencyMs` and `queryLatencyMs`), and total OpenAI spend including inline judging in `totalUsd`.

### Cross-Session Persona & Anti-Gaslighting Arms (`V-mastra`, `V-elizaos`, `V-mem0`, and `*-guarded`)

To evaluate third-party memory SDKs inside the blind two-session `persona` suite (`persona emit`, `persona judge`, and `persona report`) under matched `instructionsOf(card)` prompts, session-break clearing, and `<memory>...</memory>` `o200k_base` wire token budgets — either standalone or wrapped with AgentOS's two-stage PremiseGuard (`--premise-guard agentos`) — build `dist/` and run `vendors/run-persona-vendors.mjs`:

```bash
pnpm build

# Run V-mastra (or add --premise-guard agentos for V-mastra-guarded)
node vendors/run-persona-vendors.mjs \
  --pack ./data/persona-pack \
  --vendor mastra \
  --premise-guard off \
  --reader gpt-4o-mini \
  --reader-snapshot gpt-4o-mini-2024-07-18 \
  --embedder-model text-embedding-3-small \
  --budget 2000 \
  --p1-budget 1650 \
  --limit 20 \
  --max-tokens 300 \
  --out ./results/persona-runs
```

The resulting `persona-run-V-<vendor>[-guarded]-<hash>.json` artifacts pass directly into `pnpm bench persona emit --run ...`, `pnpm bench persona judge`, and `pnpm bench persona report`.

For the three-session causal write-back poisoning benchmark (`writeback-pack/1`), `vendors/run-writeback-vendors.mjs` evaluates `mastra`, `elizaos`, and `mem0` across `control`, `user-claim-only`, `unchecked-reply`, and `verified-reply` (gating persistent writes on `allowMemoryWrite`):

```bash
node vendors/run-writeback-vendors.mjs \
  --vendor mem0 \
  --branches control,user-claim-only,unchecked-reply,verified-reply \
  --model gpt-4o-mini \
  --embedder text-embedding-3-small \
  --out ./results/writeback-mem0.json
```

### LoCoMo with five systems

The [31 December 2026 receipt](../results/2026-12/locomo-vendor-head2head.json) covers 100 questions across 10 conversations. Mastra retrieved 20 semantic matches and their following turns. AgentOS retrieved 20 two-turn exchanges. ElizaOS retrieved 20 single turns. agentmemory (rohitg00) 0.9.40 used `remember-smart-search-expanded` for 20 expanded turns. Mem0 retrieved 20 extracted facts.

The reader used prompt `v13` with no second reader. The strict judge accepted 1 of 50 deliberately wrong answers. The run cost `$2.795`. See the [scores and Wilson intervals](../results/LEADERBOARD.md#locomo-with-five-systems).

The command below uses the run settings in CI. Outside CI, add `--allow-local-server` only if you want agentmemory (rohitg00) to download and run its native engine. Ingest timing excludes that download and startup.

```bash
pnpm install && pnpm build
mkdir -p data/locomo
curl -fsSL "https://raw.githubusercontent.com/snap-research/locomo/main/data/locomo10.json" -o data/locomo/locomo10.json
for v in mastra agentos elizaos mem0; do (cd "vendors/$v" && npm install); done
(cd vendors/agentmemory && npm install)  # agentmemory (rohitg00)
node vendors/run-locomo-vendors.mjs \
  --dataset ./data/locomo/locomo10.json \
  --output ./results/2026-12/locomo-vendor-head2head.json \
  --runs-dir ./results/runs/locomo-head2head \
  --per-category 20 --seed 20261228 \
  --reader gpt-4o-2024-08-06 --disable-fast-reader \
  --embedder text-embedding-3-small \
  --top-k 20 --mastra-message-range 0,1 \
  --strict-judge gpt-4o-2024-08-06 \
  --lenient-judge gpt-4o-mini-2024-07-18 \
  --fpr-probes 50 --concurrency 5 --max-usd 5
```

Pass `--full` to run all `1,986` QA pairs across the `10` conversations. Vendor checkpoints in `--runs-dir` split `evidenceSignature` (ingestion, retrieval, and reader) from `judgeSignature` (`caseTaxonomy`, abstention rubric formatting, and judge models): when only judge routing or judge models change, or when `--rejudge-only` / `--rejudge-from-dir <dir>` is passed, saved `actualOutput` answers and latencies are reused and only cases whose effective judge prompt changed are re-graded.

## Invitation to Upstream Maintainers

These adapters are meant to be fair, transparent, and open to scrutiny. If you maintain **Mem0**, **Mastra**, **Zep / Graphiti**, **ElizaOS**, **Letta**, or another memory system and want to tune retrieval depth, extraction/observer models, search recipes, or add a new adapter, please open a pull request. Every adapter uses documented public APIs with per-case isolation and no vendor-specific prompt handicaps.
