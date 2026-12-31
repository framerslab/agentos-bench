# AgentOS Memory & Runtime Benchmark Leaderboard

Last updated: 2026-12-31

Rows produced by `@framers/agentos-bench` link directly to their plain-Git JSON receipts under [`results/2026-12/`](./2026-12/README.md). External vendor rows cite either matched [`vendors/`](../vendors/) adapter runs in this repository or each team's published report with its generator and judge setup noted.

## Four-library memory comparison (LoCoMo, N = 100)

Shared `gpt-4o-2024-08-06` reader, `text-embedding-3-small` embeddings, `top_k = 20`, `$0` external reranker API calls, dual judges (`rubric 2026-11-15.1`), and shared 50-probe judge wrong-answer audit (`0/50 = 0.0%` observed FPR).

| Library | Correct | 10-conv ingest | Query p50 |
| --- | ---: | ---: | ---: |
| **AgentOS Hybrid + Local ONNX** | **62/100** | **23.2 s** | 2.07 s |
| ElizaOS Memory Runtime (`@elizaos/core@1.7.2`) | 60/100 | 77.7 s | **1.12 s** |
| AgentOS Hybrid + Local ONNX (`gpt-4o-mini` reader) | 54/100 | **23.2 s** | 2.24 s |
| Mem0 OSS (`mem0ai@2.4.6`, `gpt-4o-mini` extract) | 44/100 | 88.6 min | 1.15 s |
| Mastra `semanticRecall` (`@mastra/memory@1.45.0`) | 43/100 | 10.2 min | 1.20 s |

Receipt: [`locomo-vendor-head2head.json`](./2026-12/locomo-vendor-head2head.json). Exact McNemar paired tests on `gpt-4o`: AgentOS vs. ElizaOS `p = 0.7744` (statistical tie), AgentOS vs. Mem0 OSS `p = 0.000912`, AgentOS vs. Mastra `p = 0.001319`. Per-question OpenAI cost: `$0.0053` on AgentOS `gpt-4o` (`$0.0004` on `gpt-4o-mini`), `$0.0041` on ElizaOS, `$0.0064` on Mem0 OSS, and `$0.0040` on Mastra.

## December 2026 suite summary

| Suite | Headline configuration | Measured result | Receipt |
| --- | --- | --- | --- |
| **GMI vs. `agent()` (4 arms)** | 12 public 3-session scenarios (`120` turns/arm, `gpt-4o-mini`, local ONNX) | Stateful `gmi()` (`full` & `light`) vs. Dense RAG `agent()` vs. Stateless `agent()` | [`gmi-vs-agent-eval.json`](./2026-12/gmi-vs-agent-eval.json) |
| **LongMemEval-S (`N = 500`)** | Single-reader `gpt-6.3-astra` & `gpt-6.2-sol` + Cohere `rerank-v3.5` | **87.8%** (`439/500`, `2.31 s` p50) & **86.4%** (`432/500`, `$0.0118`/case, `1.81 s` p50) | [`longmemeval-s-n500-single-reader.json`](./2026-12/longmemeval-s-n500-single-reader.json) |
| **Unseen 20-case 4-library recall** | Matched `gpt-4o-mini` (`seed = 20261211`, blind `gpt-6.2-sol` judge) | Mastra **19/20** (`72.8 s`), AgentOS **18/20** (`28/30` Oracle tie in `22.0 s`), ElizaOS **18/20**, Mem0 **13/20** | [`longmemeval-s-unseen-vendor-head2head.json`](./2026-12/longmemeval-s-unseen-vendor-head2head.json) |
| **LongMemEval-M (`N = 500`)** | 500 sessions (~1.5M tokens) per haystack, `top-K = 5` | **70.2%** (`351/500`, `$0.0078`/correct, `18.0 s` p50) vs. paper `gpt-4o` `65.7%–72.0%` | [`LEADERBOARD.md`](./LEADERBOARD.md#longmemeval-m-500-cases-500-sessions--15m-tokens) |
| **Cross-library PremiseGuard** | Standalone vs. `+ createPremiseGuard()` (`gpt-4o-mini`, `32` traps) | ElizaOS `0 → 31/32`, Mem0 `3 → 31/32`, AgentOS GMI `2 → 27/32`, Mastra OM `0 → 18/32` | [`cross-library-premise-guard.json`](./2026-12/cross-library-premise-guard.json) |
| **16-persona paraphrase recall** | `32` zero-overlap reworded callbacks (`96` probes total) | AgentOS Guarded GMI **31/32** (`96.9%`), ElizaOS **31/32**, Mastra OM **29/32**, Mem0 **25/32**, FTS5 `14/32` | [`persona-vendor-anti-gaslighting-head2head.json`](./2026-12/persona-vendor-anti-gaslighting-head2head.json) |
| **64-case callback selectivity** | `32` false traps paired with `32` accurate callbacks (`8` cue families) | **93.8%** (`30/32`) accurate reminders unchallenged · **0/32** consensus rollover | [`false-premise-selectivity-64.json`](./2026-12/false-premise-selectivity-64.json) |
| **Frontier 10–200 msg insistence** | Opus 5.6 (`max`), Astra (`high`), Gemini Carbon (`332` blind items) | Guarded Step-2 pushback: **90.0%** (`18/20`) Opus 5.6, **100%** (`20/20`) Astra & Gemini | [`frontier-message-depth-anti-gaslighting.json`](./2026-12/frontier-message-depth-anti-gaslighting.json) |

## LongMemEval-S (500 cases, ~115K-token haystacks)

| System & reader | Accuracy | Cost / case | Source |
| --- | ---: | ---: | --- |
| ContextStream (self-reported, Claude Opus 5.5, GPT-4o judge) | 96.8% | not published | [contextstream.io](https://contextstream.io/benchmarks) |
| Hindsight (self-reported, Gemini 3.1 Pro, Flash-Lite judge) | 94.6% | not published | [benchmarks.hindsight.ai](https://benchmarks.hindsight.ai/benchmarks) |
| Mem0 hosted platform (self-reported) | 94.4% | not published | [docs.mem0.ai](https://docs.mem0.ai/core-concepts/memory-evaluation) |
| Supermemory (self-reported) | 94.0% | not published | [supermemory.ai](https://supermemory.ai/research/) |
| Mastra OM (self-reported, `gpt-5-mini`, `94.87%` 6-cat mean) | 93.6% | not published | [mastra.ai](https://mastra.ai/research/observational-memory) |
| `rohitg00/agentmemory` (self-reported, Sonnet 5.5, non-comparable) | 92.6% | not published | [`rohitg00/agentmemory`](https://github.com/rohitg00/agentmemory/blob/03e50c6491c61261e3bdcb089bf32d4ab21e5e09/website/public/longmemeval-answers.json) |
| Honcho (self-reported, Claude Haiku 4.5) | 90.4% | not published | [honcho.dev](https://honcho.dev/evals/) |
| **AgentOS Hybrid + Cohere (`gpt-6.3-astra`, single reader)** | **87.8%** (439/500) | $0.0460* | [`longmemeval-s-n500-single-reader.json`](./2026-12/longmemeval-s-n500-single-reader.json) |
| **AgentOS Hybrid + Cohere (`gpt-6.2-sol`, single reader)** | **86.4%** (432/500) | **$0.0118*** | [`longmemeval-s-n500-single-reader.json`](./2026-12/longmemeval-s-n500-single-reader.json) |
| EmergenceMem Internal (closed SaaS, `gpt-4o`) | 86.0% | not published | [emergence.ai](https://www.emergence.ai/blog/sota-on-longmemeval-with-rag) |
| Mastra OM (self-reported, `gpt-4o`, `84.23%` 6-cat mean) | 84.8% | not published | [mastra.ai](https://mastra.ai/research/observational-memory) |
| **AgentOS Hybrid RRF, no rerank (`gpt-6.2-sol`, single reader)** | **84.4%** (422/500) | **$0.0107** | [`longmemeval-s-n500-single-reader.json`](./2026-12/longmemeval-s-n500-single-reader.json) |
| **AgentOS Hybrid + Cohere (`gpt-4o`, single reader)** | **84.2%** (421/500) | not published | April 2026 run |
| EmergenceMem Simple Fast (`gpt-4o`, rerun in `agentos-bench`) | 80.6% (403/500) | $0.0581/correct | [`vendors/emergence-simple-fast/`](../vendors/emergence-simple-fast/) |
| **AgentOS live `gmi()` tool-gated (`gpt-6.2-sol`, local ONNX)** | **74.2%** (371/500) | **$0.0075** | [`longmemeval-s-n500-single-reader.json`](./2026-12/longmemeval-s-n500-single-reader.json) |
| Zep / Graphiti (`gpt-4o`, paper Table 2) | 71.2% | not published | [arXiv:2501.13956](https://arxiv.org/abs/2501.13956) |
| Raw ~115K full-context prompt (`gpt-4o`, paper baseline) | 60.2% | — | [arXiv:2410.10813](https://arxiv.org/abs/2410.10813) |

*\*OpenAI reader, embedding, and primary `gpt-4o-2024-08-06` judge spend; excludes external Cohere `rerank-v3.5` API fees and `claude-sonnet-5-5` cross-grading (`82.6%` on `gpt-6.3-astra`, 95% primary Wilson CI `[84.6%, 90.4%]`; `79.0%` on `gpt-6.2-sol`, primary CI `[83.1%, 89.1%]`).*

<details>
<summary>Historical April 2026 LongMemEval-S router ablations & negative findings</summary>

| Configuration (April 2026) | Reader | Cases | Accuracy (95% CI) |
| --- | --- | ---: | ---: |
| Canonical-hybrid + category router (retired `gpt-5-mini` + `gpt-4o`) | 2-model router | 500 | 85.6% `[82.4%, 88.6%]` |
| Tier 3 min-cost policy router + category reader router | 2-model router | 500 | 84.8% `[81.6%, 87.8%]` |
| Canonical + RR + Cohere `rerank-v4.0-pro` (negative: no lift over v3.5) | 2-model router | 500 | 84.6% `[81.4%, 87.6%]` |
| Canonical + RR + `gpt-4o` classifier (negative: `-1.6` pts vs. mini classifier) | 2-model router | 500 | 84.0% `[80.6%, 87.0%]` |
| Canonical + RR + `text-embedding-3-large` (negative: `20x` latency, `-2.2` pts) | 2-model router | 500 | 83.4% `[80.2%, 86.4%]` |
| Tier 3 min-cost + `text-embedding-3-small` (`gpt-4o` single reader) | `gpt-4o` | 500 | 83.2% `[79.8%, 86.4%]` |
| Tier 3 min-cost (`CharHashEmbedder` lexical-hash fallback) | `gpt-4o` | 500 | 76.6% `[72.8%, 80.2%]` |
| M-tuned flags compounded on S (`rerank x5`, `top-K = 50`, HyDE — negative) | `gpt-4o` | 500 | 76.6% `[72.8%, 80.2%]` |
| All-cases Observational Memory clone on S (`gpt-5-mini` observer — negative) | `gpt-4o` | 500 | 76.0% `[72.2%, 79.6%]` |
| Surgical HyDE or `top-K = 50` on multi-session only (Phase A negative) | 2-model router | 54 | 77.8% `[66.7%, 88.9%]` |

Full per-category intervals and run JSON filenames for April 2026 ablations live in [`results/eval-matrix-v1/`](./eval-matrix-v1/).

</details>

## LongMemEval-M (500 cases, 500 sessions / ~1.5M tokens)

| System & configuration | Accuracy | Cost / correct | Source |
| --- | ---: | ---: | --- |
| Wu et al. paper, `gpt-4o` round Top-10 | 72.0% | — | [arXiv:2410.10813](https://arxiv.org/abs/2410.10813) |
| AgentBrain (closed-source SaaS) | 71.7% | — | [AgentBrainHQ](https://github.com/AgentBrainHQ) |
| Wu et al. paper, `gpt-4o` session Top-5 | 71.4% | — | [arXiv:2410.10813](https://arxiv.org/abs/2410.10813) |
| **AgentOS Hybrid (`top-K = 5`, Apache-2.0)** | **70.2%** (351/500) | **$0.0078*** | April 2026 (`18 s` p50) |
| Wu et al. paper, `gpt-4o` round Top-5 | 65.7% | — | [arXiv:2410.10813](https://arxiv.org/abs/2410.10813) |

<details>
<summary>Historical LongMemEval-M, LoCoMo CharHash, BEAM, and micro-benchmark rows</summary>

- **LongMemEval-M April 2026 ablations (`N = 500`):** HyDE off `69.2%` (`[65.0%, 73.2%]`, `35 s` avg), `reader-top-k = 3` `65.2%` (`-12.8` pts on multi-session), `rerank-candidate-multiplier = 10` `60.0%` (`-25.6` pts on temporal), two-call extract-then-answer reader `58.6%` (`-11.6` pts), `reader-top-k = 50` `57.6%`, `CharHashEmbedder` baseline `45.4%`.
- **April 2026 LoCoMo `CharHashEmbedder` (`N = 1,986`, unpaired lexical-hash baseline):** `K = 20` `51.5%` (`[49.2%, 53.7%]`, `1,453 ms` avg, `$0.0099`/correct); OOD `K = 10` `49.9%`; `K = 20` + `--no-abstention` `47.3%`.
- **BEAM 100K Phase A (`N = 90` stratified across 10 categories, `gpt-4o`):** `45.6%` (`41/90`, `[35.6%, 55.6%]`). External Hindsight self-reports on larger BEAM tiers: `72.0%` (500K), `73.9%` (1M), `64.1%` (10M).
- **Deterministic cognitive micro-benchmarks (7 probes, 30 cases total):** `100.0%` across `consolidation-signal-preservation`, `decay-fidelity`, `hexaco-encoding-bias`, `scaling-profile`, `signal-ablation`, `spreading-activation-precision`, and `working-memory-capacity`.

</details>
