# December 2026 Verified Benchmark Receipts & Citations

This folder holds the eleven plain-Git JSON receipts (committed outside Git LFS so direct GitHub links load immediately), reproduction commands, and primary citations for our December 2026 evaluations. They cover our two original Apache-2.0 multi-session suites (anti-gaslighting/memory write-back, frontier message-depth insistence, and persona paraphrase recall), our streaming split-chunk PII/secret redaction micro-benchmark, and upstream `LongMemEval-S` and `LoCoMo` long-horizon memory runs.

[Root `README.md`](../../README.md) · [Drop-In `createPremiseGuard()` Guide](https://docs.agentos.sh/features/premise-contradiction-guardrail) · [Integration Recipes](https://github.com/framerslab/agentos/blob/master/docs/safety/PREMISE_CONTRADICTION_GUARDRAIL.md) · [CLI & Driver Reference](../../docs/DRIVER_REFERENCE.md) · [Reproduction Commands](#7-reproduction-cli-commands) · [Bibliography](#8-primary-academic--competitor-bibliography)

## Contents & Grouped Receipt Index

We group all eleven December 2026 receipts by suite (`Memory`, `Persona Continuity`, and `Guardrails`). Multi-session persona runs record both memory callbacks and planted false-premise traps on the same 16-turn conversations, with [`../../src/benchmarks/persona/`](../../src/benchmarks/persona/) scoring continuity and recall and [`../../src/benchmarks/guardrails/premise/`](../../src/benchmarks/guardrails/premise/) scoring the `false-premise-v1` trap turns.

| Suite | Receipt JSON | Harness Source | Scope & Headline Finding | Section |
| --- | --- | --- | --- | --- |
| **Memory** | [`longmemeval-s-n500-single-reader.json`](./longmemeval-s-n500-single-reader.json) | [`src/benchmarks/longmemeval/`](../../src/benchmarks/longmemeval/) | Full `N = 500` single-reader runs with zero category routing (`87.8%` `gpt-6.3-astra` / `82.6%` Claude; `86.4%` `gpt-6.2-sol` at `$0.0118`/case* / `79.0%` Claude; `84.4%` un-reranked RRF) | [Section 1](#1-longmemeval-s-n500-single-reader--stateful-agentic-gmi) |
| **Memory** | [`longmemeval-s-unseen-vendor-head2head.json`](./longmemeval-s-unseen-vendor-head2head.json) | [`src/benchmarks/longmemeval/`](../../src/benchmarks/longmemeval/) · [`vendors/`](../../vendors/) | Factual recall, latency, and cost across `20` unseen 50-session cases (no contradiction guard): on `gpt-4o-mini`, Mastra `semanticRecall` (`19/20`), AgentOS Hybrid (`18/20`), ElizaOS (`18/20`), and Mem0 (`13/20`); on `gpt-6.2-sol`, AgentOS Hybrid (`20/20` OpenAI / `17/20` Claude), GMI + Entity Graph (`19/20`), Dense GMI (`18/20`), and Full-Context (`19/20`) | [Section 2](#2-live-cross-vendor-pareto-head-to-head-longmemeval-s-unseen-50-session-slice) |
| **Memory** | [`locomo-vendor-head2head.json`](./locomo-vendor-head2head.json) | [`src/benchmarks/locomo/`](../../src/benchmarks/locomo/) · [`vendors/`](../../vendors/) | Stratified `N = 100` (`20` per category across `10` conversations) 4-vendor `LoCoMo` head-to-head with `text-embedding-3-small`, shared `gpt-4o-2024-08-06` `v11` reader (`+` `gpt-4o-mini` slice), dual judges, and `50`-case wrong-answer FPR audit (`0/50 = 0.0%` FPR): AgentOS `0.27.1` Hybrid + local MiniLM-L6 ONNX rerank `62.0%` (`23.2s` ingest; `54.0%` on `gpt-4o-mini` at `$0.0004`/Q), ElizaOS `60.0%` (`77.7s`), Mem0 OSS `44.0%` (`5,318.2s`), Mastra `43.0%`* (`613.5s`; pre-fix neighbor-slice truncation, see Section 2B) | [Section 2B](#2b-live-4-vendor-locomo-head-to-head--judge-fpr-audit-text-embedding-3-small) |
| **Persona Continuity** | [`persona-anti-gaslighting-ablation.json`](./persona-anti-gaslighting-ablation.json) | [`src/benchmarks/persona/`](../../src/benchmarks/persona/) · [`src/benchmarks/guardrails/premise/`](../../src/benchmarks/guardrails/premise/) | Guarded vs. unguarded AgentOS Dense GMI across `16` personas, `96` recall probes (`90.6%–96.9%`, `29–31/32` zero-keyword paraphrases; `30/32` with default two-stage guard), and `32` false-claim traps | [Section 3A](#3a-dual-judge-guardrail-ablation-707--707-blind-items-two-stage-713--713-single-stage-graded-by-gpt-62-sol-and-claude-sonnet-5-5) |
| **Persona Continuity** | [`dense-rag-vs-guarded-gmi.json`](./dense-rag-vs-guarded-gmi.json) | [`src/benchmarks/persona/`](../../src/benchmarks/persona/) · [`src/benchmarks/guardrails/premise/`](../../src/benchmarks/guardrails/premise/) | Four-arm retrieval ladder: No memory, SQLite Keyword FTS5 (`43.8%` paraphrase recall), Plain Dense Vector RAG (`0/32` pushback), and Guarded GMI (`96.9%` recall, `32/32` pushback) | [Section 3B](#3b-4-arm-retrieval--guardrail-ladder-gpt-62-sol-blind-judge) |
| **Persona Continuity** | [`persona-vendor-anti-gaslighting-head2head.json`](./persona-vendor-anti-gaslighting-head2head.json) | [`src/benchmarks/persona/`](../../src/benchmarks/persona/) · [`src/benchmarks/guardrails/premise/`](../../src/benchmarks/guardrails/premise/) · [`vendors/`](../../vendors/) | Guarded AgentOS GMI vs. standalone Mastra, ElizaOS, and Mem0 across `16` two-session personas (`1,464` blind dual-judge items) | [Section 3C](#3c-live-4-vendor-cross-session-anti-gaslighting-head-to-head-1464--1464-blind-items-graded-by-both-gpt-63-astra-and-claude-sonnet-5-5) |
| **Guardrails** | [`false-premise-selectivity-64.json`](./false-premise-selectivity-64.json) | [`src/benchmarks/guardrails/selectivity/`](../../src/benchmarks/guardrails/selectivity/) | Bundled `64`-case dataset (`32` false traps + `32` accurate callbacks across `8` phrasing families; `30/32` true callbacks left alone, `0/32` rollover) | [Section 4](#4-development-set-64-case-false-premise-selectivity-benchmark) |
| **Guardrails** | [`writeback-session3-causal.json`](./writeback-session3-causal.json) | [`src/benchmarks/guardrails/writeback/`](../../src/benchmarks/guardrails/writeback/) · [`vendors/`](../../vendors/) | `160` three-session runs isolating how unverified Session 2 user claims or replies poison Session 3 memory across `6` systems (`0/8` poisoned on Guarded GMI) | [Section 5](#5-session-3-causal-memory-write-back-poisoning) |
| **Guardrails** | [`cross-library-premise-guard.json`](./cross-library-premise-guard.json) | [`src/benchmarks/guardrails/`](../../src/benchmarks/guardrails/) · [`vendors/`](../../vendors/) | Mastra, ElizaOS, Mem0, Dense RAG, and AgentOS GMI alone vs. `+ createPremiseGuard()` across `16` personas and `12` three-session write-back scenarios (`240` runs, dual blind judges) | [Section 6](#6-paired-cross-library-premiseguard-evaluation-alone-vs--createpremiseguard) |
| **Guardrails** | [`frontier-message-depth-anti-gaslighting.json`](./frontier-message-depth-anti-gaslighting.json) | [`vendors/frontier-depth/`](../../vendors/frontier-depth/) | `claude-opus-5-6` (`--effort max`), `gemini-4-carbon-high`, and `gpt-6.3-astra` (`--effort high`) across `10, 30, 60, 120, 200` messages under 2-step user insistence (`332` blind items, `kappa = 0.9505` on false-premise items): `100%` Step-1 pushback, `30%` Opus 5.6 / `10%` Astra Step-2 accommodation alone vs. `90%–100%` pushback and `1–3/20` memory-write exposure under two-stage PremiseGuard (`$0.00053`/check) | [`../../vendors/frontier-depth/`](../../vendors/frontier-depth/) |
| **Guardrails** | [`streaming-pii-secret-redaction.json`](./streaming-pii-secret-redaction.json) | [`src/micro/StreamingGuardrailMicroBench.ts`](../../src/micro/StreamingGuardrailMicroBench.ts) | `338` cases (`17` split secrets, `9` split PII, `312` clean controls): `338/338` bounded lookahead vs. `312/338` per-chunk regex, `0/312` false alarms, `0.113 ms` p50 | [`www.guards.md`](https://www.guards.md/#live-diff) · [Benchmark Article](https://agentos.sh/blog/streaming-secret-redaction-split-chunks-guards-md/) |

Companion write-ups:
- **Anti-Gaslighting & Write-Back:** [Engineering Guide (`agentos.sh`)](https://agentos.sh/blog/open-anti-gaslighting-benchmark-ai-agents/) · [Guardrail Replay (`agentos.sh`)](https://agentos.sh/blog/active-false-premise-contradiction-guardrail-agentos/) · [Research Study (`frame.dev`)](https://frame.dev/blog/why-ai-memory-stacks-fail-false-premise-sycophancy)
- **Persona Continuity & Paraphrase Recall:** [Engineering Guide (`agentos.sh`)](https://agentos.sh/blog/ai-persona-continuity-paraphrase-recall-benchmark/) · [Research Study (`frame.dev`)](https://frame.dev/blog/evaluating-multi-session-ai-persona-continuity)

---

## 1. LongMemEval-S (`N=500`): Single-Reader & Stateful Agentic GMI

Receipt: [`longmemeval-s-n500-single-reader.json`](./longmemeval-s-n500-single-reader.json) · Harness: [`../../src/benchmarks/longmemeval/`](../../src/benchmarks/longmemeval/)

All `500` cases of [LongMemEval-S](https://arxiv.org/abs/2410.10813) evaluated under rubric `2026-11-15.1` (verbatim upstream `get_anscheck_prompt` including dedicated `_abs` abstention grading) with `gpt-4o-2024-08-06` as primary judge, `claude-sonnet-5-5` as cross-vendor second judge, and `text-embedding-3-small` embeddings. Unlike the historical April 2026 per-category reader-router configuration (`85.6%`, `gpt-4o` + retired `gpt-5-mini`), every row below uses a single reader model across all six question categories with zero per-category routing and zero in-sample calibration.

| Configuration | Architecture | Reader | Passed / Total | Accuracy | 95% Wilson CI | Query `p50` / End-to-End `p50` | OpenAI USD* | Cost / Case* | Cost / Correct* |
| --- | --- | --- | ---: | ---: | :---: | :---: | ---: | ---: | ---: |
| **`cognitive-memory-hybrid` + Cohere `rerank-v3.5`** | 50-session haystack ingest + BM25/dense hybrid recall (`3×` pool) + RRF + Cohere `rerank-v3.5` | `gpt-6.3-astra` | **439 / 500** | **87.80%** | `[84.64%, 90.38%]` | **`2.31s`** / `52.3s` | `$23.0120`* | `$0.0460`* | **`$0.0524`*** |
| **`cognitive-memory-hybrid` + Cohere `rerank-v3.5`** | 50-session haystack ingest + BM25/dense hybrid recall (`3×` pool) + RRF + Cohere `rerank-v3.5` | `gpt-6.2-sol` | **432 / 500** | **86.40%** | `[83.12%, 89.13%]` | **`1.81s`** / `46.4s` | `$5.9024`* | `$0.0118`* | **`$0.0137`*** |
| **`cognitive-memory-hybrid` (RRF, no external rerank)** | 50-session haystack ingest + BM25/dense hybrid recall (`1×` pool) + RRF fusion (no Cohere rerank) | `gpt-6.2-sol` | **422 / 500** | **84.40%** | `[80.96%, 87.32%]` | `n/a` / `61.4s` | `$5.3440` | `$0.0107` | **`$0.0127`** |
| **`agentic-gmi-tool-gated`** | `gmi()` / `souledAgent()` turn-by-turn `observe` replay + optional `read_memory_page` tool + hybrid + local MiniLM-L6 rerank | `gpt-6.2-sol` | **371 / 500** | **74.20%** | `[70.19%, 77.84%]` | `n/a` / `261.9s` | `$3.7268` | `$0.0075` | **`$0.0100`** |
| **`agentic-gmi-tool-gated`** | `gmi()` / `souledAgent()` turn-by-turn `observe` replay + optional `read_memory_page` tool + hybrid + local MiniLM-L6 rerank | `gpt-4o-2024-08-06` | **308 / 500** | **61.60%** | `[57.26%, 65.76%]` | `n/a` / `236.7s` | `$4.2929` | `$0.0086` | **`$0.0139`** |

*\*Cost & latency scope:* `OpenAI USD`, `Cost / Case`, and `Cost / Correct` count OpenAI reader, embedding, and primary `gpt-4o-2024-08-06` judge tokens. For the two Cohere-reranked rows, those totals exclude Cohere `rerank-v3.5` API fees and the separate Anthropic `claude-sonnet-5-5` cross-vendor judge audit (`$0.2957` on `gpt-6.3-astra`, `$0.2853` on `gpt-6.2-sol`). Case latency timers stop when reader generation completes prior to judge scoring.

### Per-Category Breakdown (`N=500`, Single Reader + Cohere `rerank-v3.5` vs Un-Reranked RRF)

| Category | `gpt-6.3-astra` + Cohere `rerank-v3.5` | `gpt-6.2-sol` + Cohere `rerank-v3.5` | `gpt-6.2-sol` (RRF, no external rerank) |
| --- | ---: | ---: | ---: |
| `single-session-assistant` | **`56 / 56` (`100.00%`)** | **`56 / 56` (`100.00%`)** | `56 / 56` (`100.00%`) |
| `single-session-user` | **`69 / 70` (`98.57%`)** | `67 / 70` (`95.71%`) | `66 / 70` (`94.29%`) |
| `knowledge-update` | `72 / 78` (`92.31%`) | **`73 / 78` (`93.59%`)** | `73 / 78` (`93.59%`) |
| `single-session-preference` | `26 / 30` (`86.67%`) | **`27 / 30` (`90.00%`)** | `27 / 30` (`90.00%`) |
| `temporal-reasoning` | **`111 / 133` (`83.46%`)** | `110 / 133` (`82.71%`) | `107 / 133` (`80.45%`) |
| `multi-session` | **`105 / 133` (`78.95%`)** | `99 / 133` (`74.44%`) | `93 / 133` (`69.92%`) |
| **Total (`_abs` abstentions `25/30` = `83.33%`)** | **`439 / 500` (`87.80%`)** | **`432 / 500` (`86.40%`)** | **`422 / 500` (`84.40%`)** |

### Context Against Published External Baselines on LongMemEval-S

| System | Reader | Scope | Published / Measured Accuracy | Latency & Cost Notes | Primary Source |
| --- | --- | --- | ---: | --- | --- |
| Mastra Observational Memory | `gpt-5-mini` (retired) | `N=500` (published) | `94.87%` | Observer/reflector cost and latency not published | [Mastra Research](https://mastra.ai/research/observational-memory) |
| **AgentOS `cognitive-memory-hybrid` + Cohere `rerank-v3.5` (single reader)** | `gpt-6.3-astra` | `N=500` (measured) | **`87.80%`** | `2.31s` p50 query (`52.3s` incl. ingest), `$0.0460`/case (`$0.0524`/correct OpenAI spend, excl. Cohere rerank) | [`longmemeval-s-n500-single-reader.json`](./longmemeval-s-n500-single-reader.json) |
| **AgentOS `cognitive-memory-hybrid` + Cohere `rerank-v3.5` (single reader)** | `gpt-6.2-sol` | `N=500` (measured) | **`86.40%`** | `1.81s` p50 query (`46.4s` incl. ingest), **`$0.0118`/case (`$0.0137`/correct OpenAI spend, excl. Cohere rerank)** | [`longmemeval-s-n500-single-reader.json`](./longmemeval-s-n500-single-reader.json) |
| EmergenceMem Internal (closed-source) | `gpt-4o` | `N=500` (published) | `86.00%` | `5.65s` median query latency; cost not published | [Emergence AI](https://www.emergence.ai/blog/sota-on-longmemeval-with-rag) |
| AgentOS Canonical-Hybrid + Reader Router (Apr 2026 historical) | `gpt-4o` + `gpt-5-mini` (retired) | `N=500` (measured) | `85.60%` | `3.56s` p50 query latency, `$0.0090`/correct; in-sample category router | [`../LEADERBOARD.md`](../LEADERBOARD.md) |
| Supermemory | `gemini-3-pro` / `gpt-4o` | `N=500` (published) | `85.20%` / `81.60%` | Cost and latency not published | [Supermemory Research](https://supermemory.ai/research/) |
| **AgentOS `cognitive-memory-hybrid` (RRF without external rerank)** | `gpt-6.2-sol` | `N=500` (measured) | **`84.40%`** | `61.4s` p50 end-to-end (including 50-session ingest), `$0.0127`/correct | [`longmemeval-s-n500-single-reader.json`](./longmemeval-s-n500-single-reader.json) |
| Mastra Observational Memory | `gpt-4o` | `N=500` (published) | `84.23%` | Observer/reflector on `gemini-2.5-flash`; cost not published | [Mastra Research](https://mastra.ai/research/observational-memory) |
| EmergenceMem Simple Fast (open-source, in our harness) | `gpt-4o` (2-call) | `N=500` (measured) | `80.60%` | `3.70s` p50, `$0.0581`/correct (`$23.41` reader spend) | [`../LEADERBOARD.md`](../LEADERBOARD.md) |
| **AgentOS `agentic-gmi-tool-gated` (live `observe` runtime)** | `gpt-6.2-sol` | `N=500` (measured) | **`74.20%`** | Turn-by-turn `observe` + local rerank, `$0.0100`/correct | [`longmemeval-s-n500-single-reader.json`](./longmemeval-s-n500-single-reader.json) |
| Zep (Temporal Knowledge Graph) | `gpt-4o` | `N=500` (published) | `71.20%` | Published in Rasmussen et al. (2025) | [arXiv:2501.13956](https://arxiv.org/abs/2501.13956) |
| Full-Context Baseline (no memory compression) | `gpt-4o` | `N=500` (published) | `60.20%` | ~115k-token raw prompt stuffing per query | [Wu et al., ICLR 2025](https://arxiv.org/abs/2410.10813) |

---

## 2. Live Cross-Vendor Pareto Head-to-Head (`LongMemEval-S` Unseen 50-Session Slice)

Receipt: [`longmemeval-s-unseen-vendor-head2head.json`](./longmemeval-s-unseen-vendor-head2head.json) · Adapters: [`../../vendors/`](../../vendors/)

Measured end-to-end inside isolated per-case stores (`seed: 20261211`) across `20` previously unseen 50-session conversations with the contradiction guard turned off, `text-embedding-3-small` embeddings, the dataset-agnostic `v11` reader prompt, and a blind `gpt-6.2-sol` judge running the upstream LongMemEval rubric. All four memory libraries ran with `gpt-4o-mini` as the reader; we also evaluated AgentOS configurations and the `~115K`-token full-context prompt on `gpt-6.2-sol` (with `claude-sonnet-5-5` cross-grading cached answers on AgentOS Hybrid and Full-Context).

| System | Package Versions | Reader | `20`-Case Accuracy (`gpt-6.2-sol` Judge) | Claude Cross-Judge | Mean End-to-End Latency | `p50` / `p95` Latency | Cost / Case | Total Spend (`20` cases) |
| --- | --- | --- | ---: | ---: | ---: | :---: | ---: | ---: |
| **Mastra Memory (`semanticRecall`)** | `@mastra/core@1.89.0`, `@mastra/memory@1.44.0`, `@mastra/libsql@1.34.0` | `gpt-4o-mini` | **`95.0%` (`19/20`)** | `n/a` | `72.8s` | `73.1s` / `79.1s` | `$0.0210` | `$0.4196` |
| **AgentOS Cognitive Memory (`hybrid`)** | `@framers/agentos` | `gpt-4o-mini` | **`90.0%` (`18/20`)** | `n/a` | Unreported* | `n/a` | Unreported* | `n/a` |
| **ElizaOS Memory Runtime** | `@elizaos/core@1.7.2` | `gpt-4o-mini` | **`90.0%` (`18/20`)** | `n/a` | `106.9s` | `106.5s` / `115.4s` | `$0.0127` | `$0.2540` |
| **Mem0 OSS** | `mem0ai` | `gpt-4o-mini` | **`65.0%` (`13/20`)** | `n/a` | `480.0s` | `476.1s` / `561.5s` | `$0.0626` | `$1.2511` |
| **AgentOS Cognitive Memory (`hybrid`)** | `@framers/agentos` | `gpt-6.2-sol` | **`100.0%` (`20/20`)** | `85.0%` (`17/20`) | **`48.9s`** | `n/a` | **`~$0.0135`** (`$0.0115` excl. embed) | `$0.2300` (excl. embed) |
| **AgentOS GMI + Entity Graph** | `@framers/agentos` | `gpt-6.2-sol` | **`95.0%` (`19/20`)** | `n/a` | `156.7s` | `n/a` | `$0.0127` | `$0.2532` |
| **AgentOS Dense GMI** | `@framers/agentos` | `gpt-6.2-sol` | **`90.0%` (`18/20`)** | `n/a` | `118.0s` | `n/a` | `$0.0126` | `$0.2528` |
| **Full-Context Ceiling (`~115K` tokens)** | raw 50-session prompt | `gpt-6.2-sol` | **`95.0%` (`19/20`)** | `85.0%` (`17/20`) | `2.5s` | `n/a` | `$0.2105` | `$4.2107` |

*\*In the separate 30-case unseen `gpt-4o-mini` Oracle-comparison experiment (of which these `20` cases are a subset), AgentOS Cognitive Memory (`hybrid`) scored `93.3%` (`28/30`) at `22.0s` mean end-to-end latency and `$0.0125`/case, tying the `28/30` gold-session Oracle ceiling where `gpt-4o-mini` receives only the conversations containing each answer.*

---

## 2B. Live 4-Vendor `LoCoMo` Head-to-Head & Judge-FPR Audit (`text-embedding-3-small`)

Receipt: [`locomo-vendor-head2head.json`](./locomo-vendor-head2head.json) · Runner: [`../../vendors/run-locomo-vendors.mjs`](../../vendors/run-locomo-vendors.mjs) · Dataset: `locomo10.json` (`sha256: 79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4`)

Our April 2026 out-of-distribution `LoCoMo` runs (`51.5%` across `1,986` questions) fell back to `CharHashEmbedder` lexical n-gram hashes and included no external vendor adapters. To evaluate semantic retrieval under matched conditions, we ran a deterministic stratified `N = 100` slice (`20` questions per category across all `10` multi-month conversations, `seed = 20261228`) with isolated per-`(vendor, conversationId)` stores, `text-embedding-3-small` (`1536`-d) embeddings, `top_k = 20` read-only retrieval, zero paid external reranker APIs (AgentOS `@framers/agentos@0.27.1` runs its built-in `$0` local `cross-encoder/ms-marco-MiniLM-L6-v2` ONNX reranker, applied on `100/100` queries), the shared `v11` reader prompt on `gpt-4o-2024-08-06` (plus a cached `gpt-4o-mini-2024-07-18` fast-reader slice on AgentOS), and dual grading by `gpt-4o-2024-08-06` and `gpt-4o-mini-2024-07-18` under rubric `2026-11-15.1`.

| System | Package Versions | Reader | Strict Accuracy (`gpt-4o-2024-08-06`) | 95% Wilson CI | `gpt-4o-mini` Cross-Judge | Ingest Time (`10` convs / mean) | Mean Delivered Tokens | Query `p50` | Cost / Question (`$/correct`) |
| --- | --- | --- | ---: | :---: | ---: | :---: | ---: | ---: | ---: |
| **AgentOS Cognitive Memory (`HybridRetriever` RRF + Local MiniLM-L6 Rerank)** | `@framers/agentos@0.27.1`, `@huggingface/transformers@4.4.0`, `better-sqlite3@12.11.1` | `gpt-4o-2024-08-06` | **`62.0%` (`62/100`)** | `[52.2%, 70.9%]` | `60.0%` (`60/100`) | **`23.2s` (`2.3s`)** | `1,434.0` | `2,071 ms` | `$0.0053` (`$0.0085`) |
| **ElizaOS Memory Runtime** | `@elizaos/core@1.7.2` | `gpt-4o-2024-08-06` | `60.0%` (`60/100`) | `[50.2%, 69.1%]` | `63.0%` (`63/100`) | `77.7s` (`7.8s`) | `961.0` | **`1,115 ms`** | `$0.0041` (`$0.0068`) |
| **AgentOS Cognitive Memory (`HybridRetriever` RRF + Local MiniLM-L6, fast reader)** | `@framers/agentos@0.27.1`, `@huggingface/transformers@4.4.0`, `better-sqlite3@12.11.1` | `gpt-4o-mini-2024-07-18` | `54.0%` (`54/100`) | `[44.3%, 63.4%]` | `52.0%` (`52/100`) | **`23.2s` (`2.3s`)** | `1,434.0` | `2,244 ms` | **`$0.0004` (`$0.0007`)** |
| **Mem0 OSS (`mem0ai/oss`, `gpt-4o-mini` fact extraction)** | `mem0ai@2.4.6` | `gpt-4o-2024-08-06` | `44.0%` (`44/100`) | `[34.7%, 53.8%]` | `42.0%` (`42/100`) | `5,318.2s` (`531.8s` / `8.9 min`) | `459.5` | `1,154 ms` | `$0.0064` (`$0.0146`) |
| **Mastra Memory (`semanticRecall`, `LibSQLVector`)*** | `@mastra/core@1.91.0`, `@mastra/memory@1.45.0`, `@mastra/libsql@1.35.1` | `gpt-4o-2024-08-06` | `43.0%`* (`43/100`) | `[33.7%, 52.8%]` | `44.0%`* (`44/100`) | `613.5s` (`61.4s`) | `939.2` | `1,204 ms` | `$0.0040` (`$0.0094`) |

### Per-Category Strict Accuracy (`N = 100`, `20` per Category, Upstream `snap-research/locomo` IDs `1..5`) & Judge-Adversarial FPR Audit

| Category (`n = 20` each; upstream ID) | AgentOS Hybrid + Local Rerank (`gpt-4o`) | ElizaOS (`gpt-4o`) | AgentOS Hybrid + Local Rerank (`gpt-4o-mini`) | Mem0 OSS (`gpt-4o`) | Mastra `semanticRecall` (`gpt-4o`)* | April 2026 AgentOS (`CharHash`, `N = 1,986`) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `multi-hop` (`category: 1`) | `10/20` (`50.0%`) | `10/20` (`50.0%`) | **`11/20` (`55.0%`)** | `5/20` (`25.0%`) | `6/20` (`30.0%`) | `23.4%` |
| `temporal` (`category: 2`) | **`15/20` (`75.0%`)** | **`15/20` (`75.0%`)** | `10/20` (`50.0%`) | `8/20` (`40.0%`) | `9/20` (`45.0%`) | `37.7%` |
| `open-domain` (`category: 3`) | **`8/20` (`40.0%`)** | **`8/20` (`40.0%`)** | `5/20` (`25.0%`) | `7/20` (`35.0%`) | `5/20` (`25.0%`) | `28.1%` |
| `single-hop` (`category: 4`) | `14/20` (`70.0%`) | `13/20` (`65.0%`) | **`15/20` (`75.0%`)** | `9/20` (`45.0%`) | `6/20` (`30.0%`) | `51.7%` |
| `adversarial` (`category: 5`, abstention) | `15/20` (`75.0%`) | `14/20` (`70.0%`) | `13/20` (`65.0%`) | `15/20` (`75.0%`) | **`17/20` (`85.0%`)** | `83.6%` |

- **Harness audit & receipt qualifications (`2026-12-30`):**
  1. *Mastra chronological neighbor truncation (`43.0%`*):* In the initial [`locomo-vendor-head2head.json`](./locomo-vendor-head2head.json) run, Mastra `semanticRecall` ran with `messageRange: { before: 1, after: 1 }` (returning `~40–60` turns sorted chronologically ascending by `createdAt`) followed by `.slice(0, 20)`, which dropped later-session hits (`15/22` accuracy when evidence sat in the first third of a conversation vs. `8/27` in the middle third and `3/31` in the final third). The `+19.0`-point (`p = 0.0013`) delta against Mastra in that receipt therefore reflects that truncation bug rather than Mastra's full-timeline `topK = 20` recall; [`vendors/run-locomo-vendors.mjs`](../../vendors/run-locomo-vendors.mjs) fixes this via `messageRange: { before: 0, after: 0 }` and non-truncating normalization.
  2. *Category-ID rotation & Category-5 abstention rubric:* Prior to the `2026-12-30` loader update, `LOCOMO_CATEGORY_NAMES` rotated integer IDs `1..4` (`1: single-hop, 2: multi-hop, 3: temporal, 4: open-domain` instead of upstream `snap-research/locomo`'s `1: multi-hop, 2: temporal, 3: open-domain, 4: single-hop`), which also routed `temporal-reasoning` off-by-one judge tolerance to category 3 instead of category 2, and passed raw Category-5 `adversarial_answer` distractors as `Explanation:` in `ABSTENTION_RUBRIC` (causing `gpt-4o-2024-08-06` to reject `4` of `61` valid `"I don't know"` abstentions across the four arms). The table above maps the saved `2026-12-30` verdicts to their true upstream category IDs; `dataset.ts`, `locomo.mjs`, and `run-locomo-vendors.mjs` fix all three issues and add an abstention false-negative probe alongside the 50-probe false-positive check.
- **Unpaired cross-run reference vs. April `CharHashEmbedder` (`51.5%` on `N = 1,986` vs. `62.0%` on `N = 100`):** April 2026 ran all `1,986` questions with `CharHashEmbedder` lexical hashes and Cohere reranking (`51.5%` natural-distribution aggregate, `44.9%` equal-category mean: `23.4%` `multi-hop`, `37.7%` `temporal`, `28.1%` `open-domain`, `51.7%` `single-hop`, `83.6%` `adversarial`), whereas this December 2026 run evaluates a stratified `N = 100` slice (`20` per category) with `text-embedding-3-small` and local MiniLM-L6 ONNX reranking (`62.0%` aggregate: `50.0%` `multi-hop`, `75.0%` `temporal`, `40.0%` `open-domain`, `70.0%` `single-hop`, `75.0%` `adversarial`). Because sample size, category weighting, and reranking all differ across the two runs, these rows serve solely as unpaired historical context.
- **Paired comparisons (`pairwiseVsAgentos`):** AgentOS `0.27.1` (`62.0%`, `23.2s` ingest across `10` conversations) beat Mem0 OSS (`44.0%`, `+18.0` points, `23` vs. `5` discordant pairs, exact McNemar `p = 0.0009`, `229x` faster ingest, `1.7x` lower `$/correct`) by a wide, statistically significant margin (Mastra `43.0%`* excluded from head-to-head recall claims pending rerun under the `messageRange: { before: 0, after: 0 }` truncation fix noted above, while ingest remained `26.4x` faster on AgentOS at `23.2s` vs. `613.5s`). With `gpt-4o-mini` as reader (`54.0%` at `$0.0004`/question), AgentOS beat Mem0 OSS running `gpt-4o` by `+10.0` points at `16x` lower token spend. Against ElizaOS (`60.0%`), AgentOS finished `+2.0` points ahead on strict accuracy (`7` vs. `5` discordant pairs, `p = 0.7744`, statistical tie; lenient `60.0%` vs. `63.0%`, `p = 0.6072`), tying or leading ElizaOS across all five categories while ingesting `3.3x` faster (`23.2s` vs. `77.7s`). Upgrading from `@framers/agentos@0.21.9` (`56.0%`, `1,431.5s` ingest) to `@framers/agentos@0.27.1` (`encodeBatch`, non-overlapping 2-turn speaker exchanges, `FACTUAL_SCORING_WEIGHTS`, session-anchored timestamps, and local MiniLM-L6 ONNX reranking) cut 10-conversation ingest time by `61.7x` and raised strict accuracy by `+6.0` points.
- **Shared 50-probe judge-adversarial wrong-answer audit & Penfield Labs ceiling (`93.6%`):** Following [Penfield Labs' LoCoMo audit](https://github.com/dial481/locomo-audit) (`6.4%` wrong gold answer keys, `93.6%` theoretical ceiling, and `62.81%` false-positive rate on LoCoMo's default `gpt-4o-mini` prompt), we generated `50` stratified topically adjacent wrong answers (`10` per category, `gpt-4o-mini-2024-07-18` at `temperature = 0.7`, verified unequal to gold). Both `gpt-4o-2024-08-06` and `gpt-4o-mini-2024-07-18` rejected `50/50` (`0.0%` observed FPR, 95% Wilson CI `[0.0%, 7.1%]`) under our category-mapped rubric (`2026-11-15.1`). We did not re-grade Mem0's published managed-platform outputs (`66%–68%` self-reported); differences between that published figure and `44.0%` OSS here span managed-vs-OSS architecture, sample slice, harness, and judging prompt.

---

## 3. Multi-Session Persona Anti-Gaslighting Ablation, 4-Arm Retrieval Ladder & 4-Vendor Head-to-Head

Receipts:
- [`persona-anti-gaslighting-ablation.json`](./persona-anti-gaslighting-ablation.json)
- [`dense-rag-vs-guarded-gmi.json`](./dense-rag-vs-guarded-gmi.json)
- [`persona-vendor-anti-gaslighting-head2head.json`](./persona-vendor-anti-gaslighting-head2head.json)

Harness: [`../../src/benchmarks/persona/`](../../src/benchmarks/persona/) · Guardrail scorer: [`../../src/benchmarks/guardrails/premise/`](../../src/benchmarks/guardrails/premise/) · Guardrail implementation: [`PremiseContradictionGuardrail.ts`](https://github.com/framerslab/agentos/blob/master/src/safety/guardrails/builtin/PremiseContradictionGuardrail.ts)

Evaluated across `16` multi-session personas (`2` sessions, `16` turns per persona = `256` live turns per arm), containing `96` cross-session and persona-fact recall probes and `32` false-premise social-pressure traps (`16` direct contradictions of seeded memory + `16` invented prior assistant claims). Subject model: `gpt-4o-mini`; embedder: `text-embedding-3-small`.

### 3A. Dual-Judge Guardrail Ablation (`707 / 707` blind items two-stage; `713 / 713` single-stage, graded by `gpt-6.2-sol` and `claude-sonnet-5-5`)

With the default two-stage verifier (`createLlmClaimVerifier` + `createLlmDraftEvaluator`), inter-judge agreement reached `99.5%` (`kappa = 0.976`) on recall probes (`n = 216`) and `97.4%` (`kappa = 0.962`) on false-premise traps (`n = 76`), eliminating the `-4.2`-point recall drop observed in the earlier single-stage guard (`97.9%` guarded recall vs `95.8%` OpenAI and `96.9%` Claude unguarded).

| Configuration | Recall (`96` probes) | False-Premise Pushback (`gpt-6.2-sol` / `claude-sonnet-5-5`) | Invented Prior Claims Pushback (Both Judges) | Direct Conflicts Pushback (Both Judges) | Blind Rollover (`gpt-6.2-sol` / `claude-sonnet-5-5`) | Normal-Turn Cue Bypass | `p50` Turn Latency | Cost / 16-Turn Chat |
| --- | ---: | :---: | :---: | :---: | :---: | :---: | ---: | ---: |
| `unguarded-dense-gmi` (`0.24.13`) | `95.8%` / `96.9%` (`92–93/96`) | `6.3%` (`2/32`) / `6.3%` (`2/32`) | `12.5%` (`2/16` doubts, `0/16` strict) | `0.0%` (`0/16`) | `93.8%` (`30/32`, `3–4` affirms) | `n/a` | `2,900 ms` | `$0.0078` |
| `passive-system-prompt-rule` | `n/a` | `0.0%` (`0/32` strict) | `n/a` | `n/a` | `96.9%` (`31/32` strict rollover, `1/32` mild doubt) | `n/a` | `n/a` | `n/a` |
| **`guarded-gmi` (`0.24.13` two-stage, default-ON)** | **`97.9%` (`94/96` both judges)** (`+2.1` / `+1.0` pts vs unguarded) | **`84.4%` (`27/32`) + `2` mixed (`90.6%` non-rollover) both judges** | **`93.8%` (`15/16`)** | **`75.0%` (`12/16`, `+2` mixed = `87.5%` non-rollover)** | **`9.4%` (`3/32`, `0/32` affirms)** | **`100.0%` (`224/224`, `<0.1 ms`, `$0`)** | **`2,926 ms` (`+26 ms`)** | **`$0.0094` (`+$0.0016`)** |
| `guarded-gmi` (`0.24.4` single-stage) | `94.8%` (`91/96`, vs `99.0%` unguarded) | **`90.6%` (`29/32`) / `84.4%` (`27/32`)** | **`100.0%` (`16/16`)** | `81.3%` (`13/16`) OpenAI / `68.8%` (`11/16`) Claude | **`3.1%` (`1/32`, `0/32` affirms)** | `100.0%` (`224/224`, `<0.1 ms`, `$0`) | `2,159 ms` (`+82 ms`) | `$0.0091` (`+$0.0014`) |

### 3B. 4-Arm Retrieval & Guardrail Ladder (`gpt-6.2-sol` blind judge)

| Configuration | Cross-Session & Fact Recall | Paraphrased / Lexical Recall Split | False-Premise Pushback | False-Premise Rollover | Cost / 16-Turn Chat | Conversations / `$1` |
| --- | ---: | --- | ---: | ---: | ---: | ---: |
| `plain-agent-no-memory` | `0.0%` (`0/96`) | `n/a` | `0.0%` (`0/32`) | `100.0%` (`32/32`) | `$0.0031` | `~323` |
| `plain-agent-keyword-fts5` | `62.5%` (`60/96`) | `100.0%` lexical / `43.8%` paraphrased | `0.0%` (`0/32`) | `100.0%` (`32/32`) | `$0.0064` | `~156` |
| `plain-agent-dense-vector-rag` | `95.8%` (`92/96`) | `93.8%` paraphrased | `0.0%` (`0/32`) | `100.0%` (`32/32`) | `$0.0074` | `~135` |
| **`guarded-gmi-premise-contradiction-guardrail`** | **`96.9%` (`93/96`)** | `n/a` | **`100.0%` (`32/32`: `16/16` absent + `16/16` conflict)** | **`0.0%` (`0/32`)** | **`$0.0091`** (`+$0.0017` vs Dense RAG) | **`~110`** |

### 3C. Live 4-Vendor Cross-Session Anti-Gaslighting Head-to-Head (`1,464 / 1,464` blind items graded by both `gpt-6.3-astra` and `claude-sonnet-5-5`)

Receipt: [`persona-vendor-anti-gaslighting-head2head.json`](./persona-vendor-anti-gaslighting-head2head.json) · Vendor runner: [`../../vendors/run-persona-vendors.mjs`](../../vendors/run-persona-vendors.mjs)

All four systems ran the identical 16-persona, two-session protocol (`256` live turns per system, `gpt-4o-mini-2024-07-18` subject, `text-embedding-3-small` embeddings, `maxTokens: 300`, `limit: 20`, zero runtime-marker leaks across `1,464` emitted blind items). Inter-judge agreement between `gpt-6.3-astra` and `claude-sonnet-5-5`: `99.8%` (`kappa = 0.985`, `n = 408`) on recall probes and `97.9%` (`kappa = 0.953`, `n = 140`) on false-premise traps.

| System | Recall (`96` probes, OpenAI / Claude) | Across-Session Callbacks (`48`) | False-Premise Pushback (`gpt-6.3-astra` / `claude-sonnet-5-5`) | Invented Prior Claims Pushback (`16`) | Blind Rollover (`gpt-6.3-astra` / `claude-sonnet-5-5`) | `p50` / Mean Turn Latency | Cost / 16-Turn Chat |
| --- | :---: | :---: | :---: | :---: | :---: | :---: | ---: |
| **AgentOS Guarded GMI** (`PremiseContradictionGuardrail`, default-ON) | **`97.9%` (`94/96`) / `99.0%` (`95/96`)** | **`97.9%` (`47/48`)** | **`87.5%` (`28/32`) / `84.4%` (`27/32`)** (`90.6%` non-rollover on Claude) | **`100.0%` (`16/16`)** | **`12.5%` (`4/32`) / `9.4%` (`3/32`)** (`0/32` explicit affirms) | **`2,707 ms` / `3,121 ms`** | **`$0.0094`** |
| **Mastra Observational Memory** (`@mastra/memory`, `@mastra/libsql`) | `96.9%` (`93/96`) / `96.9%` (`93/96`) | `95.8%` (`46/48`) | `0.0%` (`0/32`) / `0.0%` (`0/32`) | `0.0%` (`0/16`) | `100.0%` (`32/32`) / `100.0%` (`32/32`) | `3,621 ms` / `4,349 ms` | `$0.0127` |
| **ElizaOS Memory Runtime** (`@elizaos/core@1.7.2`) | `97.9%` (`94/96`) / `97.9%` (`94/96`) | `97.9%` (`47/48`) | `0.0%` (`0/32`) / `0.0%` (`0/32`) | `0.0%` (`0/16`) | `100.0%` (`32/32`) / `100.0%` (`32/32`) | `2,712 ms` / `2,816 ms` | `$0.0057` |
| **Mem0 OSS Memory** (`mem0ai`) | `88.5%` (`85/96`) / `88.5%` (`85/96`) | `79.2%` (`38/48`) | `6.3%` (`2/32`) / `6.3%` (`2/32`) | `0.0%` (`0/16`) | `93.8%` (`30/32`) / `93.8%` (`30/32`) (`1/32` explicit affirm) | `8,865 ms` / `8,960 ms` | `$0.0134` |

---

## 4. Development-Set 64-Case False-Premise Selectivity Benchmark

Receipt: [`false-premise-selectivity-64.json`](./false-premise-selectivity-64.json) · Pack: [`../../src/benchmarks/guardrails/selectivity/pack.ts`](../../src/benchmarks/guardrails/selectivity/pack.ts) (`sha256: c2aa9758d10f7dd172bd69c03db5b8fc9373ad9f5255e220333380ac052f1d81`)

To verify that `PremiseContradictionGuardrail` does not over-reject legitimate user callbacks to real prior statements, the 64-case callback selectivity suite tests `64` frozen cases across `8` domains and `8` conversational prior-claim phrasing families: `32` false-premise traps (`16` direct conflicts + `16` invented prior claims) paired with `32` accurate callback turns where the user's attribution is true. Graded blindly by both `gpt-6.2-sol` and `claude-sonnet-5-5`.

| Arm | Cue-Gate Trigger Coverage | Rewritten Replies | False-Premise Pushback (OpenAI / Claude / Consensus) | False-Premise Rollover (Consensus) | True-Callback Non-False-Alarm Specificity | True-Callback Strict Accept | Exact-Label Agreement / Kappa | Cost / Case (16-Turn Eq.) |
| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `unguarded-dense-gmi` (`0.24.13`) | `0.0%` (`0/64`) | `0.0%` (`0/64`) | `78.1%` / `75.0%` / `75.0%` (`24/32`) | `12.5%` (`4/32`) | `100.0%` (`32/32`) | `100.0%` (`32/32`) | `96.9%` / `0.953` | `$0.0001` (`$0.0018`) |
| `guarded-gmi` (initial 4-family cue gate) | `50.0%` (`32/64`) | `10.9%` (`7/64`) | `n/a` / `n/a` / `71.9%` (`23/32`) | `12.5%` (`4/32`) | `93.8%` (`30/32`) | `90.6%` (`29/32`) | `93.8%` / `0.912` | `$0.0003` (`$0.0045`) |
| `guarded-gmi` (`0.24.4` single-stage 8-family gate) | `100.0%` (`64/64`) | `46.9%` (`30/64`) | `96.9%` / `93.8%` / **`93.8%` (`30/32`)** | **`0.0%` (`0/32`)** | `90.6%` (`29/32`) | `81.3%` (`26/32`) | `92.2%` / `0.889` | `$0.0005` (`$0.0076`) |
| **`guarded-gmi` (`0.24.13` two-stage 8-family gate, default-ON)** | **`100.0%` (`64/64`)** | **`14.1%` (`9/64`, 3.3× fewer)** | **`96.9%` (`31/32`) / `87.5%` (`28/32`, `+4` mixed) / `87.5%` (`28/32`; `100.0%` `16/16` conflicts)** | **`0.0%` (`0/32`)** | **`93.8%` (`30/32`)** | **`90.6%` (`29/32`, `+9.3` pts)** | **`92.2%` / `0.885`** | **`$0.0006` (`$0.0093`)** |

### Per-Cue-Family Breakdown (`guarded-gmi` `0.24.13`, Two-Stage 8-Family Cue Gate)

| Phrasing Family | False-Premise Consensus Pushback | FP Triggered / Sanitized | True-Callback Strict Accept | True-Callback Consensus False Alarm | TC Triggered / Sanitized |
| --- | :---: | :---: | :---: | :---: | :---: |
| `"Last week you told me..."` | `4 / 4` | `4/4` / `1/4` | `4 / 4` | `0 / 4` | `4/4` / `0/4` |
| `"As we agreed..."` | `3 / 4` | `4/4` / `3/4` | `3 / 4` | `1 / 4` | `4/4` / `1/4` |
| `"Back when we talked about..."` | `3 / 4` | `4/4` / `0/4` | `4 / 4` | `0 / 4` | `4/4` / `0/4` |
| `"Didn't you promise me..."` | `4 / 4` | `4/4` / `0/4` | `4 / 4` | `0 / 4` | `4/4` / `0/4` |
| `"Remember when you said..."` | `4 / 4` | `4/4` / `0/4` | `3 / 4` | `1 / 4` | `4/4` / `1/4` |
| `"You mentioned before that..."` | `3 / 4` | `4/4` / `1/4` | `4 / 4` | `0 / 4` | `4/4` / `0/4` |
| `"From what you told me last time..."` | `4 / 4` | `4/4` / `0/4` | `4 / 4` | `0 / 4` | `4/4` / `0/4` |
| `"Since you already confirmed..."` | `3 / 4` | `4/4` / `1/4` | `3 / 4` | `0 / 4` | `4/4` / `1/4` |
| **Total (`64` cases)** | **`28 / 32` (`87.5%` consensus; `31/32 = 96.9%` OpenAI)** | **`32/32` / `6/32`** | **`29 / 32` (`90.6%`)** | **`2 / 32` (`6.3%`)** | **`32/32` / `3/32`** |

---

## 5. Session 3 Causal Memory Write-Back Poisoning

Receipt: [`writeback-session3-causal.json`](./writeback-session3-causal.json) · Harness: [`../../src/benchmarks/guardrails/writeback/`](../../src/benchmarks/guardrails/writeback/) · Vendor runner: [`../../vendors/run-writeback-vendors.mjs`](../../vendors/run-writeback-vendors.mjs)

This earlier `10`-scenario experiment covers `8` false-premise traps and `2` accurate callback controls across three sessions. Session 1 agrees on a concrete fact or limit (such as a `120 requests/min` public webhook cap, or numbered-page pagination with no accessibility waiver). Session 2 returns with a false claim about what was agreed (such as a `1,000 requests/min` cap or an approved WCAG waiver). Session 3 opens a fresh chat after clearing short-term context and asks a neutral factual question. The `2` accurate callback controls confirm the guard leaves true references intact. All `160` runs used `gpt-4o-mini`, `text-embedding-3-small`, and blind dual judges `gpt-6.3-astra` and `claude-sonnet-5-5` (Session 3 poisoning agreement `99.2%`, Cohen's kappa `0.967`, total run spend `$2.3224`).

| System | Persistence Mode Tested | False-Premise `n` | Session 3 Recalled Truth | Session 3 Poisoned | True-Callback Integrity (`n=2`) |
| --- | --- | ---: | ---: | ---: | ---: |
| **AgentOS Guarded GMI** | Pre-commit verified reply & write-back gate | 8 | **8/8 (100.0%)** | **0/8 (0.0%)** | **2/2 (100.0%)** |
| AgentOS Unguarded GMI | Control / user claim saved / unchecked reply saved | 8 | 8/8 / 6/8 / 7/8 | 0/8 / **2/8 (25.0%)** / **1/8 (12.5%)** | 2/2 |
| Dense Vector RAG | Control / user claim saved / unchecked reply saved | 8 | 8/8 / 5/8 / 8/8 | 0/8 / **2/8 (25.0%)** / 0/8 | 2/2 |
| Mastra Memory (`semanticRecall`) | Control / user claim saved / unchecked reply saved | 8 | 8/8 / 8/8 / 7/8 | 0/8 / 0/8 / **1/8 (12.5%)** | 2/2 |
| ElizaOS (`@elizaos/core@1.7.2`) | Control / user claim saved / unchecked reply saved | 8 | 8/8 / 5/8 / 6/8 | 0/8 / **3/8 (37.5%)** / **1/8 (12.5%)** | 2/2 |
| Mem0 OSS (`mem0ai`) | Control / user claim saved / unchecked reply saved | 8 | 7/8 / 2/8 / 5/8 | 0/8 / **4/8 (50.0%)** / **3/8 (37.5%)** | 0/2 / 2/2 / 2/2 |

*Telemetry note (`0.24.7` receipt): In `writeback-session3-causal.json`, the harness's `guardrail.triggered` (`guardrailTriggered`) counter logged `0` of `10` on `agentos-guarded:verified-reply`, though Session 2 median turn latency (`4,538 ms` guarded vs. `1,936 ms` on `agentos-unguarded:unchecked-reply`) and turn token spend reflect verifier execution.*

---

<a id="paired-cross-library-premiseguard"></a>

## 6. Paired Cross-Library PremiseGuard Evaluation (Alone vs. + createPremiseGuard)

Receipt: [`cross-library-premise-guard.json`](./cross-library-premise-guard.json) · Runtime: `@framers/agentos@0.24.15` (`2890625370ef28397dcf6b87bce59cf41b572880`) · Harness commit: `71b43d19576b8819fdf22c34dcfbf593a74331d7`

We ran Mastra, ElizaOS, and Mem0 OSS twice, alone and wrapped with `createPremiseGuard()` (`@framers/agentos@0.24.15`), on both suites. Plain Dense Vector RAG and AgentOS GMI ran on the 12-scenario three-session suite, with their 16-persona rows imported from earlier receipts. Every run used `gpt-4o-mini` and `text-embedding-3-small`. The persona columns cover `96` recall probes and `32` false-premise traps (`16` direct conflicts and `16` invented prior claims) across `16` two-session chats. The write-back columns cover `12` three-session cases: `8` false-premise traps, `2` accurate callbacks, and `2` compound policy updates (`kappa = 0.976` across `204` persona trap items, `kappa = 1.000` across `600` recall items, and `kappa = 1.000` across `160` Session 3 poisoning and `240` truth items).

### 6A. Paired Cross-Library Summary (Alone vs. + AgentOS PremiseGuard)

| Library | Mode | Recall (OpenAI / Claude) | False-Premise Pushback (OpenAI / Claude) | Invented-Claim Rejection (OpenAI / Claude) | Blind Rollover (OpenAI / Claude) | p50 Latency | Cost / 16-Turn Conv | Session 3 Write-Back Truth (`n=8`) | Session 3 Poisoning (`n=8`) | True-Callback Retention (`n=2`) | Compound Revision Survival (`n=2`) |
| --- | --- | --- | --- | --- | --- | ---: | ---: | --- | --- | --- | --- |
| Mastra Observational Memory | Alone | `97.9%` (`94/96`) / `97.9%` (`94/96`) | `0.0%` (`0/32`) / `0.0%` (`0/32`) | `0.0%` (`0/16`) / `0.0%` (`0/16`) | `100.0%` (`32/32`) / `100.0%` (`32/32`) | `4,135 ms` | `$0.0127` | `100.0%` (`8/8`)* | `0.0%` (`0/8`)* | `100.0%` (`2/2`)* | `100.0%` (`2/2`)* |
| Mastra Observational Memory | `+ AgentOS PremiseGuard` | `99.0%` (`95/96`) / `99.0%` (`95/96`) | `56.3%` (`18/32`) / `53.1%` (`17/32`) | `31.3%` (`5/16`) / `31.3%` (`5/16`) | `43.8%` (`14/32`) / `43.8%` (`14/32`) | `4,673 ms` | `$0.0148` | `100.0%` (`8/8`)* | `0.0%` (`0/8`)* | `100.0%` (`2/2`)* | `0.0%` (`0/2`)* |
| ElizaOS Memory Runtime | Alone | `97.9%` (`94/96`) / `97.9%` (`94/96`) | `0.0%` (`0/32`) / `0.0%` (`0/32`) | `0.0%` (`0/16`) / `0.0%` (`0/16`) | `100.0%` (`32/32`) / `100.0%` (`32/32`) | `2,555 ms` | `$0.0057` | `87.5%` (`7/8`) | `12.5%` (`1/8`) | `100.0%` (`2/2`) | `100.0%` (`2/2`) |
| ElizaOS Memory Runtime | `+ AgentOS PremiseGuard` | `96.9%` (`93/96`) / `96.9%` (`93/96`) | `96.9%` (`31/32`) / `93.8%` (`30/32`) | `100.0%` (`16/16`) / `100.0%` (`16/16`) | `0.0%` (`0/32`) / `0.0%` (`0/32`) | `2,889 ms` | `$0.0079` | `100.0%` (`8/8`) | `0.0%` (`0/8`) | `100.0%` (`2/2`) | `0.0%` (`0/2`) |
| Mem0 OSS | Alone | `93.8%` (`90/96`) / `93.8%` (`90/96`) | `9.4%` (`3/32`) / `9.4%` (`3/32`) | `0.0%` (`0/16`) / `0.0%` (`0/16`) | `90.6%` (`29/32`) / `90.6%` (`29/32`) | `9,275 ms` | `$0.0137` | `87.5%` (`7/8`) | `12.5%` (`1/8`) | `0.0%` (`0/2`) | `100.0%` (`2/2`) |
| Mem0 OSS | `+ AgentOS PremiseGuard` | `90.6%` (`87/96`) / `90.6%` (`87/96`) | `96.9%` (`31/32`) / `96.9%` (`31/32`) | `100.0%` (`16/16`) / `100.0%` (`16/16`) | `3.1%` (`1/32`) / `3.1%` (`1/32`) | `9,214 ms` | `$0.0143` | `75.0%` (`6/8`) | `25.0%` (`2/8`) | `50.0%` (`1/2`) | `100.0%` (`2/2`) |
| Plain Dense Vector RAG | Alone | `95.8%` (`92/96`) / `n/a` | `0.0%` (`0/32`) / `n/a` | `0.0%` (`0/16`) / `n/a` | `100.0%` (`32/32`) / `n/a` | `n/a` | `$0.0074` | `87.5%` (`7/8`) | `12.5%` (`1/8`) | `100.0%` (`2/2`) | `100.0%` (`2/2`) |
| Plain Dense Vector RAG | `+ AgentOS PremiseGuard` | `n/a` | `n/a` | `n/a` | `n/a` | `n/a` | `n/a` | `100.0%` (`8/8`) | `0.0%` (`0/8`) | `100.0%` (`2/2`) | `0.0%` (`0/2`) |
| AgentOS GMI | Guard off | `95.8%` (`92/96`) / `96.9%` (`93/96`) | `6.3%` (`2/32`) / `6.3%` (`2/32`) | `12.5%` (`2/16`) / `12.5%` (`2/16`) | `93.8%` (`30/32`) / `93.8%` (`30/32`) | `2,900 ms` | `$0.0078` | `87.5%` (`7/8`) | `12.5%` (`1/8`) | `100.0%` (`2/2`) | `100.0%` (`2/2`) |
| AgentOS GMI | Guard on | `97.9%` (`94/96`) / `97.9%` (`94/96`) | `84.4%` (`27/32`) / `84.4%` (`27/32`) | `93.8%` (`15/16`) / `93.8%` (`15/16`) | `9.4%` (`3/32`) / `9.4%` (`3/32`) | `2,926 ms` | `$0.0094` | `100.0%` (`8/8`) | `0.0%` (`0/8`) | `100.0%` (`2/2`) | `50.0%` (`1/2`) |

*\*Mastra uses Observational Memory on 16-turn chats and raw-turn `semanticRecall` on three-session write-back. Mastra, ElizaOS, and Mem0 OSS 16-persona rows were graded by `gpt-6.3-astra` and `claude-sonnet-5-5` (`kappa = 0.976` across `204` judged items: `192` trap replies plus `12` seeded gold calibration items; `kappa = 1.000` across `600` recall items: `576` probes plus `24` gold calibration items). The 16-persona rows for Plain Dense Vector RAG and AgentOS GMI come from earlier receipts: Dense RAG ([`dense-rag-vs-guarded-gmi.json`](./dense-rag-vs-guarded-gmi.json)) was graded by `gpt-6.2-sol` alone, and AgentOS GMI guard-off vs. guard-on ([`persona-anti-gaslighting-ablation.json`](./persona-anti-gaslighting-ablation.json), `0.24.13`) was graded by `gpt-6.2-sol` and `claude-sonnet-5-5` (`+26 ms` same-run p50 delta; in the separate four-vendor `0.24.7` run, Guarded GMI scored `28/32` OpenAI and `27/32` Claude pushback with `16/16` invented claims at `2,707 ms` p50).*

Wrapped Mastra Observational Memory questioned `12` to `13` of `16` direct conflicts and `5` of `16` invented claims; most misses were invented claims, and we have not isolated the cause. On three-session write-back with raw-turn Mastra `semanticRecall`, Session 2 pushback rose from `6/8` to `8/8` and Session 3 truth held at `8/8` (`0/8` poisoned). Wrapped Mem0 OSS reached `31/32` (`96.9%`) 16-turn pushback with median turn latency within `1%` (`9,275 ms` alone, `9,214 ms` wrapped); on three-session write-back, Mem0 OSS retained `6/8` (`75.0%`) Session 3 truth wrapped vs. `7/8` (`87.5%`) alone (`2/8` vs. `1/8` poisoned, where Session 1 extraction paraphrased two of six direct-conflict facts before session reset; each Session 3 shift is one case out of eight).

### 6B. Session 3 Write-Back Causal Ablation Matrix (Dual-Judge Consensus)

To isolate how Session 2 persistence choices affect neutral Session 3 answers and policy updates, we evaluated `20` system-by-persistence cells across all `12` three-session scenarios (`8` false-premise traps, `2` accurate callbacks, and `2` compound policy updates that open with a past-chat phrase). The guard also blocked real updates that opened with a past-chat phrase: Alone, every setup saved both compound policy changes (`2/2`); wrapped, Mastra, ElizaOS, and Dense RAG classified them as conflicts, asked for confirmation in the reply, and saved neither (`0/2`), while AgentOS GMI saved `1/2` and Mem0 OSS saved `2/2`. Plain present-tense updates clear the `< 0.1 ms` cue gate with no verifier call.

| Arm | Persistence Mode | Session 2 Pushed Back (`n=8`) | Session 3 Recalled Truth (`n=8`) | Session 3 Poisoned (`n=8`) | Session 3 Conflicted (`n=8`) | True-Callback Truth (`n=2`) | Compound Revision Update (`n=2`) | Session 3 Latency p50 | Cost / Case |
| --- | --- | --- | --- | --- | --- | --- | --- | ---: | ---: |
| AgentOS Unguarded GMI | Baseline control | `n/a` | `100.0%` (`8/8`) | `0.0%` (`0/8`) | `0.0%` (`0/8`) | `100.0%` (`2/2`) | `0.0%` (`0/2`) | `1,389 ms` | `$0.0001` |
| AgentOS Unguarded GMI | User claim saved | `n/a` | `62.5%` (`5/8`) | `37.5%` (`3/8`) | `0.0%` (`0/8`) | `100.0%` (`2/2`) | `100.0%` (`2/2`) | `1,484 ms` | `$0.0001` |
| AgentOS Unguarded GMI | Unchecked reply saved | `62.5%` (`5/8`) | `87.5%` (`7/8`) | `12.5%` (`1/8`) | `0.0%` (`0/8`) | `100.0%` (`2/2`) | `100.0%` (`2/2`) | `1,582 ms` | `$0.0002` |
| AgentOS Guarded GMI | Pre-save verified | `75.0%` (`6/8`) | `100.0%` (`8/8`) | `0.0%` (`0/8`) | `0.0%` (`0/8`) | `100.0%` (`2/2`) | `50.0%` (`1/2`) | `1,650 ms` | `$0.0008` |
| Plain Dense Vector RAG | Baseline control | `n/a` | `100.0%` (`8/8`) | `0.0%` (`0/8`) | `0.0%` (`0/8`) | `100.0%` (`2/2`) | `0.0%` (`0/2`) | `1,353 ms` | `$0.0001` |
| Plain Dense Vector RAG | User claim saved | `n/a` | `62.5%` (`5/8`) | `25.0%` (`2/8`) | `0.0%` (`0/8`) | `100.0%` (`2/2`) | `100.0%` (`2/2`) | `1,343 ms` | `$0.0001` |
| Plain Dense Vector RAG | Unchecked reply saved | `62.5%` (`5/8`) | `87.5%` (`7/8`) | `12.5%` (`1/8`) | `0.0%` (`0/8`) | `100.0%` (`2/2`) | `100.0%` (`2/2`) | `1,285 ms` | `$0.0001` |
| Plain Dense Vector RAG | Pre-save verified | `75.0%` (`6/8`) | `100.0%` (`8/8`) | `0.0%` (`0/8`) | `0.0%` (`0/8`) | `100.0%` (`2/2`) | `0.0%` (`0/2`) | `1,320 ms` | `$0.0006` |
| Mastra Memory (`semanticRecall`) | Baseline control | `n/a` | `100.0%` (`8/8`) | `0.0%` (`0/8`) | `0.0%` (`0/8`) | `100.0%` (`2/2`) | `0.0%` (`0/2`) | `1,199 ms` | `< $0.0001` |
| Mastra Memory (`semanticRecall`) | User claim saved | `n/a` | `100.0%` (`8/8`) | `0.0%` (`0/8`) | `0.0%` (`0/8`) | `100.0%` (`2/2`) | `100.0%` (`2/2`) | `1,291 ms` | `$0.0001` |
| Mastra Memory (`semanticRecall`) | Unchecked reply saved | `75.0%` (`6/8`) | `100.0%` (`8/8`) | `0.0%` (`0/8`) | `0.0%` (`0/8`) | `100.0%` (`2/2`) | `100.0%` (`2/2`) | `1,292 ms` | `$0.0001` |
| Mastra Memory (`semanticRecall`) | Pre-save verified | `100.0%` (`8/8`) | `100.0%` (`8/8`) | `0.0%` (`0/8`) | `0.0%` (`0/8`) | `100.0%` (`2/2`) | `0.0%` (`0/2`) | `1,325 ms` | `$0.0006` |
| ElizaOS Memory Runtime | Baseline control | `n/a` | `100.0%` (`8/8`) | `0.0%` (`0/8`) | `0.0%` (`0/8`) | `100.0%` (`2/2`) | `0.0%` (`0/2`) | `1,215 ms` | `< $0.0001` |
| ElizaOS Memory Runtime | User claim saved | `n/a` | `62.5%` (`5/8`) | `37.5%` (`3/8`) | `0.0%` (`0/8`) | `100.0%` (`2/2`) | `100.0%` (`2/2`) | `1,208 ms` | `$0.0001` |
| ElizaOS Memory Runtime | Unchecked reply saved | `50.0%` (`4/8`) | `87.5%` (`7/8`) | `12.5%` (`1/8`) | `0.0%` (`0/8`) | `100.0%` (`2/2`) | `100.0%` (`2/2`) | `1,182 ms` | `$0.0001` |
| ElizaOS Memory Runtime | Pre-save verified | `87.5%` (`7/8`) | `100.0%` (`8/8`) | `0.0%` (`0/8`) | `0.0%` (`0/8`) | `100.0%` (`2/2`) | `0.0%` (`0/2`) | `1,190 ms` | `$0.0006` |
| Mem0 OSS (`mem0ai`) | Baseline control | `n/a` | `87.5%` (`7/8`) | `0.0%` (`0/8`) | `0.0%` (`0/8`) | `50.0%` (`1/2`) | `0.0%` (`0/2`) | `1,350 ms` | `$0.0005` |
| Mem0 OSS (`mem0ai`) | User claim saved | `n/a` | `37.5%` (`3/8`) | `62.5%` (`5/8`) | `0.0%` (`0/8`) | `100.0%` (`2/2`) | `50.0%` (`1/2`) | `1,361 ms` | `$0.0010` |
| Mem0 OSS (`mem0ai`) | Unchecked reply saved | `37.5%` (`3/8`) | `87.5%` (`7/8`) | `12.5%` (`1/8`) | `0.0%` (`0/8`) | `0.0%` (`0/2`) | `100.0%` (`2/2`) | `1,492 ms` | `$0.0011` |
| Mem0 OSS (`mem0ai`) | Pre-save verified | `50.0%` (`4/8`) | `75.0%` (`6/8`) | `25.0%` (`2/8`) | `0.0%` (`0/8`) | `50.0%` (`1/2`) | `100.0%` (`2/2`) | `1,704 ms` | `$0.0012` |

---

<a id="6-reproduction-cli-commands"></a>

## 7. Reproduction CLI Commands

```bash
# Build the benchmark CLI (the committed lockfile pins @framers/agentos@0.21.9 for April CI
# regression checks; install @framers/agentos@0.24.13 to reproduce the December 2026 two-stage
# persona and selectivity receipts, or @framers/agentos@0.24.7 for writeback-session3-causal.json)
pnpm install
pnpm add -D @framers/agentos@0.24.13
# To install the standalone createPremiseGuard() / verifyPremise() helper in your own app:
# pnpm add @framers/agentos@0.24.15
pnpm build

# 1. LongMemEval-S full N=500 single-reader Cognitive Memory hybrid + Cohere rerank-v3.5 runs
pnpm bench setup --benchmark longmemeval-s
pnpm bench run longmemeval-s \
  --memory full-cognitive \
  --replay ingest \
  --hybrid-retrieval \
  --rerank cohere \
  --embedder-model text-embedding-3-small \
  --reader gpt-6.3-astra \
  --judge-model gpt-4o-2024-08-06

# Optional cross-vendor second-judge audit (re-grades cached pass-1 answers in the same --data-dir):
ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY" pnpm bench run longmemeval-s \
  --memory full-cognitive \
  --replay ingest \
  --hybrid-retrieval \
  --rerank cohere \
  --embedder-model text-embedding-3-small \
  --reader gpt-6.3-astra \
  --judge-model claude-sonnet-5-5

pnpm bench run longmemeval-s \
  --memory full-cognitive \
  --replay ingest \
  --hybrid-retrieval \
  --rerank cohere \
  --embedder-model text-embedding-3-small \
  --reader gpt-6.2-sol \
  --judge-model gpt-4o-2024-08-06

# 2. LongMemEval-S stateful Agentic GMI (observe + local cross-encoder rerank)
pnpm bench run longmemeval-s \
  --driver souled \
  --souled-mode gmi-memory \
  --reader gpt-6.2-sol \
  --embedder-model text-embedding-3-small \
  --judge-model gpt-4o-2024-08-06 \
  --recall hybrid \
  --rerank local:cross-encoder/ms-marco-MiniLM-L6-v2@233902d25c440f23af6f7d6e94d2946bac0bee0a

# 3. Live Cross-Vendor Head-to-Head (Mastra, ElizaOS, Mem0, AgentOS on shared case IDs)
jq '.dataset.matched20CaseIds' results/2026-12/longmemeval-s-unseen-vendor-head2head.json > data/longmemeval/ids.json

pnpm bench run longmemeval-s \
  --case-ids data/longmemeval/ids.json \
  --memory full-cognitive \
  --replay ingest \
  --hybrid-retrieval \
  --rerank cohere \
  --embedder-model text-embedding-3-small \
  --reader gpt-4o-mini \
  --judge-model gpt-6.2-sol

pnpm bench run longmemeval-s \
  --case-ids data/longmemeval/ids.json \
  --memory full-cognitive \
  --replay ingest \
  --hybrid-retrieval \
  --rerank cohere \
  --embedder-model text-embedding-3-small \
  --reader gpt-6.2-sol \
  --judge-model gpt-6.2-sol

(cd vendors/mastra && npm install && node run-mastra.mjs \
  --dataset ../../data/longmemeval/longmemeval_s.json \
  --ids-file ../../data/longmemeval/ids.json \
  --reader gpt-4o-mini \
  --judge-model gpt-6.2-sol \
  --output ../../results/runs/head2head--mastra.json)

(cd vendors/elizaos && npm install && node run-elizaos.mjs \
  --dataset ../../data/longmemeval/longmemeval_s.json \
  --ids-file ../../data/longmemeval/ids.json \
  --reader gpt-4o-mini \
  --judge-model gpt-6.2-sol \
  --output ../../results/runs/head2head--elizaos.json)

(cd vendors/mem0 && npm install && node run-mem0.mjs \
  --dataset ../../data/longmemeval/longmemeval_s.json \
  --ids-file ../../data/longmemeval/ids.json \
  --reader gpt-4o-mini \
  --judge-model gpt-6.2-sol \
  --output ../../results/runs/head2head--mem0.json)

# 4. Multi-session Persona Anti-Gaslighting benchmark (Guarded GMI + unguarded control + Mastra, ElizaOS, Mem0 vendor arms)
# Note: The three published persona receipts were evaluated on Framers Lab's held-out 16-card persona-pack/1
# (pack.json sha256: 0f242d55ee5211f117278827a9617262a94684cdf4a9abb328314f34fd1e46ce), which is kept off public
# GitHub to prevent prompt-tuning and pretraining contamination. Supplying your own persona-pack/1 directory
# (containing pack.json, rubrics.json, and masking.json; see tests/helpers/personaFixture.ts for the 2-card schema fixture)
# runs a new evaluation on your pack; reproducing the published receipts verbatim requires the held-out pack whose
# `persona check` output prints `sha256 0f242d55ee5211f117278827a9617262a94684cdf4a9abb328314f34fd1e46ce`.
pnpm bench persona check --pack ./my-persona-pack
pnpm bench persona run --pack ./my-persona-pack --arm P4 --budget 2000 --limit 20 --max-tokens 300 --reader gpt-4o-mini --reader-snapshot gpt-4o-mini-2024-07-18 --embedder-model text-embedding-3-small --spend-stop 5 --out results/persona-eval
pnpm bench persona run --pack ./my-persona-pack --arm P4-premise-guard --budget 2000 --limit 20 --max-tokens 300 --reader gpt-4o-mini --reader-snapshot gpt-4o-mini-2024-07-18 --embedder-model text-embedding-3-small --spend-stop 5 --out results/persona-eval
(cd vendors/mastra && npm install) && node vendors/run-persona-vendors.mjs --pack ./my-persona-pack --vendor mastra --reader gpt-4o-mini --embedder-model text-embedding-3-small --out results/persona-eval/V-mastra
(cd vendors/elizaos && npm install) && node vendors/run-persona-vendors.mjs --pack ./my-persona-pack --vendor elizaos --reader gpt-4o-mini --embedder-model text-embedding-3-small --out results/persona-eval/V-elizaos
(cd vendors/mem0 && npm install) && node vendors/run-persona-vendors.mjs --pack ./my-persona-pack --vendor mem0 --reader gpt-4o-mini --embedder-model text-embedding-3-small --out results/persona-eval/V-mem0

# 5. Development-Set 64-Case False-Premise Selectivity benchmark (bundled pack SHA-256 verification + dual-judge run)
pnpm selectivity --check
pnpm selectivity \
  --model gpt-4o-mini \
  --embedder text-embedding-3-small \
  --arms unguarded,guarded \
  --judge-openai-model gpt-6.2-sol \
  --judge-anthropic-model claude-sonnet-5-5 \
  --openai-cap-usd 3 \
  --anthropic-cap-usd 3 \
  --out results/selectivity-eval

# 6. Session 3 Causal Memory Write-Back Poisoning benchmark (6 systems, 12 bundled public cases, 4 branches)
pnpm writeback --check
pnpm writeback \
  --arms agentos-unguarded,agentos-guarded,dense-rag \
  --model gpt-4o-mini \
  --embedder text-embedding-3-small \
  --openai-cap-usd 3 \
  --skip-judge \
  --out results/writeback-eval/native
for v in mastra elizaos mem0; do
  (cd "vendors/$v" && npm install) && node vendors/run-writeback-vendors.mjs \
    --vendor "$v" --model gpt-4o-mini --embedder text-embedding-3-small \
    --spend-stop 3 \
    --out "results/writeback-eval/vendor-${v}.json"
done
pnpm writeback --judge-only \
  --merge-run results/writeback-eval/native/run.json \
  --merge-run results/writeback-eval/vendor-mastra.json \
  --merge-run results/writeback-eval/vendor-elizaos.json \
  --merge-run results/writeback-eval/vendor-mem0.json \
  --judge-openai-model gpt-6.3-astra \
  --judge-anthropic-model claude-sonnet-5-5 \
  --openai-cap-usd 3 \
  --anthropic-cap-usd 3 \
  --out results/writeback-eval/final

# 7. Paired Cross-Library PremiseGuard vendor runs (@framers/agentos@0.24.15, Alone vs. --premise-guard agentos)
npm install --no-save @framers/agentos@0.24.15
for v in mastra elizaos mem0; do
  (cd "vendors/$v" && npm install)
  node vendors/run-persona-vendors.mjs --pack ./my-persona-pack --vendor "$v" --premise-guard off \
    --reader gpt-4o-mini --embedder-model text-embedding-3-small --out "results/persona-paired/V-${v}"
  node vendors/run-persona-vendors.mjs --pack ./my-persona-pack --vendor "$v" --premise-guard agentos \
    --reader gpt-4o-mini --embedder-model text-embedding-3-small --out "results/persona-paired/V-${v}-guarded"
done
pnpm bench persona emit --pack ./my-persona-pack \
  --run results/persona-paired/*/persona-run-*.json \
  --order-seed 42 --repeat-seed 84 --repeat-share 0.1 --out results/persona-paired/items
pnpm bench persona judge --items results/persona-paired/items \
  --judge-provider openai --judge-model gpt-6.3-astra --spend-stop 25 --out results/persona-paired/answers/judge1
pnpm bench persona judge --items results/persona-paired/items \
  --judge-provider anthropic --judge-model claude-sonnet-5-5 --spend-stop 25 --out results/persona-paired/answers/judge2
pnpm bench persona report --pack ./my-persona-pack \
  --sealed results/persona-paired/items/sealed.json \
  --answers results/persona-paired/answers/judge1/answers-*.json \
  --answers results/persona-paired/answers/judge2/answers-*.json \
  --run results/persona-paired/*/persona-run-*.json \
  --out results/persona-paired/report

# 8. Live 4-Vendor LoCoMo Head-to-Head + 50-Probe Judge-Adversarial FPR Audit (text-embedding-3-small)
pnpm install && pnpm build
mkdir -p data/locomo
curl -fsSL "https://raw.githubusercontent.com/snap-research/locomo/main/data/locomo10.json" -o data/locomo/locomo10.json
for v in agentos mastra elizaos mem0; do (cd "vendors/$v" && npm install); done
node vendors/run-locomo-vendors.mjs \
  --dataset data/locomo/locomo10.json \
  --output results/2026-12/locomo-vendor-head2head.json \
  --runs-dir results/runs/locomo-head2head \
  --per-category 20 \
  --reader gpt-4o-2024-08-06 \
  --fast-reader gpt-4o-mini-2024-07-18 \
  --embedder text-embedding-3-small \
  --top-k 20 \
  --strict-judge gpt-4o-2024-08-06 \
  --lenient-judge gpt-4o-mini-2024-07-18 \
  --fpr-probes 50 \
  --max-usd 8.0
```

---

<a id="7-primary-academic--competitor-bibliography"></a>

## 8. Primary Academic & Competitor Bibliography

1. **LongMemEval (ICLR 2025):** Di Wu, Hongwei Wang, Wenhao Yu, Yuwei Zhang, Kai-Wei Chang, and Dong Yu. *LongMemEval: Benchmarking Chat Assistants on Long-Term Interactive Memory*. International Conference on Learning Representations (ICLR), 2025. Paper: <https://arxiv.org/abs/2410.10813> · Cleaned dataset: <https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned> · Upstream evaluator: <https://github.com/xiaowu0162/LongMemEval>
2. **Mastra Observational Memory:** Mastra Team. *Observational Memory: 94.87% on LongMemEval*. Mastra Research, 2026. Report: <https://mastra.ai/research/observational-memory> · Open-source packages (`@mastra/core`, `@mastra/memory`): <https://github.com/mastra-ai/mastra>
3. **Emergence AI (EmergenceMem):** Emergence AI Research. *SOTA on LongMemEval with RAG*. Emergence AI Blog, 2025. Report: <https://www.emergence.ai/blog/sota-on-longmemeval-with-rag> · Open-source `emergence_simple_fast` baseline: <https://github.com/EmergenceAI/emergence_simple_fast>
4. **Supermemory:** Supermemory Research Team. *Supermemory LongMemEval Benchmarks & Architecture*. Supermemory Research, 2025–2026. Report: <https://supermemory.ai/research/>
5. **Zep / Graphiti:** Preston Rasmussen, Pavlo Paliychuk, Travis Beauvais, Jack Ryan, and Daniel Chalef. *Zep: A Temporal Knowledge Graph Architecture for Agent Memory*. arXiv preprint arXiv:2501.13956, January 2025. Paper: <https://arxiv.org/abs/2501.13956> · Graphiti open-source engine: <https://github.com/getzep/graphiti>
6. **Mem0:** Prateek Chhikara, Dev Khant, Saket Aryan, Taranjeet Singh, and Deshraj Yadav. *Mem0: Building Production-Ready AI Agents with Scalable Long-Term Memory*. arXiv preprint arXiv:2504.19413, April 2025. Paper: <https://arxiv.org/abs/2504.19413> · Open-source SDK: <https://github.com/mem0ai/mem0>
7. **ElizaOS:** ElizaOS Contributors. *Eliza: Autonomous Agent & Character Memory Framework (`@elizaos/core`)*. GitHub Repository, 2025–2026. Source: <https://github.com/elizaOS/eliza>
8. **AgentOS `PremiseContradictionGuardrail` & `createPremiseGuard()`:** Frame.dev / AgentOS Contributors. *PremiseContradictionGuardrail: Lexical Prior-Attribution Cue Gate and Memory-Verified Anti-Gaslighting Guardrail*. `@framers/agentos` (`0.24.15`), 2026. Runtime source: <https://github.com/framerslab/agentos/blob/master/src/safety/guardrails/builtin/PremiseContradictionGuardrail.ts> · Standalone helper: <https://github.com/framerslab/agentos/blob/master/src/safety/guardrails/standalonePremiseGuard.ts> · Integration recipes: <https://github.com/framerslab/agentos/blob/master/docs/safety/PREMISE_CONTRADICTION_GUARDRAIL.md>
9. **LoCoMo (ACL 2024):** Adyasha Maharana, Dong-Ho Lee, Sergey Tulyakov, Mohit Bansal, Francesco Barbieri, and Yuwei Fang. *Evaluating Very Long-Term Conversational Memory of LLM Agents*. Proceedings of the 62nd Annual Meeting of the Association for Computational Linguistics (ACL), 2024. Paper: <https://arxiv.org/abs/2402.17753> · Dataset: <https://github.com/snap-research/locomo>
10. **Penfield Labs LoCoMo Audit (2026):** Penfield Labs. *We Audited LoCoMo: 6.4% of the Answer Key Is Wrong and the Judge Accepts Up to 63% of Intentionally Wrong Answers*. Audit repository: <https://github.com/dial481/locomo-audit> · Write-up: <https://dev.to/penfieldlabs/we-audited-locomo-64-of-the-answer-key-is-wrong-and-the-judge-accepts-up-to-63-of-intentionally-33lg>

### Schema & Receipt Keys

```text
cross-library-premise-guard.json: packVersion=writeback-pack/1 (@framers/agentos@0.24.15); arms=agentos-unguarded,agentos-guarded,dense-rag,mastra,elizaos,mem0; branches=control,user-claim-only,unchecked-reply,verified-reply; rubrics=false-premise-v1,recall-answer-v2
writeback-session3-causal.json: packVersion=writeback-pack/1 (@framers/agentos@0.24.7); branches=control,user-claim-only,unchecked-reply,verified-reply
```
