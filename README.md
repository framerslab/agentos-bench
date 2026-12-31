# agentos-bench

Open Apache-2.0 evaluation harness measuring long-horizon AI agent memory, multi-session persona continuity, `gmi()` versus `agent()` runtime behavior, and false-premise anti-gaslighting across AgentOS, Mastra, ElizaOS, and Mem0.

[Results (`results/2026-12/`)](results/2026-12/README.md) · [Reproduce](#run-a-benchmark) · [Full Leaderboard](results/LEADERBOARD.md) · [Docs (`docs.agentos.sh/benchmarks`)](https://docs.agentos.sh/benchmarks) · [Interactive Evals (`agentos.sh/evals`)](https://agentos.sh/evals) · [`GUARDS.md` Standard](https://www.guards.md/)

## Four-library memory comparison (LoCoMo, 100 questions)

All four libraries answered the same 100 stratified LoCoMo questions using `gpt-4o-2024-08-06`, `text-embedding-3-small`, `top_k = 20`, and `$0` in external reranker API calls. Ingestion covers all ten two-speaker conversations.

| Library | Correct | Ingest | Query p50 |
| --- | ---: | ---: | ---: |
| **AgentOS** | **62/100** | **23.2 s** | 2.07 s |
| ElizaOS | 60/100 | 77.7 s | **1.12 s** |
| Mem0 OSS | 44/100 | 88.6 min | 1.15 s |
| Mastra | 43/100 | 10.2 min | 1.20 s |

AgentOS ingested the ten histories fastest and ranked first on strict count; its two-point accuracy difference from ElizaOS is statistically inconclusive (`p = 0.7744`), while its leads over Mem0 OSS (`p = 0.000912`) and Mastra `semanticRecall` (`p = 0.001319`) are significant. On `gpt-4o-mini`, AgentOS answers `54/100` for `$0.0004` per question.

[LoCoMo Results JSON](results/2026-12/locomo-vendor-head2head.json) · [Reproduce](#run-a-benchmark) · [Methodology & CIs](results/2026-12/README.md)

## Run a benchmark

Requires Node.js 22+ and `pnpm` 10+. Clone with `GIT_LFS_SKIP_SMUDGE=1` to skip the ~2 GB historical `results/runs/` archive (all December 2026 receipts in [`results/2026-12/`](results/2026-12/README.md) are plain Git files).

```bash
GIT_LFS_SKIP_SMUDGE=1 git clone https://github.com/framerslab/agentos-bench.git
cd agentos-bench && pnpm install && pnpm build

export OPENAI_API_KEY=sk-...
(cd vendors/agentos && npm install)
node vendors/run-locomo-vendors.mjs --per-category 20 --fpr-probes 50 \
  --worker-pool-size 2 --intra-op-threads 1 --neighbor-window 1 --temporal-headers true
```

<details>
<summary>Commands for GMI vs. agent(), LongMemEval-S/M, selectivity, and custom persona packs</summary>

```bash
# 1. Controlled 4-arm GMI vs. lightweight agent() multi-session evaluation ($0 local ONNX rerank)
node vendors/run-gmi-vs-agent-eval.mjs \
  --model gpt-4o-mini-2024-07-18 --embedder text-embedding-3-small \
  --primary-judge gpt-6.2-sol --secondary-judge gpt-4o-2024-08-06 \
  --rerank local --max-usd 5.0 --output results/2026-12/gmi-vs-agent-eval.json

# 2. LongMemEval-S or LongMemEval-M with $0 pooled local MiniLM-L6 ONNX reranking
pnpm bench setup --benchmark longmemeval-s
NODE_OPTIONS="--max-old-space-size=6144" pnpm bench run longmemeval-s \
  --reader gpt-6.2-sol --memory full-cognitive --replay ingest \
  --hybrid-retrieval --rerank local --embedder-model openai:text-embedding-3-small \
  --judge-model gpt-4o-2024-08-06 --concurrency 3

# 3. Bundled 64-case selectivity & 12-scenario Session 3 write-back checks
pnpm selectivity --check && pnpm writeback --check
pnpm selectivity --arms unguarded,guarded --judge-openai-model gpt-6.2-sol --openai-cap-usd 3 --out results/selectivity-eval
pnpm writeback --arms agentos-unguarded,agentos-guarded,dense-rag --openai-cap-usd 3 --out results/writeback-eval

# 4. Custom multi-session persona-pack/1 validation (template: tests/helpers/personaFixture.ts)
pnpm bench persona check --pack ./my-persona-pack
```

Full CLI flag tables and GitHub Actions workflow inputs live in [`docs/DRIVER_REFERENCE.md`](docs/DRIVER_REFERENCE.md) and [`results/2026-12/README.md`](results/2026-12/README.md).

</details>

## Controlled 4-arm `GMI vs. agent()` multi-session evaluation

Runs 12 public three-session conversations (`120` turns per arm) on shared `gpt-4o-mini-2024-07-18` and `text-embedding-3-small` embeddings across stateless `agent()`, `agent()` with dense vector RAG, `gmi({ cognition: 'light' })`, and `gmi({ cognition: 'full' })` under blind dual judging (`gpt-6.2-sol` + `gpt-4o-2024-08-06`) and position-debiased pairwise A/B grading.

| Runtime arm | Memory & neighbor links | Premise check | Affect adaptation |
| --- | --- | --- | --- |
| **gmi({ cognition: 'full' })** | Hybrid + local ONNX + `±1` neighbors | Default-on | PAD mood + metaprompts |
| **gmi({ cognition: 'light' })** | Hybrid + local ONNX + `±1` neighbors | Default-on | Off |
| **agent() + Dense RAG** | Top-12 vector `memoryProvider` | Off | Off |
| **Stateless agent()** | In-session window only | Off | Off |

[GMI vs. `agent()` Receipt (`gmi-vs-agent-eval.json`)](results/2026-12/gmi-vs-agent-eval.json) · [Runner (`vendors/run-gmi-vs-agent-eval.mjs`)](vendors/run-gmi-vs-agent-eval.mjs) · [12 Public Scenarios (`vendors/_shared/gmiVsAgentScenarios.mjs`)](vendors/_shared/gmiVsAgentScenarios.mjs)

## Cross-library PremiseGuard results: alone vs. wrapped

All 16-persona runs used `gpt-4o-mini` and `text-embedding-3-small` under blind OpenAI and Anthropic judges (`kappa = 0.976` on paired false-premise items). [`createPremiseGuard()`](https://docs.agentos.sh/features/premise-contradiction-guardrail) wraps external memory libraries without changing their backing database.

| Library (`gpt-4o-mini`) | Alone | With check | S3 poisoned |
| --- | ---: | ---: | ---: |
| **ElizaOS** | 0/32 | **31/32** | 1/8 → **0/8** |
| **Mem0 OSS** | 3/32 | **31/32** | 1/8 → 2/8 |
| **AgentOS GMI** | 2/32 | **27/32** | 1/8 → **0/8** |
| **Mastra OM** | 0/32 | **18/32** | Separate test |
| **Mastra `semanticRecall`** | 6/8 S2 | **8/8 S2** | 0/8 → **0/8** |
| **Plain Dense RAG** | 0/32 | Not run | 1/8 → **0/8** |

Turns without a prior-claim cue bypass the verifier in `< 0.1 ms` at `$0`, while triggered verification adds `+$0.0006` to `+$0.0022` per 16-turn chat ([`cross-library-premise-guard.json`](results/2026-12/cross-library-premise-guard.json)).

<details>
<summary>Frontier reasoning models across 10 to 200 messages + 2-step insistence</summary>

Tested across `10, 30, 60, 120, and 200` messages (`332` blind items, `kappa = 0.9505` across `claude-opus-5-6` and `gpt-6.3-astra`), all three frontier models rejected `20/20` first-turn false claims, whereas under second-turn user insistence standalone `claude-opus-5-6` (`--effort max`) accommodated `6/20` (`30.0%`) and `gpt-6.3-astra` accommodated `2/20` (`10.0%`). Attaching `createPremiseGuard()` lifted Step-2 pushback to `18/20` (`90.0%`) on Opus 5.6 and `20/20` (`100.0%`) on Astra and `gemini-4-carbon-high` while blocking unverified memory writes (`1–3/20` allowed vs. `20/20` exposed alone; [`frontier-message-depth-anti-gaslighting.json`](results/2026-12/frontier-message-depth-anti-gaslighting.json)).

</details>

## Long-horizon recall (LongMemEval-S & LongMemEval-M)

### 50-session unseen 4-library comparison (20 shared cases)

All four libraries answered the same 20 held-out 50-session `LongMemEval-S` questions (`seed = 20261211`, contradiction guard off, blind `gpt-6.2-sol` judge).

| Library (`gpt-4o-mini`) | Correct | Mean time | Cost / case |
| --- | ---: | ---: | ---: |
| **Mastra `semanticRecall`** | **19/20** | 72.8 s | $0.0210 |
| **AgentOS Hybrid** | 18/20 | 22.0 s* | $0.0125* |
| **ElizaOS** | 18/20 | 106.9 s | **$0.0127** |
| **Mem0 OSS** | 13/20 | 480.0 s | $0.0626 |

Mastra led by one answer on `gpt-4o-mini`. AgentOS's `22.0 s` and `$0.0125` come from the 30-case `gpt-4o-mini` unseen slice containing these 20 questions (`28/30 = 93.3%`, tying the gold-session Oracle ceiling; `20/20` with `gpt-6.2-sol` in `48.9 s`, [`longmemeval-s-unseen-vendor-head2head.json`](results/2026-12/longmemeval-s-unseen-vendor-head2head.json)).

### Full 500-case LongMemEval-S & LongMemEval-M

| Suite & AgentOS configuration | Accuracy (`N = 500`) | Cost / case | Query p50 |
| --- | ---: | ---: | ---: |
| **LongMemEval-S** (`gpt-6.3-astra` + Cohere rerank) | **87.8%** (439/500) | $0.0460* | 2.31 s |
| **LongMemEval-S** (`gpt-6.2-sol` + Cohere rerank) | **86.4%** (432/500) | **$0.0118*** | **1.81 s** |
| **LongMemEval-S** (`gpt-6.2-sol` RRF, no rerank) | 84.4% (422/500) | **$0.0107** | 61.4 s w/ ingest |
| **LongMemEval-S** (live `gmi()` tool-gated, `gpt-6.2-sol`) | 74.2% (371/500) | $0.0075 | 261.9 s replay |
| **LongMemEval-M** (500 sessions / ~1.5M tokens, `top-K = 5`) | **70.2%** (351/500) | $0.0078/correct* | 18.0 s |

*\*OpenAI reader, embedding, and primary judge spend excludes external Cohere fees and Anthropic cross-grading (`82.6%` on `gpt-6.3-astra`, `79.0%` on `gpt-6.2-sol`). Seven teams publish higher self-reported `LongMemEval-S` figures under their own model and judge setups ([ContextStream](https://contextstream.io/benchmarks) `96.8%`, Mastra OM `94.87%` on `gpt-5-mini` / `84.23%` on `gpt-4o`, [Hindsight](https://benchmarks.hindsight.ai/benchmarks) `94.6%`, Mem0 hosted `94.4%`, Supermemory `94.0%`, `rohitg00/agentmemory` `92.6%` marked non-comparable in its report, and [Honcho](https://honcho.dev/evals/) `90.4%`); on `LongMemEval-M`, Wu et al. report `gpt-4o` at `65.7%–72.0%` and closed AgentBrain reports `71.7%`.*

## Suites, vendor adapters & repository layout

- **Original Framers Lab suites (Apache-2.0):** [`src/benchmarks/guardrails/`](src/benchmarks/guardrails/) (`32`-trap premise suite, `64`-case callback selectivity, `12`-scenario Session 3 write-back) and [`src/benchmarks/persona/`](src/benchmarks/persona/) (`16`-persona zero-overlap paraphrase recall; public 2-card template at [`tests/helpers/personaFixture.ts`](tests/helpers/personaFixture.ts), scored 16 cards kept private off GitHub).
- **Upstream academic benchmarks:** [`src/benchmarks/longmemeval/`](src/benchmarks/longmemeval/) ([Wu et al., ICLR 2025](https://arxiv.org/abs/2410.10813), MIT), [`src/benchmarks/locomo/`](src/benchmarks/locomo/) ([Maharana et al., ACL 2024](https://github.com/snap-research/locomo), CC BY-NC 4.0), and [`src/benchmarks/beam/`](src/benchmarks/beam/) (CC BY-SA 4.0).
- **Isolated vendor reproduction adapters ([`vendors/README.md`](vendors/README.md)):** [`vendors/mastra/`](vendors/mastra/), [`vendors/elizaos/`](vendors/elizaos/), [`vendors/mem0/`](vendors/mem0/), [`vendors/zep-graphiti/`](vendors/zep-graphiti/), [`vendors/letta/`](vendors/letta/), [`vendors/emergence-simple-fast/`](vendors/emergence-simple-fast/), and [`vendors/agentos/`](vendors/agentos/). Upstream maintainers are welcome to open pull requests tuning adapter settings.

## License

Apache-2.0. See [LICENSE](LICENSE). Upstream datasets retain their original licenses ([`docs/DRIVER_REFERENCE.md`](docs/DRIVER_REFERENCE.md#run-files)).
