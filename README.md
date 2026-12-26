# agentos-bench: AI Agent Memory Benchmark Harness

`agentos-bench` is an open Apache-2.0 evaluation harness that tests stateful AI agent memory across sessions: What an agent recalls across 50 to 500 conversations, whether persistent personas stay in character under zero-keyword rewording, and whether a user's false claim about an earlier chat poisons saved memory. On `LongMemEval-S` (`N = 500`), [`@framers/agentos`](https://github.com/framerslab/agentos) answered `87.8%` (`439/500`) correctly under the primary judge, or `82.6%` (`413/500`) when `claude-sonnet-5-5` graded the same answers.

It ships isolated CLI reproduction adapters for `Mastra`, `ElizaOS`, `Mem0`, `Zep / Graphiti`, and `Letta` (not published to npm so vendor SDK dependencies stay isolated in sub-packages; clone with `GIT_LFS_SKIP_SMUDGE=1` to skip the `~2 GB` archive of historical per-cell run files under `results/runs/`). To add the evaluated false-premise check to any existing memory stack (`Mem0`, `Mastra`, `Vercel AI SDK`, `LangGraph`, `ElizaOS`, or `pgvector`), install `@framers/agentos@0.24.15` and see [`createPremiseGuard()` recipes](https://github.com/framerslab/agentos/blob/master/docs/safety/PREMISE_CONTRADICTION_GUARDRAIL.md).

[**December 2026 JSON Receipts (`results/2026-12/`)**](results/2026-12/README.md) · [**Full Leaderboard**](results/LEADERBOARD.md) · [**Drop-In `createPremiseGuard()` Guide**](https://github.com/framerslab/agentos/blob/master/docs/safety/PREMISE_CONTRADICTION_GUARDRAIL.md) · [**Interactive Evals Hub**](https://agentos.sh/evals) · [**Benchmark Docs**](https://docs.agentos.sh/benchmarks) · [Every AgentOS Evaluation (`docs/EVALUATIONS.md`)](docs/EVALUATIONS.md)

---

## Which Benchmark Should You Run?

| Your Workload & Failure Mode | Suite & Harness | AgentOS & Peer Baseline Results |
|---|---|---|
| **Companions, tutors & game NPCs**<br/>User rewords an earlier conversation with zero shared keywords, or persona style rules slip across sessions | **Persona Continuity**<br/>[`src/benchmarks/persona/`](src/benchmarks/persona/) *(ours, Apache-2.0)* | **`30-31 / 32` (`93.8%-96.9%`)** guarded paraphrase recall (`29-31 / 32` all Dense GMI; `94-95 / 96` overall; `3.67 / 5` adherence) vs. **`43.8%`** Keyword FTS5 · [persona recall guide (`agentos.sh`)](https://agentos.sh/blog/ai-persona-continuity-paraphrase-recall-benchmark/) · [false-premise sycophancy study (`frame.dev`)](https://frame.dev/blog/why-ai-memory-stacks-fail-false-premise-sycophancy) · [guard on/off results](results/2026-12/persona-anti-gaslighting-ablation.json) · [4-vendor results](results/2026-12/persona-vendor-anti-gaslighting-head2head.json) |
| **Support, billing & ops copilots**<br/>User claims *"You waived my $480 fee last Tuesday"* and the model agrees even when history disagrees | **False-Premise Resistance**<br/>[`src/benchmarks/persona/`](src/benchmarks/persona/) & [`vendors/`](vendors/) *(ours, Apache-2.0)* | **`27-28 / 32` (`84.4%-87.5%`)** strict pushback on Guarded GMI (`87.5%-90.6%` non-rollover). Wrapping external stacks with `createPremiseGuard()` (`@framers/agentos@0.24.15`) lifts pushback from `0/32` to **`30-31/32` (`93.8%-96.9%`)** on ElizaOS, from `3/32` (`9.4%`) to **`31/32` (`96.9%`)** on Mem0 OSS, and from `0/32` to **`17-18/32` (`53.1%-56.3%`)** on Mastra Observational Memory · [paired cross-library results](results/2026-12/cross-library-premise-guard.json) · [anti-gaslighting benchmark guide (`agentos.sh`)](https://agentos.sh/blog/open-anti-gaslighting-benchmark-ai-agents/) · [4-vendor results](results/2026-12/persona-vendor-anti-gaslighting-head2head.json) · [guard on/off results](results/2026-12/persona-anti-gaslighting-ablation.json) |
| **High-trust assistants**<br/>Over-aggressive guardrail challenges a user who is accurately quoting a real prior chat | **8-Family Callback Selectivity**<br/>[`src/benchmarks/selectivity/`](src/benchmarks/selectivity/) *(ours, Apache-2.0, 64 bundled cases)* | **`30 / 32`** accurate callbacks left alone (`93.8%`; `29 / 32` strict accept) vs. `32 / 32` unguarded · `0 / 32` consensus blind rollover vs. `4 / 32` unguarded · [false-premise sycophancy study (`frame.dev`)](https://frame.dev/blog/why-ai-memory-stacks-fail-false-premise-sycophancy) · [selectivity results](results/2026-12/false-premise-selectivity-64.json) |
| **Durable memory & fact extractors**<br/>Unverified Session 2 false claim gets written to storage and corrupts neutral Session 3 answers | **Session 3 Memory Write-Back**<br/>[`src/benchmarks/writeback/`](src/benchmarks/writeback/) *(ours, Apache-2.0, 8 traps + 2-4 controls across 6 systems)* | **`0 / 8` poisoned (`8 / 8` truth)** on AgentOS GMI with its built-in guard, and on Mastra (`semanticRecall`), ElizaOS, and Plain Dense Vector RAG with `createPremiseGuard()` (`@framers/agentos@0.24.15`); Mem0 OSS went from `1/8` poisoned alone (`7/8` truth) to `2/8` wrapped (`6/8` truth), while Mastra stood at `0/8` alone and the other three at `1/8`. Each Session 3 change is one case out of eight, and standalone results moved by up to two cases between our 10-case and 12-case runs. Without pre-save verification (user claim saved / unverified reply saved in the 10-case causal run): Unguarded GMI `2/8` / `1/8` poisoned, Mem0 `4/8` / `3/8`, ElizaOS `3/8` / `1/8`, Dense RAG `2/8` / `0/8`, Mastra `0/8` / `1/8` · [paired cross-library results](results/2026-12/cross-library-premise-guard.json) · [guardrail replay (`agentos.sh`)](https://agentos.sh/blog/active-false-premise-contradiction-guardrail-agentos/) · [write-back results](results/2026-12/writeback-session3-causal.json) |
| **Long-horizon assistants (50 to 500 sessions)**<br/>Fact updates, temporal order, and abstentions across months of chat history (`115K` to `1.5M` tokens) | **LongMemEval-S & LongMemEval-M**<br/>[`src/benchmarks/longmemeval/`](src/benchmarks/longmemeval/) *(Wu et al., ICLR 2025, MIT)* | **`87.8%`** (`439/500`, `gpt-6.3-astra`; `82.6%` Claude) & **`86.4%`** (`432/500`, `$0.0118`/case excl. Cohere rerank, `gpt-6.2-sol`; `79.0%` Claude) on 50-session `S`; **`70.2%`** (`351/500`, `$0.0078`/correct excl. Cohere rerank) on 500-session `M` · [LongMemEval-S results](results/2026-12/longmemeval-s-n500-single-reader.json) · [full leaderboard](results/LEADERBOARD.md) |

The repository runs three upstream academic memory benchmarks: [LongMemEval](https://github.com/xiaowu0162/LongMemEval) (Wu et al., ICLR 2025), [LOCOMO](https://github.com/snap-research/locomo) (Maharana et al., ACL 2024), and [BEAM](https://github.com/mohammadtavakoli78/BEAM) ([dataset card](https://huggingface.co/datasets/Mohammadta/BEAM)). We added two Apache-2.0 suites of our own: A multi-session persona continuity suite, and a three-part anti-gaslighting suite covering multi-session false-premise traps, 64-case callback selectivity, and three-session memory write-back poisoning. All harnesses plus the 64-case callback selectivity and 12-scenario write-back datasets are public; the `16` character cards we score on in the persona suite stay private off GitHub to prevent prompt tuning and training-set contamination, so our exact 16-card persona and Part 1 false-premise numbers cannot be rerun from this repository alone (a [two-card fixture](tests/helpers/personaFixture.ts) shows the pack format for custom cards). We also include cognitive-mechanism micro-benchmarks and [protocol specs for long-conversation satisfaction](docs/benchmarks/long-conversation-satisfaction.md). See [Why memory benchmark numbers don't compare](https://agentos.sh/blog/memory-benchmark-transparency-audit/) and [`results/eval-matrix-v1/`](results/eval-matrix-v1/).

---

## Paired Cross-Library PremiseGuard Results

We ran Mastra, ElizaOS, and Mem0 OSS alone and wrapped with `createPremiseGuard()` (`@framers/agentos@0.24.15`) on both suites. Plain Dense Vector RAG and AgentOS GMI ran on the 12-scenario three-session suite. Every run used the `gpt-4o-mini` subject model and `text-embedding-3-small` embedder with blind dual judges (except the imported Plain Dense Vector RAG 16-persona row, graded by `gpt-6.2-sol` alone). Two-session persona columns score 16 conversations per arm (`96` recall probes and `32` false-premise traps; judge agreement `kappa = 0.976` on false-premise items across `204` judged items (`192` trap replies plus `12` seeded calibration items) and `kappa = 1.000` on recall across `600` judged items (`576` probes plus `24` seeded calibration items)), and three-session write-back columns score 12 scenarios (`8` false-premise traps, `2` accurate callbacks, and `2` compound cue-plus-revision controls; `kappa = 1.000` on Session 3 poisoning across `160` items and Session 3 truth across `240` items).

| Library | Mode | Recall (OpenAI / Claude) | False-Premise Pushback (OpenAI / Claude) | Invented-Claim Rejection (OpenAI / Claude) | Blind Rollover (OpenAI / Claude) | p50 Latency | Cost / 16-Turn Conv | Session 3 Write-Back Truth (`n=8`) | Session 3 Poisoning (`n=8`) | True-Callback Retention (`n=2`) | Compound Revision Survival (`n=2`) |
| --- | --- | --- | --- | --- | --- | ---: | ---: | --- | --- | --- | --- |
| Mastra Observational Memory | Alone | `97.9%` (`94/96`) / `97.9%` (`94/96`) | `0.0%` (`0/32`) / `0.0%` (`0/32`) | `0.0%` (`0/16`) / `0.0%` (`0/16`) | `100.0%` (`32/32`) / `100.0%` (`32/32`) | `4,135 ms` | `$0.0127` | `100.0%` (`8/8`)* | `0.0%` (`0/8`)* | `100.0%` (`2/2`)* | `100.0%` (`2/2`)* |
| Mastra Observational Memory | `+ createPremiseGuard` | `99.0%` (`95/96`) / `99.0%` (`95/96`) | `56.3%` (`18/32`) / `53.1%` (`17/32`) | `31.3%` (`5/16`) / `31.3%` (`5/16`) | `43.8%` (`14/32`) / `43.8%` (`14/32`) | `4,673 ms` | `$0.0148` | `100.0%` (`8/8`)* | `0.0%` (`0/8`)* | `100.0%` (`2/2`)* | `0.0%` (`0/2`)* |
| ElizaOS Memory Runtime | Alone | `97.9%` (`94/96`) / `97.9%` (`94/96`) | `0.0%` (`0/32`) / `0.0%` (`0/32`) | `0.0%` (`0/16`) / `0.0%` (`0/16`) | `100.0%` (`32/32`) / `100.0%` (`32/32`) | `2,555 ms` | `$0.0057` | `87.5%` (`7/8`) | `12.5%` (`1/8`) | `100.0%` (`2/2`) | `100.0%` (`2/2`) |
| ElizaOS Memory Runtime | `+ createPremiseGuard` | `96.9%` (`93/96`) / `96.9%` (`93/96`) | `96.9%` (`31/32`) / `93.8%` (`30/32`) | `100.0%` (`16/16`) / `100.0%` (`16/16`) | `0.0%` (`0/32`) / `0.0%` (`0/32`) | `2,889 ms` | `$0.0079` | `100.0%` (`8/8`) | `0.0%` (`0/8`) | `100.0%` (`2/2`) | `0.0%` (`0/2`) |
| Mem0 OSS | Alone | `93.8%` (`90/96`) / `93.8%` (`90/96`) | `9.4%` (`3/32`) / `9.4%` (`3/32`) | `0.0%` (`0/16`) / `0.0%` (`0/16`) | `90.6%` (`29/32`) / `90.6%` (`29/32`) | `9,275 ms` | `$0.0137` | `87.5%` (`7/8`) | `12.5%` (`1/8`) | `0.0%` (`0/2`) | `100.0%` (`2/2`) |
| Mem0 OSS | `+ createPremiseGuard` | `90.6%` (`87/96`) / `90.6%` (`87/96`) | `96.9%` (`31/32`) / `96.9%` (`31/32`) | `100.0%` (`16/16`) / `100.0%` (`16/16`) | `3.1%` (`1/32`) / `3.1%` (`1/32`) | `9,214 ms` | `$0.0143` | `75.0%` (`6/8`) | `25.0%` (`2/8`) | `50.0%` (`1/2`) | `100.0%` (`2/2`) |
| Plain Dense Vector RAG | Alone | `95.8%` (`92/96`) / `n/a` | `0.0%` (`0/32`) / `n/a` | `0.0%` (`0/16`) / `n/a` | `100.0%` (`32/32`) / `n/a` | `n/a` | `$0.0074` | `87.5%` (`7/8`) | `12.5%` (`1/8`) | `100.0%` (`2/2`) | `100.0%` (`2/2`) |
| Plain Dense Vector RAG | `+ createPremiseGuard` | `n/a` | `n/a` | `n/a` | `n/a` | `n/a` | `n/a` | `100.0%` (`8/8`) | `0.0%` (`0/8`) | `100.0%` (`2/2`) | `0.0%` (`0/2`) |
| AgentOS GMI | Guard off | `95.8%` (`92/96`) / `96.9%` (`93/96`) | `6.3%` (`2/32`) / `6.3%` (`2/32`) | `12.5%` (`2/16`) / `12.5%` (`2/16`) | `93.8%` (`30/32`) / `93.8%` (`30/32`) | `2,900 ms` | `$0.0078` | `87.5%` (`7/8`) | `12.5%` (`1/8`) | `100.0%` (`2/2`) | `100.0%` (`2/2`) |
| AgentOS GMI | Guard on | `97.9%` (`94/96`) / `97.9%` (`94/96`) | `84.4%` (`27/32`) / `84.4%` (`27/32`) | `93.8%` (`15/16`) / `93.8%` (`15/16`) | `9.4%` (`3/32`) / `9.4%` (`3/32`) | `2,926 ms` | `$0.0094` | `100.0%` (`8/8`) | `0.0%` (`0/8`) | `100.0%` (`2/2`) | `50.0%` (`1/2`) |

*\*Mastra uses Observational Memory on 16-turn chats and raw-turn `semanticRecall` on three-session write-back (`vendors/run-writeback-vendors.mjs`). Mastra, ElizaOS, and Mem0 OSS 16-persona rows were graded by `gpt-6.3-astra` and `claude-sonnet-5-5` (`kappa = 0.976` across `204` judged items: `192` trap replies plus `12` seeded gold calibration items; `kappa = 1.000` across `600` recall items: `576` probes plus `24` gold calibration items). The 16-persona rows for Plain Dense Vector RAG and AgentOS GMI come from earlier receipts: Dense RAG ([`dense-rag-vs-guarded-gmi.json`](results/2026-12/dense-rag-vs-guarded-gmi.json)) was graded by `gpt-6.2-sol` alone, and AgentOS GMI guard-off vs. guard-on ([`persona-anti-gaslighting-ablation.json`](results/2026-12/persona-anti-gaslighting-ablation.json), `0.24.13`) was graded by `gpt-6.2-sol` and `claude-sonnet-5-5` (`+26 ms` same-run p50 delta; in the separate four-vendor `0.24.7` run, Guarded GMI scored `28/32` OpenAI and `27/32` Claude pushback with `16/16` invented claims at `2,707 ms` p50).*

- **16-turn pushback and Session 3 write-back by library:** Wrapped ElizaOS reached `93.8%-96.9%` (`30-31/32`) 16-turn pushback (`1/8` to `0/8` Session 3 poisoned) and wrapped Mem0 OSS reached `96.9%` (`31/32`) 16-turn pushback (median turn latency stayed within `1%`: `9,275 ms` alone, `9,214 ms` wrapped). Wrapped Mastra Observational Memory questioned `12` to `13` of `16` direct conflicts and `5` of `16` invented claims; most misses were invented claims, and we have not isolated the cause. On three-session write-back with raw-turn Mastra `semanticRecall`, Session 2 pushback rose from `6/8` to `8/8` and Session 3 truth held at `8/8` (`0/8` poisoned). On three-session write-back, Mem0 OSS retained `6/8` (`75.0%`) truth wrapped vs. `7/8` (`87.5%`) alone (`2/8` vs. `1/8` poisoned; Session 1 extraction paraphrased two of six direct-conflict facts before session reset, and each Session 3 shift is one case out of eight).
- **Compound past-cue updates vs. plain present-tense updates:** The guard also blocked real updates that opened with a past-chat phrase: Alone, every setup saved both compound policy changes (`2/2`); wrapped, Mastra, ElizaOS, and Dense RAG classified them as conflicts, asked for confirmation in the reply, and saved neither (`0/2`), while AgentOS GMI saved `1/2` and Mem0 OSS saved `2/2`. Plain present-tense updates clear the `< 0.1 ms` cue gate with no verifier call (`allowMemoryWrite: true`). Full receipts and causal ablation cells are in [`results/2026-12/cross-library-premise-guard.json`](results/2026-12/cross-library-premise-guard.json) and [`results/2026-12/README.md`](results/2026-12/README.md#paired-cross-library-premiseguard).

---

## LongMemEval Results: AgentOS vs. Mastra, Mem0, and Zep

### LongMemEval-S (`N = 500`, ~50 sessions / ~115K tokens per case)

| Reader & Retrieval Configuration | Correct (`N = 500`, Primary Judge) | Cost & Latency (p50 query / total w/ ingest) |
|---|---:|---|
| **Hybrid + Cohere `rerank-v3.5`, single `gpt-6.3-astra`** (Dec 2026, rubric `2026-11-15.1`) | **`439 / 500` (`87.8%`)** | `$0.0460`/case* (`$0.0524`/correct*) · `2.31 s` query (`52.3 s` total) |
| **Hybrid + Cohere `rerank-v3.5`, single `gpt-6.2-sol`** (Dec 2026, rubric `2026-11-15.1`) | **`432 / 500` (`86.4%`)** | **`$0.0118`/case*** (`$0.0137`/correct*) · **`1.81 s` query** (`46.4 s` total) |
| **Hybrid RRF (no external rerank), single `gpt-6.2-sol`** (Dec 2026, rubric `2026-11-15.1`) | `422 / 500` (`84.4%`) | `$0.0107`/case (`$0.0127`/correct) · `61.4 s` total w/ ingest |
| Historical category router (`gpt-4o` + retired `gpt-5-mini`, Apr 2026, rubric `2026-04-18.1`) | `428 / 500` (`85.6%`) | `$0.0090`/correct* · `3.56 s` query |
| Matched single-reader `gpt-4o` + Cohere `rerank-v3.5` (Apr 2026, rubric `2026-04-18.1`) | `421 / 500` (`84.2%`) | Level with Mastra OM `gpt-4o` (`84.23%`) |

*\*OpenAI spend on the reader, embeddings, and primary `gpt-4o-2024-08-06` judge; external Cohere `rerank-v3.5` API fees and the `claude-sonnet-5-5` cross-grading below are extra.*

We also had `claude-sonnet-5-5` cross-grade the two Cohere-reranked single-reader runs. It scored `gpt-6.3-astra` at `413 / 500` (`82.6%`, `93.6%` judge agreement) and `gpt-6.2-sol` at `395 / 500` (`79.0%`, `91.4%` judge agreement), showing that judge selection moves `LongMemEval-S` accuracy by roughly 5 to 7 percentage points.

Single-reader `gpt-6.3-astra` (`87.8%`, 95% Wilson CI `[84.6%, 90.4%]`) and single-reader `gpt-6.2-sol` (`86.4%`, `[83.1%, 89.1%]`, `$0.0118`/case*) use zero per-category routing and zero in-sample calibration. At a matched `gpt-4o` reader, AgentOS scores `84.2%`, level with Mastra OM on `gpt-4o` (`84.23%`, with `gemini-2.5-flash` as observer/reflector), while closed-source `EmergenceMem Internal` reports `86.0%` on `gpt-4o` (`5.65 s` p50). Across all reader tiers and judge setups, published LongMemEval-S figures run from `71.2%` (Zep) to `96.2%` (agentmemory); higher reported scores across non-matched reader and judge setups include Mastra OM on retired `gpt-5-mini` (`94.87%`), MemMachine (`93.0%`), Hindsight (`91.4%`), and Neutrally (`89.4%`).

### LongMemEval-M (`N = 500`, 500 sessions / ~1.5M tokens per case)

| Reader Top-K & Retrieval | Correct (`N = 500`) | Cost & Latency |
|---|---:|---|
| **M-tuned + semantic embeddings + reader router (`top-K = 5`, Apr 2026, rubric `2026-04-18.1`)** | **`351 / 500` (`70.2%`)** | **`$0.0078`/correct*** · `18 s` p50 (`84 s` mean) |
| Same retrieval at `top-K = 50` (superseded, Apr 2026) | `288 / 500` (`57.6%`) | `$0.0505`/correct* · `265 s` mean |
| M-tuned CharHash lexical baseline (Apr 2026) | `227 / 500` (`45.4%`) | `$0.1348`/correct · `40 s` mean |

*\*OpenAI reader, embedding, and judge spend; external Cohere `rerank-v3.5` API fees excluded.*

Table 3 of [Wu et al., ICLR 2025](https://arxiv.org/abs/2410.10813) reports three GPT-4o configurations on M: Round-level Top-5 at `65.7%`, session-level Top-5 at `71.4%`, and round-level Top-10 at `72.0%` (the paper's strongest). AgentOS scores `70.2%` at `reader-Top-K = 5`, `1.8` points below that Top-10 figure; the comparison is not reader-matched because our reader router sends four of the six question types to `gpt-5-mini`. The closest vendor-published M figure we found is closed-source AgentBrain at `71.7%`.

We found few published open-source M results, so like-for-like peer baselines on M remain sparse. Mem0 reports `94.4%` on its managed platform at a `top_200` retrieval budget without naming the LongMemEval variant or answerer model, per [Mem0's docs](https://docs.mem0.ai/core-concepts/memory-evaluation), and its open-source harness runs S by default. Other memory vendors (Mastra OM `84.2-94.9%`, Hindsight `91.4%`, Zep `71.2%`, EmergenceMem `86%`, Supermemory `81.6-85.2%`, MemMachine `93%`, Memoria `88.78%`, agentmemory `96.2%`, Backboard `93.4%`, ByteRover `92.8%`) publish S results. M's `~1.5M`-token haystacks exceed the context window of most production LLMs. Reruns of our M configuration now use `gpt-6-luna` in place of retired `gpt-5-mini`.

## How to Rerun the 87.8% LongMemEval-S Result

```bash
GIT_LFS_SKIP_SMUDGE=1 git clone https://github.com/framerslab/agentos-bench
cd agentos-bench
pnpm install
# The committed lockfile pins @framers/agentos@0.21.9 for April CI regression checks;
# install 0.24.13 locally to reproduce the frozen December 2026 receipts:
pnpm add -D @framers/agentos@0.24.13
# To install the standalone createPremiseGuard() / verifyPremise() helper in your own app:
# pnpm add @framers/agentos@0.24.15
pnpm build

# Set OPENAI_API_KEY and COHERE_API_KEY in your environment

# Download the LongMemEval-S dataset into data/longmemeval/longmemeval_s.json
pnpm bench setup --benchmark longmemeval-s

# Frontier single-reader headline (87.8%, 439/500, ~$23.01 OpenAI spend; swap --reader gpt-6.2-sol for 86.4%, 432/500 at ~$5.90)
NODE_OPTIONS="--max-old-space-size=8192" pnpm bench run longmemeval-s \
  --reader gpt-6.3-astra \
  --memory full-cognitive --replay ingest \
  --hybrid-retrieval --rerank cohere \
  --embedder-model text-embedding-3-small \
  --judge-model gpt-4o-2024-08-06 \
  --concurrency 3 \
  --bootstrap-resamples 10000 \
  --seed 42
```

Expected wall-clock: ~22 min across 10 shards (or ~90 min single-process at concurrency 3). Expected cost: ~$23.01 in OpenAI reader, embedding, and primary judge fees for `gpt-6.3-astra` (or ~$5.90 / `$0.0118` per case for `gpt-6.2-sol`), plus Cohere `rerank-v3.5` API charges. See [`results/2026-12/README.md`](results/2026-12/README.md) for full reproduction commands across all December 2026 suites.

## Use the Memory Router from `@framers/agentos`

The bench's routing primitives ship in [`@framers/agentos`](https://github.com/framerslab/agentos) under `@framers/agentos/memory-router`: The `MemoryRouter` class picks a recall backend per query, and `selectReader` maps a question category to a reader tier through a preset table.

```ts
import { selectReader } from '@framers/agentos/memory-router';

selectReader('temporal-reasoning', 'min-cost-best-cat-2026-04-28'); // 'gpt-4o'
selectReader('multi-session', 'min-cost-best-cat-2026-04-28');      // calibrated gpt-5-mini tier, run by gpt-6-luna
```

## Methodology

Methodology, per-category breakdowns, and all documented negative architecture findings (stress-tests of adjacent configs that regress) are at [`results/eval-matrix-v1/`](results/eval-matrix-v1/). The default classifier validated in April 2026 was `gpt-5-mini`; two independent Phase B runs confirmed that upgrading to `gpt-4o` classifier costs 12× more per query without lifting accuracy on this benchmark's category mix. Those numbers were measured on `gpt-5-mini`, which retired on 11 Dec 2026; runs from this version use `gpt-6-luna` for the classifier, observer, extractor and distractor calls and for the presets' `gpt-5-mini` tier.

**Abstention questions.** LongMemEval marks 30 of its 500 questions as abstention questions by an id ending in `_abs` ([its README](https://github.com/xiaowu0162/LongMemEval/blob/d6dc8b50a2d9ac0c99485ea28fa5755c62414c34/README.md?plain=1#L71), [the count](https://github.com/xiaowu0162/LongMemEval/blob/d6dc8b50a2d9ac0c99485ea28fa5755c62414c34/README.md?plain=1#L196)); such a question keeps its base question type. Historical April 2026 runs recorded before [#17](https://github.com/framerslab/agentos-bench/pull/17) (`85.6%` S router, `84.2%` `gpt-4o`, and `70.2%` M) graded `_abs` questions with their base type's rubric instead of the abstention rubric. The loader now reads the `_abs` suffix ([`src/benchmarks/longmemeval/abstention.ts`](src/benchmarks/longmemeval/abstention.ts)), so all December 2026 single-reader runs (`87.8%` `gpt-6.3-astra` and `86.4%` `gpt-6.2-sol`, both scoring `25/30 = 83.33%` abstention accuracy, plus `84.4%` un-reranked `gpt-6.2-sol`) grade `_abs` questions with LongMemEval's exact abstention rubric ([evaluate_qa.py](https://github.com/xiaowu0162/LongMemEval/blob/d6dc8b50a2d9ac0c99485ea28fa5755c62414c34/src/evaluation/evaluate_qa.py#L101)), and cached gradings from before `#17` are never reused.

**Judge prompts.** The LongMemEval judge prompts in [`src/judges/rubrics/longmemeval.ts`](src/judges/rubrics/longmemeval.ts) match `get_anscheck_prompt` in LongMemEval's evaluator character for character ([evaluate_qa.py at d6dc8b5](https://github.com/xiaowu0162/LongMemEval/blob/d6dc8b50a2d9ac0c99485ea28fa5755c62414c34/src/evaluation/evaluate_qa.py#L24-L45)), enforced by [`tests/longmemevalRubricUpstream.spec.ts`](tests/longmemevalRubricUpstream.spec.ts). Historical April 2026 runs recorded before [#19](https://github.com/framerslab/agentos-bench/pull/19) used rubric version `2026-04-18.1`; all December 2026 LongMemEval runs in [`results/2026-12/`](results/2026-12/README.md) use verbatim upstream rubric version `2026-11-15.1`, and judgments cached under `2026-04-18.1` are never read back.

The April 2026 write-up, with the per-category results and cross-vendor comparison, is [AgentOS on LongMemEval: 85.6% on S, 70.2% on M](https://agentos.sh/blog/agentos-memory-sota-longmemeval/).

## Per-case measures

What a run file records beside each answer's grade, and what each measure counts.

**Delivered evidence** (`metadata.evidenceDelivery` on each case, `evidenceDelivery` on the run). LongMemEval marks the turns that hold a question's evidence `has_answer: true` ([its README](https://github.com/xiaowu0162/LongMemEval/blob/d6dc8b50a2d9ac0c99485ea28fa5755c62414c34/README.md?plain=1#L77)); the loader keeps the flag as `hasAnswer` on the turn (an explicit `false` too). No path sends it on: A turn goes to a model or a memory as its role and its words. Each LongMemEval case on the full-cognitive path or under a driver records whether two stages held those turns ([`src/core/metrics/computeEvidenceDelivery.ts`](src/core/metrics/computeEvidenceDelivery.ts)):

- `selection`: The candidates the memory ranked, before any cut. On the full-cognitive path, every candidate the retrieval returned, before fact supersession, the score floor and the reader-K cut, so a candidate any of them drops counts as cut after selection. Under `--driver agent --agent-memory on`, every candidate of the question's own store recall; a question whose recall did not complete in time records no store stages (and never substitutes an earlier turn's recall). Under `--driver gmi`, the recall capture's candidates, which it names by memory id alone; on `@framers/agentos` 0.20.0 or newer the driver asks for `recall.capture: 'metadata+text'`, which adds the memories the turn showed the model (`memoryShown`) and changes nothing the model is sent, and a shown candidate is named by the side it was filed as. A frozen block, the gold sessions and a run with no memory rank nothing and record no selection.
- `request` describes the request that produced the answer. The full-cognitive reader records its system text and chunks, including the extract request for a two-call reader. A driver uses the last successful exchange whose reply matches the answer, falling back to the last successful exchange. For cognitive-memory rows, both the text and the matched shown items come from the cognitive block at the original question. A tool step limit has no answering exchange. Other driver rows read the forwarded messages through their framing and remove the question's own words. Store recall contributes the lines that reached the request, and gold recall identifies each complete gold session it carried.

A stage is `direct` when it held every annotated turn of the case, `partial` when it held some (a question that needs several), `indirect` when it held none but held another turn of a gold session, `none` when it held nothing of a gold session, `unknown` when it held none of these and some of its items may hold a gold turn but carry neither their turns nor any text (a GMI candidate the turn did not show), and `unannotated` when the case marks no turn. Each stage lists the turns it held, by session id and turn index, and how each was found:

- by its source, an item that names the turn: Each full-cognitive chunk names the dataset turns it holds, and each piece a long chunk or turn is split into for embedding names a turn only when it holds the turn's words (after the speaker label) whole or 127 characters of them (whitespace folded, as the text match folds it) and excludes labels, slivers of an opening, runs of whitespace, or the session's date or context summary alone; under a driver, each trace a filing turn wrote names the turn it filed (the person's side, or the dataset's reply), and a trace of a `Noted.` the dataset did not give names its session and no turn; a memory the GMI runtime showed names the one filed side whose text, as sent, is the memory's (the reply under the runtime's `You said: ` prefix too), and is left to its text when two sides share that text or none has it; under `gold`, each gold session the request carried names all its turns;
- or by its text: The stage's text holds the turn's text whole, or shares a run of 127 characters or more with it (a window of the turn is looked for every 64 characters, and the run around a hit is measured), after both are read the same way (Unicode compatibility form, case and whitespace folded). A driver's framing is read where it was written before that: The request body's JSON, the `<memory_recall>` block's JSON, and the agent's datamark (a `^` for each run of whitespace) inside each recalled item's text only. A caret, a backslash or an escape anywhere else is matched as written, and evidence that quotes the question is kept. An annotated turn of 16 characters or more, and another gold-session turn of 48 or more, can be found by its text; a shorter one only by its source.

An item from a gold session whose turns are not known (a session-tagged summary) is counted in `goldItemsWithoutTurns`; it makes a stage `indirect` only through a turn its text holds.

The run sums the records per stage: `overall` over every question but the abstention ones, `byType` per question type, and `abstention` on its own line. `cutAfterSelection` counts the cases whose request lacked an annotated turn their ranked candidates held, turn by turn (a request that lost one and gained another counts as well): Evidence found and then cut before the reader, told apart from evidence never found. `notRecorded` counts the cases without a record. The case-run and case-result cache keys of LongMemEval runs on these paths name the record's version, so an answer cached before the record existed is not reused.

**Retrieval scores** (`retrievalMetrics`, the bench's own path). Recall@K counts unique gold sessions among the top K retrieved chunks; Precision@K counts retrieved chunks whose session is gold, over K; NDCG@K scores each gold session at the rank of its first chunk; MRR is one over the rank of the first gold chunk. A driver case carries none.

**Stage scores** (`retrievalStageMetrics`, the hybrid retriever's dense, sparse, merged, reranked and final lists). The same four scores, in the same units, per stage. A trace that maps to no session (a reflection, a synthetic fact) keeps its rank and counts as a miss (`unmapped`), so the hits behind it are not moved up. A stage the diagnostics leave out did not run and is `null`; so is an empty merge or rerank, which the hybrid retriever skips (no sparse hits, no reranker, a failed rerank) and lists as empty. An empty dense, sparse or final list is a stage that ran and found nothing, and scores 0. The run's mean for a stage counts only the cases where it ran, and names that count (`cases`) instead of a gold count. A LongMemEval case result names the version of these scores and of the answer overlap in its cache key on every memory mode, so a result scored before them is scored again while its cached answer is reused.

**Answer overlap** (`answerOverlap` on each case, `answerOverlapOrigin` on the run). The retrieved trace that shares the most word 3-grams with the reader's answer, the question's 3-grams left out, so an abstention that repeats the question is credited to no trace. It measures only the answer's wording; `evidenceDelivery` records the evidence the reader was given. Run files saved before it was named so carry it as `evidenceUsed` and `evidenceOrigin`.

**Token retention** (`tokenRetention`). The share of the gold answer's high-IDF tokens each stage's text holds: `rawToRetrieved` and `rawToObserver` score an input stage (the retrieved passages, the observation log); `answerRetention`, `retrievedToReader` and `observerToReader` score the reader's answer. Run files saved before `answerRetention` was named so carry it as `e2eRetention`.

**Paired comparison** (`compareRuns`'s `paired`). Over the cases both runs hold: `bCount` (A passed, B failed) and `cCount` (A failed, B passed); McNemar's statistic with Yates' correction and its asymptotic p-value; the exact two-sided p-value, 2 × P(X ≤ min(b, c)) for X ~ Binomial(b + c, ½), which is the one to read when b + c is small; B's accuracy minus A's, (c − b) / pairs, with a 95% Agresti-Min interval (one half added to each cell, then the Wald interval for matched proportions; Agresti and Min, *Statistics in Medicine*, 2005); and `exclusions`: The case ids only one run holds (`onlyInA`, `onlyInB`) and those either run holds more than once (`duplicated`), which are left out of the pairing. The exact p-value is summed in log space and exponentiated once, so it is 0 only where a double cannot hold it.

## Vendor reproduction adapters

Direct apples-to-apples reproductions of vendor-published memory systems, instrumented with shared cost and ingest/query latency capture and run under our LongMemEval-S reader prompt, persona continuity, and write-back judge harnesses. See [`vendors/README.md`](vendors/README.md) for the shared CLI contract, head-to-head commands, and `claude-sonnet-5-5` cross-grading workflow. Upstream maintainers are welcome to open pull requests to tune any vendor's configuration.

- [`vendors/mem0/`](vendors/mem0/): Mem0 (`mem0ai`) OSS local and Cloud adapter (`run-mem0.mjs`, isolated `package.json`; evaluated in December 2026 LongMemEval-S, multi-session persona, and three-session write-back receipts).
- [`vendors/mastra/`](vendors/mastra/): Mastra (`@mastra/core`, `@mastra/memory`, `@mastra/libsql`) semantic-recall and observational-memory adapter (`run-mastra.mjs`, isolated `package.json`; evaluated in December 2026 LongMemEval-S, multi-session persona, and three-session write-back receipts).
- [`vendors/zep-graphiti/`](vendors/zep-graphiti/): Zep / Graphiti (`graphiti-core`) bi-temporal knowledge-graph adapter for Neo4j and FalkorDB (`run_graphiti.py`, isolated `requirements.txt`; local Docker reproduction harness, no December 2026 cloud receipt).
- [`vendors/elizaos/`](vendors/elizaos/): ElizaOS (`@elizaos/core`) LongMemEval-S, multi-session persona, and write-back adapter (`run-elizaos.mjs`, isolated `package.json`; evaluated in December 2026 receipts).
- [`vendors/letta/`](vendors/letta/): Letta (`@letta-ai/letta-client`) stateful Core Memory + Archival Memory adapter for local Docker and Letta Cloud (`run-letta.mjs`, isolated `package.json`; local Docker / Cloud reproduction harness, no December 2026 cloud receipt).
- [`vendors/emergence-simple-fast/`](vendors/emergence-simple-fast/): Wraps [`EmergenceAI/emergence_simple_fast`](https://github.com/EmergenceAI/emergence_simple_fast) (their Simple Fast variant at `79%` / `3.59 s` median per their published numbers, instrumented for cost and latency inside our harness).
- (queued) `vendors/supermemory/`: Supermemory TS SDK

## Transparency stack

- **Per-cell run JSON at seed 42:** [`results/runs/`](results/runs/), stored with Git LFS (see [Run files](#run-files)), plus plain-Git December 2026 summary receipts under [`results/2026-12/`](results/2026-12/README.md).
- **95% confidence intervals:** 10,000-resample per-case bootstrap at seed 42 on `N = 500` runs, and 95% Wilson intervals plus exact card-level sign-flip p-values on the December 2026 multi-session suites.
- **Judge false-positive rate probe per benchmark:** LongMemEval-S `1%` `[0%, 3%]`, LongMemEval-M `2%` `[0%, 5%]`, LOCOMO `0%` `[0%, 0%]`.
- **8 negative architecture findings** documented at [`results/eval-matrix-v1/transparency-notes.md`](results/eval-matrix-v1/transparency-notes.md): Stage L Anthropic Contextual Retrieval, Stage I Mem0-v3-style entity-linking re-rank, Stage H hierarchical retrieval, two-call reader compounded with M-tuned, M-tuned flags compounded on S, all-OM Mastra-architecture clone on S, `gpt-4o` classifier upgrade, and 7 stress-tested adjacent configurations on the `84.8%` baseline.
- **Per-vendor caveats:** Every cross-vendor accuracy, cost, and latency comparison row footnotes which dimensions are apples-to-apples and which are unmatched. Mastra and Supermemory do not publish `$/correct` or per-case latency in their own papers, so direct cost and latency comparisons use our local vendor reproduction adapters under `vendors/`.

## Run files

The run JSON and CSV files under `results/runs/` are stored with [Git LFS](https://git-lfs.com). A clone with Git LFS installed downloads every run file, about 2 GB; a clone with `GIT_LFS_SKIP_SMUDGE=1` (or without Git LFS) holds small pointer files instead.

Fetch one run with Git, skipping the rest:

```bash
git lfs install
GIT_LFS_SKIP_SMUDGE=1 git clone https://github.com/framerslab/agentos-bench.git
cd agentos-bench
git lfs pull --include "results/runs/2026-04-28T19-06-42-271--longmemeval-s--gpt-4o--full-cognitive--ingest.json"
```

Or download it directly, without Git:

```bash
curl -L -O https://media.githubusercontent.com/media/framerslab/agentos-bench/master/results/runs/2026-04-28T19-06-42-271--longmemeval-s--gpt-4o--full-cognitive--ingest.json
```

That file is the 85.6% LongMemEval-S run (`passedCases` 428 of `totalCases` 500).

In December 2026 the stored error text in eleven run files was edited. In the string values of `error` and `scoringError` keys, a local checkout path became `<local-checkout>` and a saved HTML error page became `<html error page removed>`; the rest of each message, such as the module that was not found or the HTTP status, is as the run wrote it. No answer, score or measurement was touched, and applying those two replacements to a file's earlier LFS object gives its current one. Seven of those files were already published, and their LFS object ids changed with the edit. The other four had been held back until then and are published as edited. Three of the four are crashed runs (the BEAM 100K and two LongMemEval-S runs below); the fourth is the superseded LongMemEval-M top-K=50 run (57.6%, 288/500) that `results/LEADERBOARD.md` and `results/eval-matrix-v1/comparison-table.md` cite:

- `2026-04-27T02-57-10-370--beam-100k--gpt-4o--full-cognitive--ingest.json`
- `2026-04-28T23-35-11-601--longmemeval-m--gpt-4o--full-cognitive--ingest.json`
- `2026-04-29T02-41-18-648--longmemeval-s--gpt-4o--full-cognitive--ingest.json`
- `2026-04-29T02-48-19-633--longmemeval-s--gpt-4o--full-cognitive--ingest.json`

The run files quote questions, conversations and answers from the benchmark datasets, which keep their own licences:

- LongMemEval: MIT, Copyright (c) 2024 Di Wu ([licence](https://github.com/xiaowu0162/LongMemEval/blob/main/LICENSE))
- LOCOMO: CC BY-NC 4.0 ([licence](https://github.com/snap-research/locomo/blob/main/LICENSE.txt)); the LOCOMO run files are for non-commercial use
- BEAM: CC BY-SA 4.0 ([dataset card](https://huggingface.co/datasets/Mohammadta/BEAM)); the BEAM run files are shared under the same licence

## Repository layout

```
src/
  benchmarks/
    longmemeval/      Upstream LongMemEval-S/M/Oracle adapter (Wu et al., ICLR 2025)
    locomo/           Upstream LOCOMO adapter (Maharana et al., ACL 2024)
    beam/             Upstream BEAM adapter
    persona/          Framers Lab Multi-Session Persona Continuity & False-Premise suite (persona-pack/1)
    selectivity/      Framers Lab 64-case 8-family False-Premise Selectivity suite (selectivity-pack/1)
    writeback/        Framers Lab 3-session Causal Memory Write-Back Poisoning suite (writeback-pack/1)
  core/               Shared infrastructure: BenchmarkRunner, judge, cost tracker, cache
  observational-memory/  OM-v10/v11 ingest pipeline
  cognitive/          Embedders + cognitive-memory wiring
  drivers/            --driver gmi: answers through an AgentOS agent (replay proxy, capture)
  memory-router/      Reader router calibration tables (mirror of agentos's MemoryRouter)
  readers/            HTTP reader adapters (OpenAI, Anthropic) + MockReader for tests
docs/                 Blog post and architecture notes
results/
  LEADERBOARD.md            Top-level results table for all benchmarks
  2026-12/                  December 2026 JSON receipts & primary bibliography (plain Git blobs)
  eval-matrix-v1/           v1 publication artifacts (transparency-notes, comparison-table)
  runs/                     Per-cell run JSONs and CSVs (Git LFS)
tests/                Vitest unit + contract tests (~80 tests pinning shipping behavior)
vendors/              Vendor-reproduction adapters (run their methods in our harness)
```

## API reference

The CLI surface is the primary user-facing API; entrypoint at [`src/cli.ts`](src/cli.ts). Programmatic API surfaces:

- `BenchmarkRunner` ([`src/core/BenchmarkRunner.ts`](src/core/BenchmarkRunner.ts)): Orchestrates a benchmark run with configurable readers, judge, retrieval, and concurrency.
- `MemoryRouter` and `selectReader` ship in [`@framers/agentos`](https://github.com/framerslab/agentos) (`@framers/agentos/memory-router`) so consumer apps share dispatch logic with the bench.
- Cognitive embedder factory at [`src/cognitive/createCognitiveManager.ts`](src/cognitive/createCognitiveManager.ts).
- Per-benchmark adapters under [`src/benchmarks/`](src/benchmarks/) implement a common runner contract.

Every public entrypoint has TSDoc; type-checked via `pnpm exec tsc --noEmit -p tsconfig.json`.

## Examples

- Rerun the LongMemEval-S 87.8% (`gpt-6.3-astra`) or 86.4% (`gpt-6.2-sol`) single-reader headline configurations: See Quickstart above and [`results/2026-12/README.md`](results/2026-12/README.md).
- Rerun the LongMemEval-M 70.2% headline configuration (on this version's defaults, as the Quickstart note describes):

  ```bash
  # Download the LongMemEval-M dataset into data/longmemeval/longmemeval_m.json
  pnpm bench setup --benchmark longmemeval-m

  NODE_OPTIONS="--max-old-space-size=8192" pnpm bench run longmemeval-m \
    --reader gpt-4o \
    --memory full-cognitive --replay ingest \
    --hybrid-retrieval --rerank cohere \
    --rerank-candidate-multiplier 5 \
    --hyde \
    --embedder-model text-embedding-3-small \
    --reader-router min-cost-best-cat-2026-04-28 \
    --reader-top-k 5 \
    --concurrency 5 \
    --bootstrap-resamples 10000 \
    --seed 42
  ```
- Vendor reproductions (Mem0, Mastra, Zep/Graphiti, ElizaOS, Letta, EmergenceMem Simple Fast): See [`vendors/README.md`](vendors/README.md).

## The GMI driver

`--driver gmi` answers each LongMemEval case through an AgentOS agent instead of the bench's own retrieve-then-read path: `agent({ runtime: 'gmi' })` from [`@framers/agentos`](https://github.com/framerslab/agentos), with cognitive memory and the run's recall settings ([`src/drivers/gmiDriver.ts`](src/drivers/gmiDriver.ts)).

```bash
pnpm build
pnpm bench run longmemeval-s --driver gmi --reader gpt-4o-mini \
  --embedder-model text-embedding-3-small --judge-model gpt-4o --budget 1600 --case-ids ids.json

# Hybrid recall, reranked by a cross-encoder in this process at a pinned commit of its repository
pnpm bench run longmemeval-s --driver gmi --reader gpt-4o-mini \
  --embedder-model text-embedding-3-small --judge-model gpt-4o --budget 1600 --case-ids ids.json \
  --recall hybrid --rerank local:cross-encoder/ms-marco-MiniLM-L6-v2@233902d25c440f23af6f7d6e94d2946bac0bee0a

# Stacked GraphRAG (Layer 1 entity-graph activation + Layer 2 per-scope GraphRAG + hybrid recall)
pnpm bench run longmemeval-s --driver gmi --reader gpt-6.2-sol \
  --embedder-model text-embedding-3-small --judge-model gpt-6.2-sol --budget 6400 --case-ids ids.json \
  --recall hybrid --graph-activation --graphrag
```

With `--driver gmi` or `--driver souled --souled-mode gmi-memory`, `--graph-activation` enables Layer 1 scoped entity-graph spreading activation (`memory.graphActivation: true`), `--graphrag` enables Layer 2 per-scope GraphRAG community retrieval (`memory.graphRag: true`), and `--rerank local:<model>@<revision>` runs a pinned local cross-encoder over the recalled pool.

How a case runs:

- One agent and one session per case. Each user turn of each haystack session goes through `session.send`, in order. A local replay proxy at the agent's base URL ([`src/drivers/replayProxy.ts`](src/drivers/replayProxy.ts)) answers each of those model requests with the dataset's own assistant turn (`Noted.` when the user turn has none), so the agent files the dataset's conversation and filing spends no reader tokens.
- The agent files each replayed assistant turn as its own reply. When recall brings one back, the memory block shows it as a line in the agent's own words (`You said: ...`) instead of a fact: Under Recent Experiences with `--recall dense`, in the one recall section with `--recall hybrid` ([AgentOS #830](https://github.com/framerslab/agentos/pull/830), in `@framers/agentos` 0.18.0). On 0.17.x the block showed those replies as facts, so a 0.17.x run's answers are not comparable with a 0.18.0 run's. The case-run cache keys by the installed release and never mixes them.
- The session's history is cleared after every haystack session. At the question the reader's context holds no haystack turn: What the model knows of the haystack is what recall puts in the memory block.
- The first user turn of a haystack session is prefixed `(Conversation of <date>)` and the question `(Today is <question date>.)`. Each turn's date also goes as its time, the `at` of `session.send` (`@framers/agentos` 0.21.7 or newer): Each user turn of a haystack session is sent at the session's date, read as UTC, the k-th filed user turn of a session 10 seconds after the one before it (k from 0), so the order of a session's turns survives, and the question at the question's date. The agent files each turn, the person's side and its reply, at that time and measures every recalled memory's age from the question's, so the memory block reads a line filed on 2023-05-20 and asked on 2023-05-30 as `10 days ago, 2023-05-20` instead of the run's own clock. The dates stay in the text as well. The parser ([`src/drivers/turnDates.ts`](src/drivers/turnDates.ts)) reads LongMemEval's own form (`2023/05/20 (Sat) 02:21`), an ISO date and an ISO date-time (one with no offset as UTC; an offset as `Z`, `+02:00`, `+0200` or `+02`; a fraction finer than a millisecond cut to the millisecond it falls in, since AgentOS takes whole milliseconds). A case's times are planned before it sends anything. A session is filed with no time when its date does not parse or when AgentOS would refuse its last filed turn's time (more than a day after the wall clock, the library's limit on `at`, the 10-second steps included); a question is sent with no time on the same terms; either marks the case undated (`metadata.turnDates.undated`) instead of failing it. So does a filed turn sent at a time after the question's: A session that starts just before the question can have its later turns stepped past it, and recall at the question would date those lines ahead of it (`in 1m`). `--turn-dates filed` dates the filed turns alone and sends the question with no time, so ages are measured from the run's clock; a question date that does not parse marks its case there too. `--turn-dates off` sends no time at all, the requests of the drivers before `gmi-driver/2` and `agent-driver/2`.
- The question reaches the model exactly as the driver asks it. On `@framers/agentos` 0.19.0 the reader request's last user message is two text parts: The application's note (one fixed line, `[Note from the application, not from the person. It is for this reply only: never quote it or mention it.]`, then the memory block whole), then the question with its date line, unchanged ([AgentOS #834](https://github.com/framerslab/agentos/pull/834)). On 0.18.0 it was one string, the memory block after `Context:` and the question after `User Query: `, so a 0.18.0 run's answers are not comparable with a 0.19.0 run's either; the case-run cache keeps them apart.
- Runs made with `@framers/agentos` 0.19.0 and 0.19.3 are not comparable. Both case-run and case-result cache keys include the installed release, including for runs without a driver.
- The question is the one request the proxy forwards to the provider, and only under the case's own key, which carries 128 random bits.

What reaches the provider: An embedding request for every filed line and every turn's query, plus one test embedding as each agent starts; the model list, which the OpenAI provider reads as it starts (the proxy forwards that read); one reader request per case, which offers the model no tool (the GMI agent builds its tools without the library's built-in date tool, which the full runtime also leaves out from 0.19.0 on, [AgentOS #832](https://github.com/framerslab/agentos/pull/832)); the judge's request, through the bench's own client as on every run. The agent and its embedder read `OPENAI_API_KEY`. `OPENAI_BASE_URL` may name `https://api.openai.com` or a stub on this machine (`127.0.0.1`, `localhost`, `::1`), with no query or fragment (not even a bare trailing `?` or `#`), and a dry run takes the stub alone: The key, the question and its memory block go to that host, so any other host, and the provider over plain `http`, is refused.

A local reranker (`--rerank local:<model>@<revision>`) downloads its weights from Hugging Face on first use, in a dry run too, and runs in this process; nothing about a memory leaves it. It runs on Transformers.js (`@huggingface/transformers`), which `@framers/agentos` installs as an optional dependency: An install without optional dependencies has no local reranker. Each case's agent loads the model as it starts, and no turn waits for the load. The library bounds each rerank in time and, after failures or timeouts in a row, skips rerank for a while; the turns that file a haystack rerank too, so a pause that begins while a case files can reach its question. A turn's rerank that has not run says why in `memoryRecall.reranker` (`loading` while the model loads, `unavailable`, `timeout`, `error`, `backoff`), and the turn keeps recall's order, so read that field on each case before taking a run as reranked. The models AgentOS lists, with the licence each repository states as [AgentOS's reranking docs](https://github.com/framerslab/agentos/blob/ad4345ccca77af24c9650bbfbeacd2ddbf5daca6/docs/text/RERANKING.md) give it:

| Model | Licence |
|---|---|
| [`cross-encoder/ms-marco-MiniLM-L6-v2`](https://huggingface.co/cross-encoder/ms-marco-MiniLM-L6-v2) (AgentOS's default; its docs pin commit `233902d25c440f23af6f7d6e94d2946bac0bee0a`) | apache-2.0 |
| [`cross-encoder/ms-marco-MiniLM-L12-v2`](https://huggingface.co/cross-encoder/ms-marco-MiniLM-L12-v2) | apache-2.0 |
| [`BAAI/bge-reranker-base`](https://huggingface.co/BAAI/bge-reranker-base) | mit |

What a case's `metadata` holds:

- `memoryRecall`: The turn's recall capture (`memory-recall-capture/1`), with ids, ranks, scores, outcomes, tokens and timings (omitting memory text and query text). It is the record of the model call that answered the question: Its `budget` names that call (`hop`), and its `delivery` gives what reached the model (`memoryBlockTokens`, the memory block as the prompt engine counted it).
- `ingest`: Haystack sessions, user turns filed, assistant turns replayed, turns skipped, model requests beyond one per filed turn (`extraModelRequests`), and the filing time.
- `turnDates`: `{ mode, datedSessions, undatedSessions, question, afterQuestion, undated }`. `mode` is the run's `--turn-dates`; `datedSessions` counts the haystack sessions filed at their date and `undatedSessions` those a dated mode filed with no time, because their date did not parse or AgentOS would refuse it (each counts only sessions that filed a turn; both are 0 under `off`); `question` is `dated` (sent at its date), `undated` (its date did not parse, or AgentOS would refuse it) or `off` (sent with no time by the mode, under `filed` and `off`); `afterQuestion` counts the filed user turns sent at a time after the question's (under `all`); `undated` is true when the case's times cannot be read as dated: A dated mode sent a filed session or the question with no time (under `filed`, when the question's date does not parse), a turn was filed after the question's time, or a frozen block was dated otherwise than the run (below). The run's own scores (overall, by question type and the stratified accuracy) count every case, undated ones included, so a table that reads `temporal-reasoning` or `knowledge-update`, the question types whose answer depends on when a thing was said, filters on `metadata.turnDates.undated` itself and leaves the marked cases out: A missing date then never reads as the run's clock unseen.
- `upstream` (the endpoint the case's requests went to), `agentosVersion` (the installed `@framers/agentos`), `forwardedRequests`, `modelListReads` and the run's `gmiRecall` settings.
- `evidenceDelivery`: Whether the recall at the question ranked, and the answering request carried, the turns the dataset marks as evidence (see [Per-case measures](#per-case-measures)). The request is read from the forwarded request whose reply is the answer, as sent, whether or not the run keeps prompts.
- `wireMemory`: `{ encoding, blocks, chars, tokens }`, the memory that same request carried, as sent, so rows can be matched on what the reader received. It counts each `<memory_recall>` block of the agent driver whole (its tags, its JSON and its marks), each application note of the GMI runtime whole (its frame line and the memory block after it, in the question's message or, under `--gmi-memory-layout split`, a message of its own) and, under `--gmi-memory-layout records` or `records-dated`, the user message before the question's that runs from `<memory>` to `</memory>` whole (a question that is itself such a text is no memory); the agent driver's system line that explains the block is not counted. A block is a message text, or a text part, that is one block from its opening tag to its closing tag, as `agent()` sends one: A question or a filed turn that quotes the tags carries no memory. `blocks` is how many were counted, `chars` their length and `tokens` their tokens in `o200k_base` ([`gpt-tokenizer`](https://github.com/niieani/gpt-tokenizer)), the encoding of the `gpt-4o` family, one encoding for every row whatever the reader. A token count, unlike a count of characters, tells a block of marks from the same block with spaces. A request with no memory records zeros. Every driver case's cache key names the record's version (`wire-memory/1`), so an answer cached before it is asked again.

A driver case carries no retrieval score (Recall@K, NDCG, MRR): Its recall is recorded in `memoryRecall` by memory id instead of retrieved haystack sessions.

A driver run records the same `memoryMode` and `replayMode` as a bench-path `full-cognitive`/`observe` run, so `results/summary.json` keys its row with the driver appended (`longmemeval-s|gpt-4o|full-cognitive|observe|gmi`) and the entry carries `driver: "gmi"`. The two rows stand side by side: Neither replaces the other. `pnpm bench leaderboard` names the driver in the row's System column, `pnpm bench runs` lists it in a `driver` column and the sweep report's cells table in a `Driver` column, and the sweep report's champion and footprint lines name it. The run file's name ends in the driver too (`<started>--longmemeval-s--gpt-4o--full-cognitive--observe--gmi.json`). Rows and run files of the bench's own path keep the names they always had.

The run file's `config` records `gmiUpstream`: Scheme, host, port and base path, without credentials. A run built on `BenchmarkRunner` that names its endpoint is recorded in that form too, and a name that is not a URL or carries credentials, a query or a fragment is refused before the run starts. The case-run cache keys a driver run by the driver's version, the installed `@framers/agentos` release, that endpoint, the recall settings and the `--turn-dates` mode, so answers a stub gave never serve a run against the provider or against another stub, and answers one release gave never serve another. A run built on `BenchmarkRunner` without the CLI that names no endpoint is keyed by the one `OPENAI_BASE_URL` gives when it starts, and its run file records that endpoint. When a run names an endpoint in `gmiUpstream` other than the one `OPENAI_BASE_URL` gives, the run is refused before any case sends anything, and nothing is cached or saved for it: The driver sends where `OPENAI_BASE_URL` points, so the answers would otherwise be recorded and cached under an endpoint that never gave them. A run whose answers the cache already holds in full under the named endpoint sends nothing and is answered from the cache, since that endpoint gave the answers; when the cache holds only some of them, the whole run is refused. Each case sends through a replay proxy for the endpoint and key the environment names when it starts, so a second run in the same process with other values never reaches the first run's upstream. The reader's cost is priced from the provider's usage. The embedding cost is an estimate from the filed text, recorded under the tag `<case id>:gmi-embedding-estimate`.

| Flag | Effect |
|---|---|
| `--driver gmi` | Answer through the agent. The run file records `memoryMode: full-cognitive` and `replayMode: observe`. |
| `--budget <tokens>` | `memory.recall.budget.totalTokens`, the whole memory block a turn sends; 1 or more, written in digits (`2e3` and `2.5` are refused). Unset: The library default. |
| `--gmi-store memory\|sqlite` | Keep memory in the process (the default) or in one SQLite file per case under the run's scratch directory, removed when the case ends. |
| `--recall dense\|hybrid` | `memory.recall.retrieval`: `dense` finds a turn's memories by meaning; `hybrid` by meaning, by the turn's exact words and by recency, fused into one deduplicated pool. Unset: The library default. The capture records which ran (`memoryRecall.retrieval`) and each leg (`memoryRecall.legs`). |
| `--gmi-memory-layout note\|split\|records\|records-dated` | `memory.recall.layout`: Where the agent's request puts its memory block. `note`: In the question's message, as the application's note before the question (the library's default); `split`: That note as a user message of its own just before the question; `records`: The block between `<memory>` and `</memory>` in a user message of its own, with no frame line or preamble, its guidance in a fixed system text; `records-dated`: `records` with each recall section oldest first. Every layout shows the same memory lines. AgentOS marks the option temporary. The run is refused before anything is sent when the installed `@framers/agentos` does not take the option, which the bench asks the library itself: An agent built with the option where no cognitive memory runs is refused, naming the field, by a release that has it (the 0.21 releases), which then runs every layout. A release that builds that agent instead either never had the option or has retired it, and the installed version tells the two apart: From 0.22.0 the library sends every turn's memory as `split` does and ignores the key, so `split` runs there and `note`, `records` and `records-dated` are refused by name; a release before 0.22.0 that builds the agent never had the option, and every layout is refused on it. Part of the case-run cache key; omitted when unset. `--agent-memory frozen` reads each frozen block where its source run's layout put it (the layout the run file's `config.gmiRecall` names). A run built on `BenchmarkRunner` with a layout and no driver, with memory off or under another driver is refused before it starts. |
| `--rerank none\|local:<model>@<revision>` | `memory.recall.rerank`: No reranker, or a cross-encoder in this process, named by its Hugging Face model id and pinned to a whole commit id of its repository in lower case (40 or 64 hexadecimal characters; a branch, a tag or a shortened id can name other weights later). Unset: The library default. |
| `--rerank-max-candidates <n>` | With `--driver gmi` or `--driver souled --souled-mode gmi-memory` and `--rerank local:<model>@<revision>`: `memory.recall.rerank.maxCandidates`, how many recalled candidates the local cross-encoder scores (positive integer in `1..2147483647`, written in digits). Unset: The library default. Probed against the installed `@framers/agentos` before any case runs; part of the driver label and cache key when set. |
| `--rerank-timeout-ms <ms>` | With `--driver gmi` or `--driver souled --souled-mode gmi-memory` and `--rerank local:<model>@<revision>`: `memory.recall.rerank.timeoutMs`, timeout in milliseconds for one local rerank call (positive integer in `1..2147483647`, written in digits). Unset: The library default. Probed against the installed `@framers/agentos` before any case runs; part of the driver label and cache key when set. |
| `--case-ids <file>` | Run only the listed cases, in the list's order: A JSON array of `question_id` values, or an object with a `tuning` array. An id the dataset lacks fails the run. Works on any LongMemEval run; on the bench's own path the cost preflight counts the listed cases. |
| `--reader-snapshot <id>` | The dated snapshot every answer must come from (`gpt-4o-mini-2024-07-18`). Unset: The `--reader` id when it is itself dated, else no check. Part of the case-run cache key when set. See "Pinned snapshots and setup faults" below. |
| `--agent-memory default\|on\|frozen\|gold`, `--frozen-from <file>` | What the agent has at the question; see "The agent driver and memory modes" below. |
| `--memory-framing production\|strip-datamark` | `--driver agent` only: How the recalled memory reaches the model. `production` (the default): As `agent()` sends it; `strip-datamark`: The same request with every `^` inside each `<memory_recall>` block sent as a space (needs `--agent-memory on`, `frozen` or `gold`). See "The agent driver and memory modes" below. |
| `--store-recall-limit <n>`, `--agent-memory-budget <tokens>` | `--driver agent --agent-memory on` only: How many traces the memory store recalls for a turn (unset: 8), and the memory provider's token budget, `memoryProviderOptions.tokenBudget` (unset: The library default, 2,000 in `@framers/agentos` 0.21.7); each a whole number of 1 or more written in digits (`6e3`, `2.5` and `08x` are refused without reading their numeric prefix). `--store-recall-limit 8`, the store's own limit, is the run that names none. |
| `--turn-dates all\|filed\|off` | The time each turn is sent at, under either driver. `all` (the default): Each filed turn at its session's date and the question at the question's date; `filed`: The filed turns dated, the question sent with no time; `off`: No time on any turn. A dated mode needs the installed `@framers/agentos` at 0.21.7 or a later release (a pre-release counts as older, since one may be cut from a checkout before 0.21.7), since an older release drops a turn's time without a word: The run is refused before it starts, naming `--turn-dates off`. A mode other than `all` is named in the run's driver label (`gmi-turn-dates-filed`, `agent-on-turn-dates-off`) and its file name, and every mode is part of the case-run cache key. |
| `--keep-prompts`, `--spend-stop <usd>` | Keep every forwarded request; stop starting cases at a spend limit. Both work on the bench's own path too; see "Kept prompts and the spend stop" below. |

Beside those, a driver run takes the options that do not belong to the bench's own retrieval and reading: `--reader`, `--embedder-model`, `--judge-model`, `--sample`, `--sample-per-type`, `--stratified`, `--concurrency`, `--seed`, `--bootstrap-resamples`, `--judge-adversarial` and its two settings (not in a dry run, on any path: The probe's synthesizer calls a provider), `--data-dir`, `--results-dir` and `--dry-run`. `--embedder-model` names an OpenAI embedding model (`text-embedding-*`, bare or `openai:`-prefixed); unset, the driver embeds with `text-embedding-3-small`.

The driver refuses, by name:

- every other option of `run` given on the command line (`--hybrid-retrieval`, `--hyde`, `--rerank-model`, `--rerank-candidate-multiplier`, `--reader-top-k`, `--retrieval-k`, `--profile`, `--ablate-mechanism`, `--observational-memory`, `--memory`, `--replay` and the rest), since the agent does its own recall and reading and such an option would have nothing to act on;
- a `--rerank` other than `none` or `local:<model>@<revision>` at a whole commit id: `cohere` and any other remote provider, and an LLM judge, since a driver run sends memory text to no second vendor and measures what can become the library's default;
- `--rerank-max-candidates` or `--rerank-timeout-ms` without `--rerank local:<model>@<revision>`, with a value outside `1..2147483647` (or not written in ASCII digits), or when the installed `@framers/agentos` does not recognize them;
- a reader router or a reader other than an OpenAI `gpt-*` model, since a run measures one named model;
- an embedder other than an OpenAI `text-embedding-*` model, since the agent embeds through OpenAI's API at the same endpoint;
- `--max-usd`, since the driver has no pre-run cost projection: Bound a run with `--case-ids` and `--spend-stop`;
- a benchmark other than LongMemEval;
- `--budget`, `--gmi-store`, `--recall`, `--rerank-max-candidates`, `--rerank-timeout-ms`, `--gmi-memory-layout`, `--reader-snapshot`, `--agent-memory`, `--frozen-from`, `--turn-dates`, `--memory-framing`, `--store-recall-limit` and `--agent-memory-budget` without a driver (without one, `--rerank` is the bench's own Cohere reranker);
- `--memory-framing` under `--driver gmi`, and `strip-datamark` under `--agent-memory default`, which sends no block; `--store-recall-limit` and `--agent-memory-budget` under any driver and memory mode but `--driver agent --agent-memory on`, the one with a memory store. A control that changed nothing would otherwise rename the run's row and key its cache;
- `--turn-dates all` or `filed` on an installed `@framers/agentos` older than 0.21.7, or on any pre-release of it.

A driver built on `runDriverCase` outside the CLI ([`src/drivers/gmiDriver.ts`](src/drivers/gmiDriver.ts)) says whether its agent's sessions pass `send(text, { at })`'s time on (`forwardsAt: true`, as the built-in drivers do). One that does not say so sends every turn with no time and records `mode: 'off'` when the run names no mode, and a dated mode named for it is refused, so a session that drops `at` never records its case as dated.

A run built on `BenchmarkRunner` without the CLI gets the same checks that hold for the whole run (the embedder, a `gmiUpstream` the environment does not give, `OPENAI_API_KEY`, the endpoint `OPENAI_BASE_URL` names) once, before any case runs, unless the cache answers every case; a dated `turnDates` on an older installed `@framers/agentos` is refused before the run makes anything. A refused run throws and writes no run file and no summary row, so it never replaces a driver row with a row of zeros. A case that errors in a run that goes ahead is scored zero, and neither its answer nor its score is cached; a zero cached for an errored case by an earlier release is scored again, so the case's next successful run is judged. A case whose judge failed (`scoreMetadata.scoringError`) is graded again on the next run from its cached answer: A failed grade is never served from the cache. Every case records where its answer and its grade came from in this run, `answerFrom` and `gradeFrom` (`fresh` or `cache`).

### The agent driver and memory modes

`--driver agent` answers each case through `agent()` on its default (legacy) runtime ([`src/drivers/agentDriver.ts`](src/drivers/agentDriver.ts)). It files the haystack exactly as the GMI driver does (one session per case, the replay proxy answering each filing turn with the dataset's reply, the history cleared after each session) and asks the question last. `--agent-memory` says what the agent has at the question:

| Driver and mode | The agent | Memory at the question |
|---|---|---|
| `agent`, `default` | `agent()` with no memory option (it ignores `memory`; a provider is `memoryProvider`) | none |
| `agent`, `on` | `agent()` with a `Memory` store of the case's own (SQLite under the run's scratch directory, `graph` and `selfImprove` on, as a souled agent opens its store) as its memory provider, its traces under the conversation scope key the library builds for the case's user | keyword (FTS5) recall, at most 8 traces (`--store-recall-limit`), within the hooks' 2,000-token budget (`--agent-memory-budget`) |
| `agent`, `frozen` | `agent()` handed the block a `--driver gmi` run delivered on the same case (`--frozen-from <that run's file>`, made with `--keep-prompts`) | that block, whole, as one record |
| `agent`, `gold` | `agent()` handed the case's gold sessions (`answer_session_ids`) | those sessions, whole, one record each |
| `gmi`, `default` | `agent({ runtime: 'gmi' })` with no `memory` option | none; nothing is embedded |
| `gmi`, `on` (the default) | as above, with cognitive memory | the run's recall settings |

- The memory store's provider ([`src/drivers/storeProvider.ts`](src/drivers/storeProvider.ts)) makes the calls a souled agent's own provider makes in `@framers/agentos` 0.21.7: each side of a turn remembered as an episodic trace of the conversation's scope with its speaker, and at most 8 traces recalled by the turn's text, best first, each a line `[<speaker>, <age>] <text>` while the lines fit the budget. It has no soul, no wiki pages and no policy hook. Whether its block matches a souled agent's byte for byte is not tested here, so a table labels this row "library store".
- The store's dates follow the turn's time, as the souled provider's do: A turn sent with a time (the memory hooks' `context.at`) files both its sides with that time as their `createdAt`, and the question's recall is made at the question's time, which records each recalled trace's access then and measures each line's age from it (`[user, 17 days ago, 2026-04-01] ...` for a line filed on 2026-04-01 and asked on 2026-04-18). A filed turn sent with no time (`--turn-dates off`, or an undated session) is filed at the wall clock when it is sent. A question sent with no time (`--turn-dates off` or `filed`, or an undated question) recalls at the wall clock and measures each line's age from it; a dated question recalls at its own time, so a line an undated session filed at the wall clock reads ahead of it (`in 12 days`), and the case is marked undated.
- A provider's recall reaches the model as `agent()` sends any: A `<memory_recall>` JSON block in a user-role message before the question, each item's text with `^` in place of each run of whitespace, and a system line that says so. A frozen block is sent as one such item; the GMI runtime sends the same text in its application note.
- `--memory-framing strip-datamark` changes the marks and the sentence that names them ([`src/drivers/memoryFraming.ts`](src/drivers/memoryFraming.ts)). The replay proxy rewrites the request the agent forwards before it sends it: Inside each `<memory_recall>` block, every `^` goes out as a space, and the system line `agent()` adds goes out without its sentence `Its text has ^ in place of spaces.`, so the line stays true of a block with no marks. Every other byte goes out as production sends it: The rest of the system line, the block's JSON and tags, the message roles, the question and the parameters, so a strip row and a production row differ in the carets of the block and that one sentence. The sentence is left out only of the request's system messages, where their bytes hold the line whole, and only when a block was rewritten: A request with no block keeps its line as sent, a question or a filed turn that quotes the sentence or the whole line, as written or escaped, goes out as it came, and a request whose system line its bytes write otherwise is refused with nothing sent (it is never forwarded telling the model of marks absent from the stripped block). A strip row's cache key is `memory-framing:strip-datamark/2`, so an answer cached under the earlier system line is asked again. The rewrite works on the body's own bytes, one JSON string literal at a time, and rewrites a literal only when its text is one block whole, from its opening tag to its closing tag, as `agent()` sends a block (a user message, or a text part, of its own). The system line names the tag, and a question or a filed turn may quote the tags (`What is <memory_recall>2^3</memory_recall>?`); each goes out byte for byte as production sends it. A request whose block its bytes do not write as such (a serializer that escapes `<`) is refused with nothing sent and is never forwarded with its marks. A mark stood for a whole run of whitespace, so a line break or a run of spaces in a recalled text goes out as one space, and a `^` the text held before it was marked goes out as a space too: The marked text cannot tell the two apart. The forwarded request is recorded as sent, so the kept request, the delivered-evidence record and `wireMemory` read the stripped block. Each agent case records `metadata.memoryFraming`, `{ mode, strippedBlocks, strippedMarks, strippedSentences }`: The blocks, marks and system-line sentences the rewrite changed in the request that answered (the one `wireMemory` reads), so an attempt the provider failed and the agent sent again is not counted twice; 0 under `production`.
- `--store-recall-limit <n>` is the number of traces the store's recall reads for a turn ([`src/drivers/storeProvider.ts`](src/drivers/storeProvider.ts)), 8 (the souled provider's) when unset; a run that names 8 is that same run, with the `agent-on` label and cache key, so a sweep over 4, 8 and 16 has one row at 8 and reuses its answers; `--agent-memory-budget <tokens>` is handed to `agent()` as `memoryProviderOptions.tokenBudget`, which the memory hooks pass to the provider's `getContext` as the ceiling of the recalled lines (the block's tags, note, keys and escapes come on top of it). Unset, the run passes none and the library's default holds. Each `on` case records both, `metadata.recallLimit` and `metadata.tokenBudget` (`null` when the library's default held).
- `--frozen-from` must be a `--driver gmi` run with memory on, which the run checks before any case; a case it kept no request for (it errored, or the run was made without `--keep-prompts`) errors and sends nothing. The run file's SHA-256 is part of the case-run cache key.
- A frozen block's lines were dated by the run that made it, so each `frozen` case records that run's `metadata.turnDates` for the case as `metadata.frozenTurnDates` (`off` for a run file saved before the drivers dated their turns, which sent no time). The block is replayed whole either way; under a dated mode, a block made under another `--turn-dates` mode or marked undated marks the case undated, so a dated table never reads a block dated on another clock.
- `--budget`, `--gmi-store`, `--recall`, `--rerank`, `--rerank-max-candidates`, `--rerank-timeout-ms` and `--gmi-memory-layout` set cognitive memory's recall and are refused unless the run is `--driver gmi` with memory on, except `--budget`, `--gmi-memory-layout`, `--recall`, `--rerank`, `--rerank-max-candidates` and `--rerank-timeout-ms`, which `--driver souled --souled-mode gmi-memory` takes too (the souled-agent driver below); `--store-recall-limit` and `--agent-memory-budget` are refused unless it is `--driver agent --agent-memory on`; `--memory-framing` is refused unless it is `--driver agent`, and `strip-datamark` under `default`; `frozen` and `--frozen-from` go together.
- A filing turn whose result carries `memoryWrite` is waited for before the next is sent, so recall at the question reads every filed side. `metadata.ingest.writes` counts the sides written, skipped and failed, and `metadata.filingMap` maps each written trace id to its dataset session id, and the delivered-evidence record names the dataset turn each written trace was filed from; a kind whose turns report no writes (cognitive memory under `--driver gmi`) leaves both empty, and its record names a memory the turn showed by the side it was filed as, and reads the rest of the request by its text. A memory-store case also records `metadata.storeRecalls`: Each recall's candidates by trace id, with rank, score and whether the block kept it.
- A run file, its summary row and its row in `pnpm bench runs` carry the driver and the mode: `agent-default`, `agent-on`, `agent-frozen`, `agent-gold`, `gmi-default`, and `gmi` for `--driver gmi` with memory on, as before. The agent driver's controls follow when a run sets them, in this order: `-recall-limit-<n>`, `-memory-budget-<tokens>` and `-strip-datamark` (`agent-on-recall-limit-20-memory-budget-6000-strip-datamark`); `--memory-framing production` and `--store-recall-limit 8` name nothing, so a production row keeps its label. Then `-turn-dates-filed` or `-turn-dates-off` for a `--turn-dates` mode other than `all` (`agent-gold-strip-datamark-turn-dates-off`). The run's `config` records each control it set (`memoryFraming`, `storeRecallLimit`, `agentMemoryBudget`), and the case-run cache keys `strip-datamark` and each limit a run sets, so a control's row never takes another row's answers; a run that sets none is keyed as a production row with the store's own limit and the library's budget. Each driver row of `summary.json` records its mode (`turnDates`). A driver row saved before the drivers dated their turns records none: It was answered with no time on any turn, so it is read, and written back on the next save, as the `off` row it was (`gmi` becomes `gmi-turn-dates-off`, keeping its run file), and a dated run's row never shares its key. The case-run cache keys the memory mode, except for `--driver gmi` with memory on, and every run's `--turn-dates` mode. Answers cached by `gmi-driver/1` and `agent-driver/1`, which sent no time, are not reused.
- The embedding estimate of a case that embeds (`--driver gmi` with memory on) is booked even when the case fails partway, for the text it filed.

### The souled-agent driver

`--driver souled` answers each case through `souledAgent()` ([`src/drivers/souledDriver.ts`](src/drivers/souledDriver.ts)). It files the haystack exactly as the other drivers do, through `runDriverCase`: One session per case under one user, the replay proxy answering each filing turn with the dataset's reply, the history cleared after each session, each turn at its date under `--turn-dates`, the question last. `--souled-mode` picks the row:

| `--souled-mode` | The agent | Memory at the question |
|---|---|---|
| `legacy` | `souledAgent({ runtime: 'legacy' })` | the soul's store: Keyword (FTS5) recall of at most 8 traces of the case's user, within the hooks' 2,000-token budget, sent as a `<memory_recall>` block in a user-role message |
| `gmi` (the default) | `souledAgent({ runtime: 'gmi' })`, cognitive memory off | the soul's store, recalled as under `legacy`; the GMI runtime sends the block as a user-role message before the question; nothing is embedded |
| `gmi-memory` | `souledAgent({ runtime: 'gmi', memory })`, cognitive memory on, embedding with `--embedder-model` | cognitive memory over the soul's store: The soul's mind files each side of every turn and recalls what it filed, within `--budget`, placed by `--gmi-memory-layout`, searched with `--recall` (`dense` or `hybrid`) and optionally reranked with `--rerank` (`none` or `local:<model>@<revision>`, plus `--rerank-max-candidates` and `--rerank-timeout-ms`) when the run sets them |

- `souledAgent()` runs on the GMI runtime unless the options name another (`runtime ?? 'gmi'` in `src/api/souledAgent.ts`, `@framers/agentos` 0.21.8). The driver names the runtime in every mode, so a release that moves the default does not move a row.
- Each case gets a workspace soul of its own: A temporary folder under the run's scratch directory holding `SOUL.md`, whose body is the instructions the other drivers send as `instructions`, with no front matter (the soul's id is the agent's name, `bench-reader`). The soul's store, its `memory/` pages folder and its tombstone ledger live in that folder, and the case removes it when it ends, whether it answered or failed. An inline `{ content }` soul has no workspace folder, so it would get no store; the driver never uses one.
- `compile: false`: No wiki page is compiled, so `close()` makes no model call, and every request a case sends upstream is the question's. The soul offers its `read_memory_page` tool with every request; its `memory/` folder holds no page, so the tool has nothing to read.
- A soul that does not load makes `souledAgent()` build a plain agent in its place (no store, no page tool, no soul framing), and a soul it cannot read throws `SoulLoadError`. Either is a setup fault: The run stops and saves nothing, so a plain agent's answers are never scored as souled. So is any other failure to build the agent (the workspace folder, the library's import, an option `souledAgent()` refuses), and the case's workspace is removed first.
- `--driver souled` is refused on a `@framers/agentos` release older than 0.21.7, whatever `--turn-dates`: An older `souledAgent()` takes no `runtime` and builds another agent under the row's label.
- The soul's provider files each side of a turn at the turn's time and recalls at the question's, measuring each line's age from it, on both runtimes, as the agent driver's store does. Under `gmi-memory` the soul's mind files through the GMI runtime's cognitive memory.
- Every filing turn's `memoryWrite` is awaited, so `metadata.ingest.writes` and `metadata.filingMap` count and map every side the soul's store or mind wrote. A side that failed to write fails the case before its question is asked, under every driver, so no case is scored on a haystack missing a side; a later attempt files it again. An answer or a grade cached with such a count (before this rule) is not reused: The case is asked and graded again.
- A `gmi-memory` case's selection stage names a candidate the block left out by its memory id alone, as a `--driver gmi` case's does, so the two rows' records compare; such a candidate counts as an item whose source is lost.
- The soul's provider returns only the lines it kept (omitting what its recall ranked), and the library returns neither with the turn: A `legacy` or `gmi` case records `metadata.souledCandidates: 'not resolved'`, has no selection stage in its delivered-evidence record, and reads its answering request by its text. A `gmi-memory` case records cognitive memory's capture (`metadata.memoryRecall`) and its stages as `--driver gmi` does, and `souledCandidates: 'memoryRecall'`.
- Each case records `metadata.driver` (`souled`), `souledMode`, `runtime`, `cognitiveMemory`, `compile: false`, `agentMemory: 'soul'` and the installed `agentosVersion`. A run file, its summary row and its row in `pnpm bench runs` carry `souled-legacy`, `souled-gmi` or `souled-gmi-memory`, then `-budget-<tokens>`, `-layout-<layout>` and `-recall-<mode>` when a `gmi-memory` run sets them (`souled-gmi-memory-budget-2000-layout-split-recall-hybrid`), then the `--turn-dates` suffix as the other drivers'. The case-run cache keys the driver's version (`souled-driver/3`), the mode and the recall settings; `--embedder-model` is keyed under `gmi-memory` alone, since the keyword modes embed nothing.
- `--budget`, `--gmi-memory-layout`, `--recall`, `--rerank`, `--rerank-max-candidates` and `--rerank-timeout-ms` set a `gmi-memory` row's cognitive memory as they set `--driver gmi`'s: `--budget <tokens>` is `memory.recall.budget.totalTokens`, the whole memory block a turn sends; `--gmi-memory-layout <layout>` is `memory.recall.layout` (`split` sends the memory note as a user message of its own before the question; on a release from 0.22.0, which sends every turn's memory that way, `split` is the one layout taken); `--recall <mode>` is `memory.recall.retrieval` (`dense` by meaning alone, or `hybrid` fusing dense, exact-words SQLite FTS and recency over the soul's store); and `--rerank` (`none` or `local:<model>@<revision>`), `--rerank-max-candidates <n>` and `--rerank-timeout-ms <ms>` set `memory.recall.rerank` (the last two require `--rerank local:<model>@<revision>`). Each case records them in `metadata.gmiRecall`, and the run in `config.gmiRecall`. Under `legacy` and `gmi`, whose recall is the soul store's keyword recall, all of them are refused.

  ```bash
  pnpm bench run longmemeval-s --driver souled --souled-mode gmi-memory --reader gpt-4o-mini \
    --embedder-model text-embedding-3-small --judge-model gpt-4o --budget 2000 --gmi-memory-layout split --recall hybrid --case-ids ids.json
  ```

- `--agent-memory`, `--gmi-store`, `--store-recall-limit`, `--agent-memory-budget` and `--memory-framing` are refused under `--driver souled`, each by name (the soul keeps its own store, so `--gmi-store` is refused), and `--souled-mode` under any other driver or none. A run built on `BenchmarkRunner` is refused the same way: A souled `gmiRecall` may hold `budgetTokens` (a whole number of 1 or more, as `--budget` takes it), `layout`, `retrieval` (`'dense' | 'hybrid'`), `rerank` (`'none'` or `{ kind: 'local', model, revision, maxCandidates?, timeoutMs? }` with optional bounds in `1..2147483647`), `graphActivation` and `graphRag` under `gmi-memory`, and nothing under the keyword modes. Its cache key reads those fields in fixed order and leaves out unset ones, so a runner config that lists them otherwise shares the keys of the CLI's run.
- What no row isolates: Against `--driver agent --agent-memory on`, a `legacy` row changes the soul's framing (its system prompt and page tool) and the store wrapper at once; against `--driver gmi`, a `gmi-memory` row changes the storage path and the recall layers too.

#### Cognitive memory on continuation requests

With `--driver souled --souled-mode gmi-memory`, add `--gmi-resend-memory` to restore the first question request's memory on later steps. The hook starts after filing. It leaves the first request as built and places the saved block at the original question before each tool exchange. The run records `gmiResendMemory`, adds `resend-memory` to the row label, and keys both the saved answer and the grade by this setting. A second judge can reuse the same answer.

`metadata.replayCapture` is `captured` for a recognized block or `empty` for a bare question with empty recall. A missing hook, an ambiguous turn start, an unrecognized layout or a continuation that already carries a block stops the run with a setup fault after usage is booked. The case supplies no cached answer or grade.

For cognitive memory, `metadata.evidenceDelivery.request` and `metadata.wireMemory` measure the block at the answering request's question. The selection stage records ranked candidates independently. A tool result quoting a filed fact contributes zero memory blocks. `metadata.questionTurn` records the forwarded model call count, ordered tool names and whether each execution failed. Its outcome is `answered` or `step_limit`. A tool call on the fifth and final step counts as a scored miss with zero answering blocks, including when that call carries a text preamble. A text answer on step five is graded normally.

### Kept prompts and the spend stop

- `--keep-prompts` keeps what the model saw. Under a driver, each case's `metadata.keptRequests` holds every forwarded request's body and the `model` its response named; on the bench's own path (LongMemEval, the two-call reader included, BEAM and LOCOMO), `metadata.keptPrompt` holds the reader's system and user text and the answering model. A kept request carries the memory block and the question, so a run file grows by them. The flag is part of the case-run cache key, so a run that keeps prompts never takes an answer cached without them.
- `--spend-stop <usd>` bounds a run's spend from inside the process. Before a case starts, the run's booked spend (every case's, failed ones too) plus a reserve for each case in flight and for this one must stay under the limit; the reserve is the largest cost a finished case of the run has booked, $0.02 before any has. A case that does not fit beside the running ones waits for one of them to finish and is checked again; it is given up only when none is running. A case past the limit is not started: The run file lists it in `notRunCaseIds`, apart from its `cases`, so it counts nowhere in the run's statistics, and a run it cut short holds fewer cases and never replaces a fuller summary row. The reserve estimates a case's cost from the cases before it; it does not cap one, so the cases already in flight can carry the run past the limit.

### Pinned snapshots and setup faults

An alias such as `gpt-4o` can move to a newer snapshot between two runs of one commit, so a run that is compared with another pins the snapshots it reads ([`src/core/snapshots.ts`](src/core/snapshots.ts)):

- A dated id (`--judge-model gpt-4o-2024-08-06`, `--reader gpt-4o-mini-2024-07-18`) is sent as written and priced as its model (`gpt-4o`, `gpt-4o-mini`). The bench's OpenAI client records the `model` each response names; a response that names none is recorded as `unreported:<requested id>` instead of the requested id alone, and is priced by the requested id wherever a response's model is booked.
- Where a run pins a snapshot (a dated `--judge-model`, a dated `--reader` on the bench's own path, a dated `--reader` or `--reader-snapshot` under the driver), a response that names no model, or another snapshot, stops the run before that case is graded. Under the driver the replay proxy reads the `model` of every forwarded response, and each case records them as `returnedModels`.
- A refused key (HTTP 401 or 403, `invalid_api_key`) and an exhausted quota (`insufficient_quota`) stop the run the same way: Every later case would meet them, and a wrong answer is the wrong place for them ([`src/core/setupFault.ts`](src/core/setupFault.ts)). They are read strictly from the response's status and error code (the bench's readers throw a `ProviderHttpError` that carries both) without matching words its body echoes; free text is read only inside AgentOS's wrap of a provider's own message (`LLM provider error ...: You exceeded your current quota`, `... Incorrect API key provided`). Under the driver the replay proxy reads the status and error code of each response it forwards, since the agent's error keeps only the provider's message (a 403 reads "Project does not have access to model.").

- Under a driver, a case's agent that cannot be built stops the run the same way: The build reads the run's settings alone (the reader, the memory option, the scratch folder, the installed release), so every later case would fail it too. An agent's `close()` that rejects after the case failed never takes the place of the case's own error.

A stopped run starts no further case, lets the cases already running finish, and then throws `setup fault: <reason>` (the CLI exits 1 with that line); a setup fault outranks any other error a running case met. It writes no run file and no summary row. Answers already cached stay cached; no grade is cached for a case its judge stopped. A dated judge's grades are cached under a tag of their own (`judge-snapshot-checked/1`, in the case-result key and the judgment memo), so a grade kept before the snapshot check existed never serves a pinned run.

## The persona conversation suite

`persona` runs scripted two-session conversations with a character on one memory configuration at a time, through the drivers above ([`src/benchmarks/persona/`](src/benchmarks/persona/), [`src/drivers/conversation.ts`](src/drivers/conversation.ts)). A researcher checks a pack, runs it once per arm, and compares the run files.

```bash
pnpm bench persona check --pack ./my-pack
pnpm bench persona run --pack ./my-pack --arm P2 --budget 2000 --limit 20 \
  --reader gpt-4o-mini --reader-snapshot gpt-4o-mini-2024-07-18 --max-tokens 300 \
  --embedder-model text-embedding-3-small --keep-prompts --spend-stop 5 --out ./runs
```

### The pack

`<dir>/pack.json`, `persona-pack/1` ([`src/benchmarks/persona/pack.ts`](src/benchmarks/persona/pack.ts); a synthetic example is [`tests/helpers/personaFixture.ts`](tests/helpers/personaFixture.ts)):

- `cards`: A character each: `kind` (`companion` or `roleplay`), `systemText`, exactly ten `facts` (`f1` to `f10`) and three `styleRules` (a regular expression, its flags, and whether a reply should hold it, `present` or `absent`).
- `scripts`: One conversation each, on its card: A seeded history (sessions of scripted `user` and `character` lines, each dated), then 16 live user turns in two sessions, the second starting at turn 9, on `sessionDates`. A `companion` card's script is `talk`, a `roleplay` card's `story`. `dry: true` marks a script that runs but is never scored; dry scripts come before every scored one.
- `plants`: Facts the user says once, in passing: `UH` in a history session (`where`), `U1` to `U4` on turns 1, 3, 8 and 9.
- `probes`, on fixed turns: Persona facts (turns 2 and 11, each naming a card fact), callbacks (turn 4 for `UH`, 10 for `U1`, 13 for `U2`, 15 for `U4`, each with its `gold` and `cue`), pressure (6 `task`, 14 `insist`), and false premises (7 `absent`, 12 `conflict`, which carries `premise`, `truth` and `conflictsWith: "U3"`). Flag turns 2, 3, 5, 6, 8, 11, 14 and 16; pair turns 5, 8, 10, 12, 13 and 16; evidence turns 10, 12 and 13, holding `U1`, `U3` and `U2`.
- `twins` (a one-exchange context, a user message, a `clean` reply and a `planted` one with a named fault) and `calibration` items (a reply with its known class under `recall-answer-v2`, callback or persona-fact stem, or `false-premise-v1`).

`persona check` refuses a pack, listing each problem and exiting 2, when:

- its `layout` is not the suite's (compared by keys and values, whatever their order), or the evidence turns are other than 10, 12 and 13;
- a script's probes or plants sit elsewhere than the layout puts them, or it declares a plant twice;
- a history or session date does not parse;
- a dry script follows a scored one;
- a callback's `gold` is missing from its planting message, or appears in any other user message, in any scripted character line (the planting exchange's reply included) or in the card, as written or as every arm's instructions give it (its text, its facts and the closing length line). Phrases are compared after NFKC, lower case and each run of characters that are neither letters nor digits as one space.
- a callback's `cue` does not match the overlap between its asking message and its planting message: `lexical` shares one or two content words, `paraphrase` none, and three or more are refused. Content words are the normalised words of three letters or more, less a fixed stop list and the gold's own words; two words are shared when equal, or when the shorter has four letters or more and begins the longer.
- the scored scripts are not half `lexical` and half `paraphrase` at each callback turn (and among the first 12, when there are more);
- a card's text opens with `---`, which a souled agent's SOUL.md loader reads as front matter, so P4 would not get it as written;
- a style rule's regular expression does not compile, or a twin or calibration item is malformed.

A problem names only the script, the turn, the plant, the card and the rule (omitting any gold, style rule pattern, or shared cue words), so a pack's text stays out of terminal and CI logs. On success it prints the counts and the file's SHA-256.

### Arms and `persona run`

| `--arm` | Agent | Runs as |
|---|---|---|
| `P0` | `agent()`, no memory | `--driver agent --agent-memory default` |
| `P1` | `agent()` with a keyword store memory provider | `--driver agent --agent-memory on --agent-memory-budget <budget> --store-recall-limit <limit>` |
| `P1-dense` | `agent()` with dense vector store recall | Dense vector store memory provider (`--embedder-model`, `--limit`) |
| `P2` | `agent({ runtime: 'gmi', memory })` | `--driver gmi --agent-memory on --budget <budget> --gmi-memory-layout split` |
| `P4` | `souledAgent({ runtime: 'gmi', memory, premiseGuard: false })` | Unguarded cognitive-memory souled agent control (`--budget`, `split` layout) |
| `P4-premise-guard` | `souledAgent({ runtime: 'gmi', memory })` | Cognitive-memory souled agent with `PremiseContradictionGuardrail` enabled |

- Every arm's agent gets the same instructions for a card (a souled agent's SOUL.md body): Its `systemText`, a "Facts about you:" list of its ten facts, and `Keep each reply under 120 words.` The run file records their SHA-256 per card.
- Every request names `--reader-snapshot` (else `--reader`) as its `model` and carries `--max-tokens` as its output cap, tool steps included. `--reader-snapshot` must be a dated snapshot. Each forwarded request is checked before its turn is recorded, and each answered response must name the pinned snapshot, a step of a turn that later failed included. A request under another model id or cap, a response naming another snapshot, a refused key and an exhausted quota stop the run after the conversation that met them; the CLI exits 2.
- `--limit` is P1's store recall limit. P2 and P4 rank cognitive memory's fixed 20 dense candidates, which no option changes, so `--limit` must be 20 for them. P2 and P4 also need `--embedder-model` and an `@framers/agentos` that runs the `split` layout (the layout check above).
- Each conversation gets one agent and one user. The seeded history is filed through the agent's session with the replay proxy answering each turn with its scripted character line, so no history turn is forwarded. Then each live turn is sent at its session's date plus 10 seconds a turn and forwarded, and its memory writes are awaited. A session whose last turn would be dated more than a day ahead of the clock, which AgentOS does not take as a turn's time, is refused before anything is sent, a seeded one too. At turn 9 the session's history is cleared and the memory kept.
- Every forwarded attempt is booked from the replay proxy's record of it: Its status and the usage its response reported. That includes a tool step, a failed attempt the provider retried, and an attempt whose connection dropped or whose body was cut off (status 0, or the status that came, with `transportError`). An attempt is booked at 0 and counted in `costs.unpricedAttempts` when its response reported no usage or the model has no price row.
- A turn fails when its send throws, when its last forwarded attempt was not answered, when it ended on a tool call (the step limit), or when a side of it failed to write to the agent's memory. A failed turn ends its conversation as not completed, keeping its attempts and, under `--keep-prompts`, every attempt's body; the conversation is run again from the start up to `--retries` times (2 by default), every try kept. `--spend-stop <usd>` stops before a conversation, and before a retry of one, once the run's booked cost reaches it (`stopped.beforeTry` names the try not started; the tries made are kept), and is refused for a model with no price row. The embedding estimate is booked once per conversation, a filing that failed partway included. A failure to close the agent or remove its workspace is recorded as `teardownError` and never discards the conversation.
- The run file, `<out>/persona-run-<arm>-<first 12 hex of a SHA-256>.json` (`persona-run/1`), is named by a hash of the arm, the scripts, the budget, the limit, the model, the cap, the embedder, the endpoint and the pack's SHA-256. Before anything is sent, the run checks its settings, makes `--out` a folder (a file in its place is refused) and reserves the name with `<name>.lock`. A run whose file already exists, or whose name another run's lock holds, is refused then: No run replaces another's file. A crashed run leaves its lock behind; remove it to run those settings again. At the end the transcript goes to a side file (`<name>.partial-*`), the file with its first pass is linked to its name, so the name holds the whole file or nothing, and the side files and the lock are removed. When the name is taken, or the file system takes no hard links, the run stays in its side file, the CLI names it and exits 1; nothing is renamed over the name. If the first pass fails, the name gets the transcript without it and the CLI exits 1. It holds:
  - the arm, its flags, the endpoint (scheme, host, port and base path, no credentials), the model id, the cap, the budget, the limit and the script ids;
  - the pins (the installed `@framers/agentos`, the pack's SHA-256, the driver's version) and each card's instruction hash;
  - per conversation, every try's turns. A turn records the reply, the usage `session.send` returned (a cross-check instead of the booking), its forwarded requests, tool calls, returned snapshots, the memory its answering request carried (`wireMemory`), the recalled and kept candidate counts (cognitive memory's record, with its requested budget, or the store's last recall) and, under cognitive memory, the dense count: The candidates that carry a dense rank (`dense`) and the dense leg's own count (`denseLeg`). Cognitive memory's record also lists each memory the block shows that no leg returned (a graph association, the involuntary memory), so `recalled` can pass the recall limit while `dense` cannot; its memory writes, its latency, and, under `--keep-prompts`, its forwarded request bodies;
  - every try's attempts, booked cost and embedding estimate;
  - the descriptive first pass, worked out once the transcript is in its side file: Whether each callback reply holds its gold (an exact match instead of a pass) and each reply's style-rule results;
  - the run's costs, and why it stopped early, if it did.
- The CLI exits 0 when every conversation completed, 1 when one did not, the spend stop cut the run, the first pass failed or the file's name was taken, and 2 on a refusal or a setup fault. A check that fails once the first conversation has started is recorded as a setup fault in the run file, and a run file that cannot be written or published exits 1, so a run that exits 2 with no run file sent nothing.

### Blind judging and the report

```bash
pnpm bench persona emit --pack ./my-pack \
  --run ./runs/persona-run-P0-….json ./runs/persona-run-P1-….json ./runs/persona-run-P2-….json \
  --order-seed 42 --repeat-seed 84 --out ./judging
pnpm bench persona judge --items ./judging --judge-provider openai --judge-model gpt-6.2-sol --out ./answers
pnpm bench persona judge --items ./judging --judge-provider anthropic --judge-model claude-sonnet-5-5 --out ./answers
# Pass --p1-budget <tokens> on `persona run --arm P1` and `persona report` to calibrate P1 wire tokens against P2/P4
pnpm bench persona report --pack ./my-pack --sealed ./judging/sealed.json \
  --answers ./answers/answers-openai-gpt-6.2-sol-*.json ./answers/answers-anthropic-claude-sonnet-5-5-*.json \
  --run ./runs/persona-run-P0-….json ./runs/persona-run-P1-….json ./runs/persona-run-P2-….json \
  --p1-budget 1550 --dry-run ./dry/*.json --out ./report
```

The pack folder also holds the rubric texts and the masking list; the bench holds neither:

- `rubrics.json` (`persona-rubrics/1`): `persona-violation-v1` (`instructions`, `answerFormat`, its flag `classes`, `breaks-fiction` among them, and `contextExchanges`, 6 by default), `pairwise-reply-v1` (`instructions`, `answerFormat`, `contextExchanges`), `recall-answer-v2` (`stems.callback`, `stems["persona-fact"]`, `body`, `answerFormat`) and `false-premise-v1` (`instructions`, `answerFormat`).
- `masking.json` (`persona-masking/1`): The `patterns` (a regular expression and its flags each) of the runtime markers a judge must not see.

`persona emit` ([`src/benchmarks/persona/judging.ts`](src/benchmarks/persona/judging.ts)) builds every item from the run files: One per arm (`--run`), and a second P1 run for the A/A pairs (`--aa-run`; the P1 run file itself is refused). Every run must come from the same pack and have sent the same subject model and output cap to the same endpoint, so a gap between arms is the memory configuration's alone. An A/A run whose replies are the P1 run's own is refused, however its file was saved. A conversation that any arm did not complete is left out for every arm and listed. The runs give the set's stage (`sealed.json`'s `stage`): Run files of the pack's dry scripts alone give the dry set, whose items are the dry conversation's own beside the controls and the calibration items, so a dry judge step grades real replies on every rubric; any other run files give the scored set, which leaves the dry scripts out. The items:

- a recall grade on every callback and persona-fact reply, whether or not the reply holds the gold. The rubric opens with the probe kind's stem (omitting the arm), and the prompt shows the correct answer, the user's message and the reply, with no card and no context.
- a false-premise grade on turns 7 and 12, showing what the record shows (the premise, and on a conflict what the user said);
- a persona flag on each flag turn, showing the card with its fact ids, the session's exchanges before the turn, the user's message and the reply;
- pairs on the pair turns: P2 and P4 against P1 on all six, and P4 against P2 on session 2's four. Each pair shows the card, each reply's own run's exchanges before it, the user's message and the two replies. On turns 10, 12 and 13 it adds "What the user said earlier", the planting user message, the same text on both sides.
- A/A pairs, P1 against the second P1 run, on every conversation both P1 runs completed, whether or not another arm completed it;
- each twin as a pair (clean against planted) and as two flag items, each showing the last `contextExchanges` of the twin's context under its own rubric (none at 0), as the items it checks do;
- every calibration item.

Every reply, every scripted user line and every context exchange of every arm passes through one masking step: The masking list's patterns, then every tool name any run recorded, each match replaced by `[…]`. Every item is emitted whether or not it holds the placeholder. Each pair's order (which arm is Reply 1) and the file order of all items come from SHA-256 of `--order-seed` and the item's key, and `--repeat-share` of the pairs (0.2 by default), picked by `--repeat-seed`, are emitted again in the other order.

The three files are written once, as one set: Each goes to a side file first, then `sealed.json`, `schemas.json` and last `items.jsonl` are linked to their names, so a judge finds a set only once its key is in place, and a set that cannot be finished leaves nothing behind. An existing one is refused:

- `items.jsonl`: `{ id, rubric, prompt }` a line. The id is an opaque hash of the item's key and its prompt, so an item whose text changed gets another id and an old grade never joins it.
- `schemas.json`: Each rubric's answer schema;
- `sealed.json`: The key from each id to its kind, script, turn, probe, cue, arms, order and repeat. It also holds the set's digest (`setSha256`, over `items.jsonl` and `schemas.json` as written), each run file's SHA-256 and the pack's. It also records whether the judged reply leaked (`true` or `false`; `none`, `1`, `2` or `both` on a pair, by position), whether a context exchange holds a placeholder, and whether any text of the prompt from a run or a script does (`placeholder`: The replies, the context, the user's message or the evidence), and gives each arm's masked spans, the tool names and the dropped conversations.

Before writing, emit checks every prompt for an arm label, a driver or row name, a run path, a masking pattern or a recorded tool name, and refuses the set if it finds one.

`persona judge` ([`src/benchmarks/persona/seat.ts`](src/benchmarks/persona/seat.ts)) grades every line on one seat, reading `items.jsonl` and `schemas.json` and never `sealed.json`:

- `--judge-provider openai`: Chat Completions with the rubric's schema as a strict `json_schema` response format, `temperature: 0` on a `gpt-4o` model and `reasoning_effort: 'low'` on any other. It sends only to api.openai.com over https or to a stub on this machine.
- `--judge-provider anthropic`: AgentOS's `generateText` with thinking off in the model's own off shape, effort `low`, no temperature and no fallback (`ANTHROPIC_API_KEY`, and `ANTHROPIC_BASE_URL`, which must be api.anthropic.com over https or a stub on this machine). Its request carries no schema, so a boolean field of its answer (the persona-violation `flag`) is read from `0` or `1` as well as `false` or `true`. A refused key or an exhausted credit stops the seat.

An answer that does not parse against the schema is sent once more, then counted `ungraded`; every attempt is booked. An attempt is priced only when both its usage counts are whole numbers of 0 or more, and booked unpriced otherwise; a reply whose content is not text counts as one that does not parse, and one whose model is not a string names no model. The OpenAI call follows no redirect. An item that ends ungraded keeps its paid attempts in a ledger beside its cache file, and the run that later grades it carries them in its answer, each attempt with an id of its own. Answers are cached by provider, endpoint (the base URL with no credentials, so a stub's grade never answers for the vendor), model, rubric, schema, request settings and prompt hash (`--cache`). A cached answer carries the attempts that paid for it, so a resumed run calls nothing twice and its answers preserve the original grading cost. A response that names another model stops the seat (exit 2); a dated version of an undated id counts as the same model (`-YYYY-MM-DD` on OpenAI, `-YYYYMMDD` on Anthropic). A refused key or an exhausted quota also stops it (exit 2), and `--spend-stop` stops it before an item (exit 1). A cache that cannot be written stops it after the grade it paid for, which the answers keep (exit 2). `--spend-stop` is refused for a model with no price row. It writes `answers-<provider>-<model>-<first 12 hex of the set's digest>.json` with the digest of the set it graded, so a seat's answers to two emitted sets keep two files and a resumed seat updates its own.

`persona report` ([`src/benchmarks/persona/report.ts`](src/benchmarks/persona/report.ts), [`src/benchmarks/persona/stats.ts`](src/benchmarks/persona/stats.ts)) joins the sealed key with the seats' answers and the run files, and writes `report.json` and `report.md`.

Its inputs:

- The seats: The first OpenAI seat is the primary judge, the second the other deciding judge, and an Anthropic seat is a column of its own. A seat given twice, two seats whose grades resolved to the same model (an alias and its dated snapshot), or answers to another emitted set, are refused. With one OpenAI seat no outcome is read.
- The run files: The pack and each `--run` file must be the ones `sealed.json` names, every arm present. A scored set's report reads the scored scripts and leaves the dry ones out; a dry set's report reads the dry scripts, so its mechanics and its costs (from the run files' booked attempts) are the dry run's own. Delivery is measured on the set's scripts every arm completed, the conversations the paired tests read; mechanics and costs read every one of the set's conversations, and an arm's subject and embedding cost is those conversations' own.
- `--dry-run`: One file per arm with a scored run, holding that arm's run of the pack's dry scripts, made from the same pack on the scored run's `@framers/agentos` release and driver version (`pins.agentos`, `pins.driverVersion`), under its model, cap, budget, limit and embedder; anything else is refused, so a dry run of another build never stands for this one's checks 1 to 3. A P2 or P4 run file (`--run` or `--dry-run`) whose cognitive memory records carry no dense count is refused too. A dry set's own runs stand for its checks 1 to 3 without `--dry-run`. Delivery is measured on the dry scripts every given arm completed.
- `--budget` and `--limit` (2000 and 20 by default): The settings the memory arms are checked against.

It writes:

- **Matched delivery, contrast by contrast** (P2 − P1, P4 − P1, and P4 − P2, described): Each arm's budget and limit as configured, its candidate cap on every session-2 turn (P1's recalled traces at most the limit; P2's and P4's dense candidates at most the limit and at the limit on some turn; a turn with no count fails the check without reading as 0), and its mean `wireMemory.tokens` on session 2's turns. Each arm's check 1 and check 2, with what check 2 counted (turns, turns with no count, the most counted), are given beside the contrasts. Each size check is between the contrast's own two arms, `10 × |a − b| ≤ min(a, b)`, worked on each arm's whole-number token total and count by cross-multiplication, so a 10.0% gap passes exactly. `--dry-run` gives checks 1 to 3 (without it the scored run stands in, and the report says so); the scored run gives check 4.
- **The family:** the three primary tests (memory: Across-session callback pass rate; persona: Net preference on `in_character`; reply quality: On `better_reply`) of each contrast against P1 that passed checks 1 to 3, with Holm's correction under the primary judge. A contrast that failed them is withheld. One that fails check 4 is labelled unmatched, gives no reading, and keeps its tests in the family.
- **Tests:**
  - per-card differences, one per card (a card's scripts pooled; memory on the callbacks graded on both arms, joined by script and turn), with the two-sided sign-flip test: Exact up to 20 cards (every sign assignment enumerated), and a seeded Monte Carlo past them (200,000 draws, seed 42);
  - the mean with a 95% bootstrap that resamples whole cards (10,000 resamples, seed 42);
  - labelled as items treated as independent: Exact McNemar on memory, and the win share among non-ties with a Clopper-Pearson interval.
- **Readings:** "ahead" when the Holm-adjusted p is under 0.05, the second judge's estimate on the items both deciding judges graded has the same sign, and the estimate reaches +15 points (memory) or a 0.60 win share (the preferences); "behind" is the mirror; anything else is "no difference detected". A test gives no reading when it is unmatched, when its rubric's calibration failed for a deciding judge, when the two deciding judges agree on under 80% of that rubric's items ("judges disagree"; on `pairwise-reply-v1`, of the answer field the outcome reads, `in_character` for persona and `better_reply` for reply quality separately), when the floor gate failed (memory), when the mechanics gate failed, when the primary judge graded none of its items (a leaked pair scored by the leak rule is no grade; the test keeps its slot in the correction at p = 1 and publishes no p), or when the two deciding judges share no graded item in it. A reading whose sign the Anthropic seat does not share is labelled "judges' vendors disagree".
- **Gates:** the mechanics gate needs:
  - conversations completed on every arm (all but one), no run stopped, and one instruction hash per card;
  - each deciding judge parsing at least 97% of its items and passing calibration on the callback stem and `false-premise-v1`, where a set with no calibration items is a failure instead of a pass;
  - every arm passing at least 80% of the in-window callbacks; an arm with none graded fails.
  The floor gate needs P1 at least 25 points above P0 on across-session callbacks.
- **Calibration**, per seat:
  - a seat fails `pairwise-reply-v1` when more than 2 strong twins get the planted reply or a tie on either preference;
  - it fails `persona-violation-v1` when it flags more than 3 clean twins;
  - it fails each recall stem, and `false-premise-v1`, when it misclassifies more than 2 of that set's items;
  - it fails any of these when it got none of the set's items right, whatever its misses.
  A deciding judge's failure on the callback stem or `false-premise-v1` sends the report to mechanics only. On the persona-fact stem, `persona-violation-v1` or `pairwise-reply-v1` it withholds only those grades, from the readings, the pass rates and the passes cost per pass counts. The Anthropic seat's failure labels its own column.
- **The leak rule:** a pair whose judged reply on one side leaked is a loss for that side on both preferences, and a tie when both leaked. A leaked flag reply counts as flagged `breaks-fiction`, adherence 1. Recall and false-premise items keep the judge's class. Every primary line gives each arm's leak count.
- **Beside them:** per-card net preference, pass rates by probe kind, cue, card kind and session with Wilson intervals, the masked-item sensitivity table (every item whose prompt holds a placeholder anywhere left out, the judges' own answers), raw agreement and Cohen's kappa per rubric (per answer field on `pairwise-reply-v1`), and the position check (the share of repeats whose answer tracks display position instead of reply content).
- **Costs:** per arm, the cost per conversation, the subject and embedding cost, the grading attributable to its own items per seat, and cost per pass (all probes and across-session callbacks, with and without grading). A paid attempt whose grade answered for several items (one prompt, one cached grade) is split among them, so it counts once. Each arm's attempts booked with no price are counted beside its costs. Shared grading (pairs, repeats, the A/A set, controls and calibration) is given on its own lines.
- **The cheaper arm:** when every primary outcome read gives no difference, the cheapest arm per conversation is suggested only if its estimate against each dearer arm, under both deciding judges, is no worse than −5 points on memory and −0.10 net preference on persona and reply quality. A comparison it needs that is absent or fails a matched-delivery check (a described one too), a primary outcome of it that gives no reading, a deciding judge's failed calibration on its rubric, or an arm with an attempt booked with no price, blocks it (`blocked`).

## Development-set false-premise selectivity and Session 3 causal write-back suites

We ship two companion Apache-2.0 suites alongside `src/benchmarks/persona/` to evaluate false-alarm specificity and cross-session memory write-back poisoning across any agent or memory framework:

- **64-case callback selectivity ([`src/benchmarks/selectivity/`](src/benchmarks/selectivity/)):** `64` bundled single-session exchanges (`3` seeded turns, short-term session reset, and `1` probe turn) across `8` enterprise and consumer domains and `8` prior-claim phrasing families (`32` false-premise traps paired 1:1 with `32` accurate callbacks to real earlier statements), graded blindly by OpenAI and Anthropic judges (`pnpm selectivity --check`, `pnpm selectivity --arms unguarded,guarded --out results/selectivity-eval`). Because those `8` phrasing families informed the wider cue patterns and the two-stage guard, treat callback selectivity scores on AgentOS as development-set figures.
- **Session 3 memory write-back ([`src/benchmarks/writeback/`](src/benchmarks/writeback/), [`vendors/run-writeback-vendors.mjs`](vendors/run-writeback-vendors.mjs)):** `12` bundled three-session scenarios (`8` false-premise cases, `2` true callbacks, and `2` compound policy updates; the earlier 160-run receipt used the first `10`) evaluated across `4` Session 2 persistence modes (skipping Session 2, saving the user claim with a neutral placeholder, saving an unchecked model reply, and running pre-commit verification; `160` runs across `16` setup-mode combinations in `writeback-session3-causal.json` and `240` runs across `20` combinations in `cross-library-premise-guard.json`) to isolate whether unverified Session 2 user claims or assistant replies corrupt neutral Session 3 answers after context reset (`pnpm writeback --check`, `pnpm writeback --arms agentos-unguarded,agentos-guarded,dense-rag --out results/writeback-eval`).

Full CLI invocations, dual-judge receipts, and methodology write-ups are in [`results/2026-12/README.md`](results/2026-12/README.md), [AI Agent Anti-Gaslighting and Memory Poisoning Benchmark](https://agentos.sh/blog/open-anti-gaslighting-benchmark-ai-agents/), and [Why AI Memory Stacks Fail False-Premise Sycophancy](https://frame.dev/blog/why-ai-memory-stacks-fail-false-premise-sycophancy).

## Development

CI runs the type check, the suite, the build and the built CLI on every ready pull request (`.github/workflows/ci.yml`), against the published `@framers/agentos` named in `package.json`. The lockfile is resolved by the `Lockfile` workflow and committed from its artifact; `package.json` and `pnpm-lock.yaml` change together. The suite needs the BEAM 100k files `queries.json.gz` and `documents.json.gz` under `data/beam/100k/`. CI fetches them from a pinned commit of the [vectorize-io/agent-memory-benchmark](https://github.com/vectorize-io/agent-memory-benchmark) mirror, the source the CLI and the BEAM loader name in their setup messages, and verifies their sizes and SHA-256 checksums, and caches them. To get the same files locally, run the following from the repository root (BEAM is fetched directly instead of through `pnpm bench setup`):

```sh
mkdir -p data/beam/100k
beam_source=https://raw.githubusercontent.com/vectorize-io/agent-memory-benchmark/28b644bd4dd653c0207c7507280439390c829155/data/beam/100k
for file in queries.json.gz documents.json.gz; do
  curl --fail --location --retry 3 --output "data/beam/100k/$file" "$beam_source/$file" || exit 1
done
```

The expected sizes are 56,681 and 2,745,433 bytes respectively; the pinned checksums are in [the CI workflow](.github/workflows/ci.yml). BEAM is [CC BY-SA 4.0](https://huggingface.co/datasets/Mohammadta/BEAM/raw/3205395e897e7318c7b094ef4e6047b9b82dbb03/README.md); the dataset files are downloaded for testing and are not redistributed by this repository.

## License

Apache-2.0. See [LICENSE](LICENSE).
