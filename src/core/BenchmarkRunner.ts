/**
 * @file BenchmarkRunner.ts
 * @description Orchestrator that drives one {@link IBenchmark} to completion.
 *
 * The runner owns the case loop, concurrency, caching of
 * {@link CaseRun} / {@link CaseResult}, and populates aggregate cost
 * metrics from the shared {@link CostTracker}. It is intentionally the
 * only place that mutates run-wide state — benchmarks are pure.
 *
 * @module agentos-bench/core/BenchmarkRunner
 */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  BenchCase,
  BenchContext,
  BenchResult,
  CaseResult,
  CaseRun,
  IBenchmark,
  ReaderModel,
  RunConfig,
} from './IBenchmark.js';
import { REFLECTOR_PROMPT_HASH } from '@framers/agentos';
import { EXTRACT_PROMPT_HASH } from '../readers/twoCallReader.js';
import { OM_PROMPT_HASH } from '../observational-memory/prompts.js';
import { Cache } from './Cache.js';
import { CostTracker } from './CostTracker.js';
import { DEFAULT_SMALL_MODEL, DEFAULT_STRONG_MODEL, UNTAGGED_CACHE_MODEL } from './defaultModels.js';
import { AGENTOS_VERSION, AGENT_DRIVER_VERSION, GMI_DRIVER_VERSION, SOULED_DRIVER_VERSION } from '../drivers/constants.js';
import { AGENT_MEMORY_MODES, SOULED_MODES, agentMemoryOf, canonicalGmiRerank, namedStoreRecallLimit, souledAgentosProblem, souledModeOf, souledRecallOf } from '../drivers/agentMemory.js';
import { TURN_DATES_MODES, turnDatesAgentosProblem, turnDatesOf } from '../drivers/turnDates.js';
import { MEMORY_FRAMINGS, memoryFramingOf } from '../drivers/memoryFraming.js';
import { STORE_RECALL_MODES } from '../drivers/storeProvider.js';
import { WIRE_MEMORY_VERSION } from '../drivers/wireMemory.js';
import { GMI_MEMORY_LAYOUTS, MAX_RERANK_INT32, gmiMemoryLayoutProblem, gmiRerankOptionsProblem, isValidPositiveInt32, type GmiRerank } from '../drivers/recall.js';
import { SetupFaultError, setupFaultOf } from './setupFault.js';
import { JUDGE_SNAPSHOT_CHECKED_TAG, isDatedSnapshot } from './snapshots.js';
import { gmiNamedUpstreamProblem, gmiRunRefusal, gmiUpstreamEndpoint } from '../drivers/upstream.js';
import { PRESET_TABLES } from './policyRouter.js';
import { LONGMEMEVAL_ABS_ID_CACHE_TAG, takesAbsIdCacheTag } from '../benchmarks/longmemeval/abstention.js';
import { READER_PROMPT_CACHE_TAG } from '../benchmarks/longmemeval/readerPrompt.js';
import { EVIDENCE_DELIVERY_VERSION, summariseEvidenceDelivery } from './metrics/computeEvidenceDelivery.js';
import { ResultStore } from './ResultStore.js';
import type { IJudge } from '../judges/IJudge.js';
import type { IReader } from '../readers/IReader.js';
import { createReader } from '../readers/createReader.js';
import {
  computeBootstrapCI,
  type BootstrapResult,
} from './metrics/index.js';
import {
  computeJudgeAdversarialRate,
  type AdversarialProbeCase,
} from './metrics/computeJudgeAdversarial.js';

/**
 * Options for constructing a {@link BenchmarkRunner}.
 */
export interface BenchmarkRunnerOptions {
  /** Absolute path to the dataset cache directory (persists across runs). */
  dataDir: string;
  /** Absolute path to the results directory. */
  resultsDir: string;
  /** Judge implementation for external benchmarks. Micro-benchmarks ignore. */
  judge: IJudge;
  /** Optional override for the scratch directory root. Defaults to OS tmp. */
  scratchRoot?: string;
}

/**
 * Resolves sensible defaults for a {@link RunConfig}.
 */
export function resolveRunConfig(cfg: RunConfig): BenchContext['config'] {
  // Step 9 mutex: fact-graph ingest and Observer/Reflector are two
  // competing ingest-time LLM pipelines that mutate the same brain.
  // Running them together is an architectural choice for a future step,
  // not a valid MVP combination.
  if (cfg.factGraphIngest && (cfg.observerReflector || cfg.observerReflectorReplace)) {
    throw new Error(
      '--fact-graph-ingest and --observer-reflector* flags are mutually exclusive. ' +
        'Fact-graph ingest (Step 9) and Observer/Reflector pipeline (Step 7/8) ' +
        'both fire LLM calls at session-ingest time; combining them in a ' +
        'single run would produce entangled signal. Pick one per run.',
    );
  }
  return {
    reader: cfg.reader,
    memoryMode: cfg.memoryMode,
    replayMode: cfg.replayMode,
    concurrency: cfg.concurrency ?? 3,
    sampleN: cfg.sampleN,
    tags: cfg.tags,
    seed: cfg.seed,
    maxUsd: cfg.maxUsd,
    retrievalProfile: cfg.retrievalProfile,
    adaptiveRetrieval: cfg.adaptiveRetrieval,
    retrievalK: cfg.retrievalK,
    stratified: cfg.stratified,
    samplePerType: cfg.samplePerType,
    trackFootprint: cfg.trackFootprint,
    ablateSignal: cfg.ablateSignal,
    ablateMechanism: cfg.ablateMechanism,
    // apiKey stays on the in-memory context so the adapter can use it
    // at retrieval time. Redaction happens in {@link redactSecretsFromConfig}
    // before the config is persisted as part of BenchResult.
    rerank: cfg.rerank,
    // Fingerprint-only: consumers (BenchmarkRunner cache key, sweep
    // reports) need to know WHICH model is generating summaries, not
    // the summarizer instance itself. The instance is plumbed through
    // entry.build() so it lives on the adapter, not ctx.config.
    contextSummaryModel: cfg.contextSummaryModel,
    // How many retrieved chunks the reader sees after rerank. When
    // undefined, the adapter's default (typically 10) applies. When
    // set, case-run cache keys include a `topk:${N}` fingerprint so
    // K=10 and K=15 runs cache independently. See
    // {@link computeCaseRunKeyParts} for the conditional-append logic
    // that preserves pre-change cache entries for K=10 default runs.
    readerTopK: cfg.readerTopK,
    // Step-1 infra: judge-adversarial probe + bootstrap CI knobs.
    // All default-off/undefined; runner treats them as opt-in.
    judgeAdversarial: cfg.judgeAdversarial,
    judgeAdversarialMaxProbes: cfg.judgeAdversarialMaxProbes,
    judgeAdversarialSynthModel: cfg.judgeAdversarialSynthModel,
    bootstrapResamples: cfg.bootstrapResamples,
    // Step-2: session-level hierarchical retrieval knobs.
    sessionRetrieval: cfg.sessionRetrieval,
    sessionRetrievalTopSessions: cfg.sessionRetrievalTopSessions,
    sessionRetrievalChunksPerSession: cfg.sessionRetrievalChunksPerSession,
    // Step-3: hybrid retrieval flag.
    hybridRetrieval: cfg.hybridRetrieval,
    // Step-4: HyDE flag.
    hyde: cfg.hyde,
    // Step-5: FactSupersession flag.
    factSupersession: cfg.factSupersession,
    // Step-6: split-on-ambiguous rerank refinement.
    splitAmbiguous: cfg.splitAmbiguous,
    // Step-7: Observer/Reflector pipeline flag (Tier 2).
    observerReflector: cfg.observerReflector,
    // Step-8: REPLACEMENT semantics for Observer/Reflector.
    observerReflectorReplace: cfg.observerReflectorReplace,
    // Step-9: Mem0-style fact-graph ingest (Tier 3).
    factGraphIngest: cfg.factGraphIngest,
    // Step-13: graph activation wire-up (silent sixth signal fix).
    graphActivation: cfg.graphActivation,
    // Step-14: Emergence-style two-call reader (extract + answer).
    twoCallReader: cfg.twoCallReader,
    // Step-15: Mastra-style Observational Memory (no retrieval).
    observationalMemory: cfg.observationalMemory,
    // Step-15 v2: token target per observer batch in OM ingest.
    omBatchTokenTarget: cfg.omBatchTokenTarget,
    // Step-15 v3: observer ingest mode (per-session | batched | dual-path).
    omMode: cfg.omMode,
    // Step-15 v4a: cross-session reasoning scaffold appended to the OM
    // reader system prompt.
    omReaderScaffold: cfg.omReaderScaffold,
    // Step-15 v4b: synthesis model for hierarchical-mode cross-session
    // synthesis call (typically gpt-4o).
    omSynthesisModel: cfg.omSynthesisModel,
    // Step-15 v5: observer + reflector LLM model (default gpt-6-luna
    // applied at call site). Upgrading to gpt-4o tests observer-tier
    // hypothesis vs Mastra's gemini-2.5-flash observer.
    omObserverModel: cfg.omObserverModel,
    // Step-16: combine OM observation log with HybridRetriever top-K
    // passages in a single reader context.
    omWithRetrieval: cfg.omWithRetrieval,
    // Step-16c v2: per-question dynamic router. When true, classify each
    // question and route to canonical (Step 3 HybridRetriever) or v5 OM
    // based on the per-category Phase A best. Empty/false means use
    // whatever static config the rest of these flags describe.
    omDynamicRouter: cfg.omDynamicRouter ?? false,
    // Step-16c v2: classifier model. Default gpt-6-luna (cheap, fast).
    // Set to gpt-4o for higher classification accuracy when the default
    // misroutes too often (gpt-5-mini measured ~37% at Tier A).
    omClassifierModel: cfg.omClassifierModel,
    // Step-16c v10: use the few-shot variant of the classifier prompt.
    // Adds explicit Question/Category pairs after category definitions
    // to disambiguate SSU-vs-SSA, SSP-vs-SSA, MS-vs-KU confusion patterns.
    omClassifierFewshot: cfg.omClassifierFewshot ?? false,
    // Step-17: scope HybridRetriever to OM-identified candidate sessions
    // by post-hoc filter on retrieved evidence. Eliminates Step 16's
    // pollution from non-gold-session passages.
    omGuidedRetrieval: cfg.omGuidedRetrieval ?? false,
    // Step-17: number of candidate sessions to keep. Smaller K narrows
    // scope (less pollution) but risks missing the gold session.
    omGuidedRetrievalK: cfg.omGuidedRetrievalK,
    // Step-19A/B/C: per-case retriever overrides for MS-classified
    // cases (only applied when omDynamicRouter is on AND the v10
    // classifier predicts 'multi-session'). Each variant cache-keys
    // independently so all three can fire at Tier A in parallel.
    omRetrieverMsKOverride: cfg.omRetrieverMsKOverride,
    omRetrieverMsBm25Weight: cfg.omRetrieverMsBm25Weight,
    omRetrieverMsOverFetchMultiplier: cfg.omRetrieverMsOverFetchMultiplier,
    allowOracleCategoryRouting: cfg.allowOracleCategoryRouting,
    captureRetentionInputs: cfg.captureRetentionInputs,
    // Tier 3 policy router — per-query backend selection based on
    // classifier + routing table + optional budget envelope. Mutually
    // exclusive with omDynamicRouter (validated at CLI layer).
    policyRouter: cfg.policyRouter,
    policyRouterPreset: cfg.policyRouterPreset,
    policyRouterBudgetPerQuery: cfg.policyRouterBudgetPerQuery,
    policyRouterBudgetMode: cfg.policyRouterBudgetMode,
    // RetrievalConfigRouter — per-case retrieval-config dispatch on
    // canonical-hybrid backend (orthogonal to policyRouter's backend
    // axis). Calibrated from 2026-04-26 LongMemEval-M Phase A N=54
    // ablation matrix.
    retrievalConfigRouter: cfg.retrievalConfigRouter,
    // Embedder model id used at ingest. Loadbearing for cache
    // fingerprint partitioning - different embedders produce different
    // retrieval orderings, so cached case-runs MUST partition by it.
    embedderModel: cfg.embedderModel,
    // The GMI driver and its recall settings (fingerprinted below), and the
    // case-id list. Pinned by tests/resolveRunConfigContract.spec.ts.
    // A driver run that names no upstream (one built without the CLI) takes
    // it from the environment, where the driver itself reads it, so its
    // cache key still tells a stub's answers from the provider's. A named
    // one is kept in the form the CLI writes (scheme, host, port and base
    // path), so the run file and the cache key carry that form alone.
    driver: cfg.driver,
    // The souled driver's row (--souled-mode).
    souledMode: cfg.souledMode,
    gmiResendMemory: cfg.gmiResendMemory ?? false,
    premiseGuardrail: cfg.premiseGuardrail ?? false,
    gmiRecall: cfg.gmiRecall,
    gmiUpstream:
      cfg.gmiUpstream !== undefined
        ? gmiUpstreamEndpoint({ OPENAI_BASE_URL: cfg.gmiUpstream })
        : cfg.driver
          ? gmiUpstreamEndpoint()
          : undefined,
    caseIdsFile: cfg.caseIdsFile,
    // The snapshot a driver run's answers must come from (snapshots.ts).
    readerSnapshot: cfg.readerSnapshot,
    // What a driver's agent remembers, the run whose blocks it replays, kept prompts and the spend stop.
    agentMemory: cfg.agentMemory,
    frozenFrom: cfg.frozenFrom,
    keepPrompts: cfg.keepPrompts,
    spendStop: cfg.spendStop,
    // The time each driver turn is sent at (--turn-dates).
    turnDates: cfg.turnDates,
    // The agent driver's memory controls (--memory-framing, --store-recall-limit, --store-recall-mode, --agent-memory-budget).
    memoryFraming: cfg.memoryFraming,
    storeRecallLimit: cfg.storeRecallLimit,
    storeRecallMode: cfg.storeRecallMode,
    agentMemoryBudget: cfg.agentMemoryBudget,
    // Per-category reader-tier router preset. Loadbearing for cache
    // fingerprint partitioning - different reader presets dispatch
    // different reader models per case, so cached case-runs MUST
    // partition by preset id.
    readerRouter: cfg.readerRouter,
    // Stage C / Tier 4a: session-level NDCG retrieval post-process
    // (Emergence-style). Applies to canonical path only.
    sessionLevelNdcg: cfg.sessionLevelNdcg,
    sessionLevelNdcgTopK: cfg.sessionLevelNdcgTopK,
    // Stage F-2: --no-abstention reader-prompt variant for OOD benchmarks
    // whose non-adversarial categories guarantee answerability (LOCOMO).
    // Pinned by tests/resolveRunConfigContract.spec.ts.
    noAbstention: cfg.noAbstention,
    // Stage I: --entity-linking weight for Mem0-v3-style post-retrieval
    // re-rank. Pinned by tests/resolveRunConfigContract.spec.ts.
    entityLinking: cfg.entityLinking,
    // Stage E: --typed-network variant for the Hindsight 4-network
    // typed observer. Pinned by tests/resolveRunConfigContract.spec.ts.
    typedNetwork: cfg.typedNetwork,
    offset: cfg.offset,
    shard: cfg.shard,
    neighborWindow: cfg.neighborWindow,
    temporalHeaders: cfg.temporalHeaders,
    outputPath: cfg.outputPath,
  };
}

/**
 * Parse a 1-based `<index>/<total>` shard specification (for example `1/10` or `7/20`).
 */
export function parseShardSpec(raw: string): { index: number; total: number } {
  const trimmed = String(raw ?? '').trim();
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(trimmed);
  if (!match) {
    throw new Error(`--shard must be '<index>/<total>' using positive integers (e.g. '1/10'), got '${raw}'`);
  }
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(total) || index < 1 || total < 1 || index > total || total > 1000) {
    throw new Error(`--shard requires 1 <= index <= total <= 1000, got '${raw}'`);
  }
  return { index, total };
}

/**
 * Deterministically slice loaded benchmark cases by `offset`, `sampleN`, and
 * 1-based contiguous `shard` (`[floor((i-1)*N/total), floor(i*N/total))`),
 * guaranteeing an exact, order-preserving disjoint partition across `1..total`.
 */
export function selectConfiguredCases<T>(
  allCases: readonly T[],
  config: Pick<RunConfig, 'offset' | 'sampleN' | 'shard'>,
): T[] {
  let working: T[] = [...allCases];
  if (config.offset !== undefined) {
    if (!Number.isSafeInteger(config.offset) || config.offset < 0) {
      throw new Error(`offset must be a non-negative integer, got '${String(config.offset)}'`);
    }
    working = working.slice(config.offset);
  }
  if (typeof config.sampleN === 'number') {
    working = working.slice(0, config.sampleN);
  }
  if (config.shard !== undefined) {
    const { index, total } = config.shard;
    if (
      !Number.isSafeInteger(index) ||
      !Number.isSafeInteger(total) ||
      index < 1 ||
      total < 1 ||
      index > total
    ) {
      throw new Error(`invalid shard spec: ${JSON.stringify(config.shard)}`);
    }
    const n = working.length;
    const start = Math.floor(((index - 1) * n) / total);
    const end = Math.floor((index * n) / total);
    working = working.slice(start, end);
  }
  return working;
}

/**
 * Produce a persistence-safe copy of a {@link RunConfig} with every
 * secret stripped. Call this before a config is written to disk or
 * serialized into a {@link BenchResult} — run JSONs land in
 * `results/runs/` and can be committed, so the original apiKey must
 * never leave memory.
 */
export function redactSecretsFromConfig(cfg: RunConfig): RunConfig {
  if (!cfg.rerank) return cfg;
  return {
    ...cfg,
    rerank: {
      provider: cfg.rerank.provider,
      model: cfg.rerank.model,
      candidateMultiplier: cfg.rerank.candidateMultiplier,
      // apiKey intentionally omitted — never persist secrets.
    },
  };
}

/**
 * Schema-version marker for cache invalidation. Bump when the base set
 * of parts composed into a case-run cache key changes. Parts are
 * joined via `\x1f` in {@link hashKey}, so adding OR removing a part
 * breaks all prior cache entries — always-append patterns for new
 * fingerprints MUST be conditional (see `readerTopK` below) so
 * backwards-compat stays intact.
 *
 * History:
 *   v2 — initial schema (pre-prompt-version tracking)
 *   v3 — v6 prompt experiment (reverted, regressed -10pp)
 *   v4 — v7 prompt experiment (reverted, regressed all 3 benchmarks)
 *   v5 — v8 prompt (explicit abstention wording, same rule)
 *   v6 — v9 prompt (personalization rule for advice questions)
 *   v7 — Fix A: session-diverse top-K (MAX_CHUNKS_PER_SESSION=3)
 *   v8 — Fix A reverted. Bumped to discard v7 cache entries that
 *        were written during the Fix A smoke — the revert restored
 *        the code but the cache kept the regressed answers. Also
 *        marks the readerTopK-helper extraction (no user-visible
 *        behavior change on the default path, but clean slate lets
 *        the K=10 baseline reflect post-revert code accurately).
 *   v9 — Historical `at` timestamps on encode/retrieve, factual
 *        scoring weights, pre-cutoff typedNetwork fusion, per-case
 *        SessionSummaryStore isolation, and LoCoMo blip_caption text.
 */
const CASE_RUN_SCHEMA_VERSION = 'v9';

/**
 * Why a run's agent driver memory controls cannot act, or null: `--memory-framing` is the agent driver's, and
 * `strip-datamark` needs a memory mode that sends a block (`on`, `frozen`, `gold`); `--store-recall-limit` and
 * `--agent-memory-budget` bound the memory store's recall, which only `--driver agent --agent-memory on` has, and each
 * is a whole number of 1 or more.
 */
export function agentMemoryControlProblem(
  config: Pick<RunConfig, 'driver' | 'agentMemory' | 'memoryFraming' | 'storeRecallLimit' | 'storeRecallMode' | 'agentMemoryBudget'>,
): string | null {
  if (config.memoryFraming !== undefined) {
    if (!MEMORY_FRAMINGS.includes(config.memoryFraming)) {
      return `--memory-framing must be 'production' | 'strip-datamark', got '${String(config.memoryFraming)}'`;
    }
    if (config.driver !== 'agent') return '--memory-framing sets how the agent driver sends its memory: it takes effect only with --driver agent';
    if (config.memoryFraming === 'strip-datamark' && agentMemoryOf(config) === 'default') {
      return '--memory-framing strip-datamark rewrites the memory block, which only --agent-memory on, frozen or gold sends';
    }
  }
  if (config.storeRecallMode !== undefined) {
    if (!STORE_RECALL_MODES.includes(config.storeRecallMode)) {
      return `--store-recall-mode must be 'keyword' | 'dense', got '${String(config.storeRecallMode)}'`;
    }
    if (config.driver !== 'agent' || agentMemoryOf(config) !== 'on') {
      return "--store-recall-mode sets how the memory store recalls, which only --driver agent --agent-memory on has";
    }
  }
  for (const [flag, value] of [
    ['--store-recall-limit', config.storeRecallLimit],
    ['--agent-memory-budget', config.agentMemoryBudget],
  ] as const) {
    if (value === undefined) continue;
    if (config.driver !== 'agent' || agentMemoryOf(config) !== 'on') {
      return '--store-recall-limit and --agent-memory-budget bound the memory store\'s recall, which only --driver agent --agent-memory on has';
    }
    if (!Number.isInteger(value) || value < 1) return `${flag} must be a whole number of 1 or more, got ${String(value)}`;
  }
  return null;
}

/**
 * Fixed context needed for a case-run cache key beyond `RunConfig`:
 * benchmark identity, the case id, and the judge identity.
 */
export interface CaseKeyContext {
  benchmarkId: string;
  benchmarkVersion: string;
  caseId: string;
  judgeModel: string;
  judgeRubricVersion: string;
  /** The SHA-256 of `config.frozenFrom`'s bytes, so a replayed block keys by what the file held. */
  frozenFromSha256?: string;
}

/**
 * The version of the scores a LongMemEval case result carries beside its grade: `answerOverlap` (named
 * `evidenceUsed` before, with the question's 3-grams now left out) and the stage scores (an unmapped id keeps its
 * slot, precision counts items, an empty stage that ran scores 0). On every LongMemEval case-result key, whatever the
 * memory mode, so a result scored before them is scored again; the case-run key, and so the cached answer, stays.
 */
export const LONGMEMEVAL_CASE_SCORES_TAG = 'longmemeval-case-scores:2';

/**
 * Build the ordered `runKeyParts` + `resultKeyParts` arrays that
 * `BenchmarkRunner.runOneCase` feeds into {@link hashKey}. Extracted
 * as a standalone helper so `readerTopK.spec.ts` can verify
 * propagation and backwards-compatibility without spinning up a full
 * benchmark run.
 *
 * Invariants pinned by tests:
 *   - When `config.readerTopK` is undefined, the key omits the top-k
 *     fingerprint.
 *   - When `config.readerTopK` is set, a `topk:${N}` element is
 *     appended, producing distinct hashes for K=10 vs K=15.
 *   - A LongMemEval case whose id ends in `_abs` gets
 *     `LONGMEMEVAL_ABS_ID_CACHE_TAG` appended to its result key only
 *     (tests/longmemevalAbstentionIds.spec.ts).
 */
export function computeCaseRunKeyParts(
  config: BenchContext['config'],
  keyCtx: CaseKeyContext,
): { runKeyParts: unknown[]; resultKeyParts: unknown[] } {
  // When a neural reranker is active the retrieval ordering changes;
  // cache keys MUST reflect that so cognitive-only cached runs don't
  // accidentally pollute a reranked sweep.
  const rerankFingerprint = config.rerank
    ? `rerank:${config.rerank.provider}:${config.rerank.model ?? 'default'}:cm${config.rerank.candidateMultiplier ?? 3}`
    : '';
  // Session-level contextual retrieval (Anthropic Sep 2024 variant)
  // changes every embedded chunk at ingest — the cache key MUST
  // reflect that so a non-contextual run doesn't return answers
  // embedded with context, or vice versa. Fingerprint is just the
  // model id; the summary content hashes live in the summarizer's
  // own on-disk cache. When contextSummaryModel is undefined, the
  // fingerprint is empty so the cache is shared across
  // non-contextual runs.
  const contextSummaryFingerprint = config.contextSummaryModel
    ? `ctx:${config.contextSummaryModel}`
    : '';

  const runKeyParts: unknown[] = [
    'case-run',
    CASE_RUN_SCHEMA_VERSION,
    keyCtx.benchmarkId,
    keyCtx.benchmarkVersion,
    keyCtx.caseId,
    config.reader,
    config.memoryMode,
    config.replayMode,
    // Ablation flags change the retrieval behaviour, so they must
    // participate in the cache key.
    config.ablateSignal ?? '',
    config.ablateMechanism ?? '',
    rerankFingerprint,
    contextSummaryFingerprint,
  ];
  const resultKeyParts: unknown[] = [
    'case-result',
    CASE_RUN_SCHEMA_VERSION,
    keyCtx.benchmarkId,
    keyCtx.benchmarkVersion,
    keyCtx.caseId,
    config.reader,
    config.memoryMode,
    config.replayMode,
    config.ablateSignal ?? '',
    config.ablateMechanism ?? '',
    rerankFingerprint,
    contextSummaryFingerprint,
    keyCtx.judgeModel,
    keyCtx.judgeRubricVersion,
    // A dated judge's grade is kept only once its response's snapshot was checked (snapshots.ts): conditional, so
    // an alias judge's keys stay as they were.
    ...(isDatedSnapshot(keyCtx.judgeModel) ? [JUDGE_SNAPSHOT_CHECKED_TAG] : []),
  ];

  // Conditional append (see spec §2): add the readerTopK fingerprint
  // ONLY when explicitly set. `hashKey` joins all parts with `\x1f`
  // separators — appending even an empty-string part would change
  // the canonical serialization and invalidate default cache entries.
  if (config.readerTopK) {
    const topKTag = `topk:${config.readerTopK}`;
    runKeyParts.push(topKTag);
    resultKeyParts.push(topKTag);
  }

  // Embedder fingerprint (2026-04-27) — load-bearing for retrieval
  // orderings. Different embedders produce wildly different recall +
  // NDCG (CharHash 76.6% vs text-embedding-3-small 83.2% on
  // LongMemEval-S Tier 3 min-cost), so case-run + case-result caches
  // MUST partition by embedder. Conditional append: omit when
  // embedderModel is undefined so prior CharHash-fallback runs keep
  // their cache hashes (those runs predate this fingerprint and
  // semantically used the CharHash stub).
  // A souled row of the soul store's keyword recall embeds nothing, so the embedder named for the run is no part of
  // its answer: not keyed, so a sweep that names one embedder for every row reuses those rows' answers whatever it is.
  const embeds = !(config.driver === 'souled' && souledModeOf(config) !== 'gmi-memory');
  if (config.embedderModel && embeds) {
    const embedderTag = `embedder:${config.embedderModel}`;
    runKeyParts.push(embedderTag);
    resultKeyParts.push(embedderTag);
  }

  // AgentOS defaults can change between releases on either path.
  // Driver keys also partition by driver version, upstream, and recall.
  if (config.driver) {
    const version =
      config.driver === 'agent' ? AGENT_DRIVER_VERSION : config.driver === 'souled' ? SOULED_DRIVER_VERSION : GMI_DRIVER_VERSION;
    if (config.driver === 'gmi' && agentMemoryOf(config) === 'on') {
      runKeyParts.push('cognitive-seat:1');
      resultKeyParts.push('cognitive-seat:1');
    }
    // A souled row's recall is keyed as the driver reads it (budget, layout, then retrieval, each only when set), so a
    // caller that orders or leaves them out otherwise shares the keys of the CLI's run; a --driver gmi row keeps its
    // keys while normalizing `rerank` into canonical property order (reading each key once) so key-order drift or
    // getters cannot skew keys.
    let recall: Record<string, unknown>;
    if (config.driver === 'souled') {
      recall = souledRecallOf(config) as Record<string, unknown>;
    } else if (config.gmiRecall !== undefined) {
      const source = config.gmiRecall as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      let sawRerank = false;
      for (const k of Object.keys(source)) {
        const val = source[k];
        if (k === 'rerank') {
          sawRerank = true;
          if (val !== undefined) out.rerank = canonicalGmiRerank(val as GmiRerank);
        } else if (val !== undefined) {
          out[k] = val;
        }
      }
      if (!sawRerank) {
        const inheritedRerank = source.rerank;
        if (inheritedRerank !== undefined) out.rerank = canonicalGmiRerank(inheritedRerank as GmiRerank);
      }
      recall = out;
    } else {
      recall = {};
    }
    const driverTag = `driver:${config.driver}:${version}:agentos@${AGENTOS_VERSION}:${config.gmiUpstream ?? ''}:${JSON.stringify(recall)}`;
    runKeyParts.push(driverTag);
    resultKeyParts.push(driverTag);
    // Conditional, so a --driver gmi run with memory on keeps the keys it always had.
    const mode = agentMemoryOf(config);
    if (mode !== agentMemoryOf({ driver: config.driver })) {
      runKeyParts.push(`agent-memory:${mode}`);
      resultKeyParts.push(`agent-memory:${mode}`);
    }
    // A souled run's row: its runtime and whether cognitive memory runs. Unset is `gmi`, keyed as `gmi`.
    if (config.driver === 'souled') {
      if (config.gmiResendMemory) {
        runKeyParts.push('resend-memory');
        resultKeyParts.push('resend-memory');
      }
      if (config.premiseGuardrail) {
        runKeyParts.push('premise-guardrail');
        resultKeyParts.push('premise-guardrail');
      }
      runKeyParts.push(`souled-mode:${souledModeOf(config)}`);
      resultKeyParts.push(`souled-mode:${souledModeOf(config)}`);
    }
    if (mode === 'frozen') {
      runKeyParts.push(`frozen-from:${keyCtx.frozenFromSha256 ?? config.frozenFrom ?? ''}`);
      resultKeyParts.push(`frozen-from:${keyCtx.frozenFromSha256 ?? config.frozenFrom ?? ''}`);
    }
    // The time each turn is sent at changes the agent's memory block: an answer given under one mode never serves
    // another. Unset is `all`, keyed as `all`.
    runKeyParts.push(`turn-dates:${turnDatesOf(config)}`);
    resultKeyParts.push(`turn-dates:${turnDatesOf(config)}`);
    // The agent driver's memory controls change what the model reads. Conditional, so a run that sets none keeps the
    // keys it had: production framing, the store's own limit (named or not) and the library's budget.
    // A strip row's key names its framing's version: `/2` sends the system line without its sentence about the marks,
    // so an answer cached while the line still named them is asked again.
    const recallLimit = namedStoreRecallLimit(config);
    const controls = [
      ...(memoryFramingOf(config) === 'strip-datamark' ? ['memory-framing:strip-datamark/2'] : []),
      ...(config.storeRecallMode === 'dense' ? ['store-recall-mode:dense'] : []),
      ...(recallLimit !== undefined ? [`store-recall-limit:${recallLimit}`] : []),
      ...(config.agentMemoryBudget !== undefined ? [`agent-memory-budget:${config.agentMemoryBudget}`] : []),
    ];
    runKeyParts.push(...controls);
    resultKeyParts.push(...controls);
    // Every driver case records the memory tokens its answering request carried: an answer cached before the record
    // existed has none, so it is asked again.
    runKeyParts.push(WIRE_MEMORY_VERSION);
    resultKeyParts.push(WIRE_MEMORY_VERSION);
    // Conditional, so the keys of a run that pins no snapshot stay as they were.
    if (config.readerSnapshot) {
      runKeyParts.push(`snapshot:${config.readerSnapshot}`);
      resultKeyParts.push(`snapshot:${config.readerSnapshot}`);
    }
  } else {
    const agentosTag = `agentos@${AGENTOS_VERSION}`;
    runKeyParts.push(agentosTag);
    resultKeyParts.push(agentosTag);
  }
  // A cached answer made without --keep-prompts has no kept request to give: a run that keeps them asks again.
  if (config.keepPrompts) {
    runKeyParts.push('keep-prompts');
    resultKeyParts.push('keep-prompts');
  }
  // The full-cognitive reader prompt's version: an answer an earlier prompt gave never serves a run on this one.
  // Conditional, so the keys of the other paths stay as they were.
  if (config.memoryMode === 'full-cognitive' && !config.driver) {
    runKeyParts.push(READER_PROMPT_CACHE_TAG);
    resultKeyParts.push(READER_PROMPT_CACHE_TAG);
  }
  // A LongMemEval case answered on a path that records delivered evidence (full-cognitive, either driver) carries
  // the record in its answer's metadata: an answer cached before the record existed would have none, so it is not
  // reused. Conditional, so the keys of the other paths and benchmarks stay as they were.
  if (String(keyCtx.benchmarkId ?? '').startsWith('longmemeval') && (config.driver || config.memoryMode === 'full-cognitive')) {
    runKeyParts.push(EVIDENCE_DELIVERY_VERSION);
    resultKeyParts.push(EVIDENCE_DELIVERY_VERSION);
  }
  // The scores a LongMemEval result carries changed on every memory mode: its result is scored again, its answer
  // reused.
  if (String(keyCtx.benchmarkId ?? '').startsWith('longmemeval')) {
    resultKeyParts.push(LONGMEMEVAL_CASE_SCORES_TAG);
  }

  // Reader-router fingerprint (2026-04-28) — load-bearing because the
  // active preset selects the per-case answer reader, which directly
  // changes the LLM call that produces the cached actualOutput. Different
  // presets pick different readers per category and therefore produce
  // different answers; sharing a cache entry across them would silently
  // mislabel runs. Conditional append: omit when readerRouter is undefined
  // so single-reader runs (the default) keep their existing cache hashes.
  if (config.readerRouter) {
    const readerRouterTag = `reader-router:${config.readerRouter}`;
    runKeyParts.push(readerRouterTag);
    resultKeyParts.push(readerRouterTag);

    // The presets' `gpt-5-mini` tier answers on the small default model, so
    // its answers never share a bucket with the calibrated gpt-5-mini runs.
    const tierModelTag = `reader-router-tier:gpt-5-mini=${DEFAULT_SMALL_MODEL}`;
    runKeyParts.push(tierModelTag);
    resultKeyParts.push(tierModelTag);
    if (config.readerRouter === 'min-cost-best-cat-gpt5-tr-2026-04-29') {
      const strongTierModelTag = `reader-router-tier:gpt-5=${DEFAULT_STRONG_MODEL}`;
      runKeyParts.push(strongTierModelTag);
      resultKeyParts.push(strongTierModelTag);
    }

    // Standalone-classifier mode (2026-04-28-v2). When `--reader-router` is
    // on AND no other classifier-firing router is active (no `--policy-router`,
    // no `--om-dynamic-router`, no `--retrieval-config-router`), the bench
    // now fires its OWN gpt-6-luna classifier call to drive reader dispatch.
    // Prior cache buckets in this configuration were generated WITHOUT
    // dispatch (the classifier never fired and `dispatchedReader` fell
    // through to `--reader`); they are NOT compatible with the new dispatch
    // path. Tag this mode separately so those stale buckets don't bleed in.
    // Conditional append: tag only fires in the standalone path, so caches
    // from runs that pair readerRouter with another router stay untouched.
    const hasOtherClassifierRouter = Boolean(
      config.policyRouter ||
        config.omDynamicRouter ||
        config.retrievalConfigRouter,
    );
    if (!hasOtherClassifierRouter) {
      const standaloneTag = 'reader-router-standalone-classifier:v1';
      runKeyParts.push(standaloneTag);
      resultKeyParts.push(standaloneTag);
    }

    // Classifier-model fingerprint (2026-04-28). Same rationale as the
    // policy-router classifier-fingerprint: the reader router dispatches the
    // answer reader from the few-shot classifier's predicted
    // category, so different classifier models produce different per-case
    // dispatch decisions and different cached actualOutputs. Omitted only
    // for gpt-5-mini, the model behind the untagged reader-router buckets.
    // Idempotent w.r.t. the policy-router tag: when both are set with the
    // same overridden classifier the same tag is appended twice, hashing the
    // same way (cache keys join with `|`, so duplicates collapse to identity).
    const classifierModel = config.omClassifierModel ?? DEFAULT_SMALL_MODEL;
    if (classifierModel !== UNTAGGED_CACHE_MODEL) {
      const classifierTag = `om-classifier:${classifierModel}`;
      runKeyParts.push(classifierTag);
      resultKeyParts.push(classifierTag);
    }
  }

  // Session-level retrieval fingerprint (Step 2): conditional append
  // so runs without the flag keep their baseline cache hashes intact.
  // Pattern matches readerTopK from Step 1.
  if (config.sessionRetrieval) {
    const k = config.sessionRetrievalTopSessions ?? 5;
    const m = config.sessionRetrievalChunksPerSession ?? 3;
    const srTag = `session-retrieval:k=${k},m=${m}`;
    runKeyParts.push(srTag);
    resultKeyParts.push(srTag);
  }

  // Hybrid retrieval fingerprint (Step 3): conditional append so
  // non-hybrid runs keep their cache hashes intact.
  if (config.hybridRetrieval) {
    runKeyParts.push('hybrid-retrieval:rrf');
    resultKeyParts.push('hybrid-retrieval:rrf');
  }

  // HyDE fingerprint (Step 4): conditional append so runs without
  // the flag keep their cache hashes intact.
  if (config.hyde) {
    runKeyParts.push('hyde:enabled');
    resultKeyParts.push('hyde:enabled');
  }

  // FactSupersession fingerprint (Step 5): conditional append so
  // non-FS runs keep their cache hashes intact.
  if (config.factSupersession) {
    runKeyParts.push('fact-supersession:llm');
    resultKeyParts.push('fact-supersession:llm');
  }

  // Split-on-ambiguous fingerprint (Step 6): conditional append so
  // runs without the flag keep their cache hashes intact. Threshold
  // is part of the tag so different thresholds cache independently.
  if (config.splitAmbiguous && config.splitAmbiguous > 0) {
    const tag = `split-ambiguous:${config.splitAmbiguous}`;
    runKeyParts.push(tag);
    resultKeyParts.push(tag);
  }

  // Observer/Reflector fingerprint (Step 7 / Step 8): conditional append
  // distinguishes additive overlay (`on`) from replacement. The `-v2`
  // bump on replace invalidates prior Step 8 first-wave cache entries
  // that pre-date the `flushReflection` scopeOverride fix (reflections
  // landed in wrong collections before the fix, producing empty retrieval).
  if (config.observerReflector) {
    const tag = config.observerReflectorReplace
      ? 'observer-reflector:replace-v2'
      : 'observer-reflector:on';
    runKeyParts.push(tag);
    resultKeyParts.push(tag);
    // The invoker runs on the small default model; buckets written by
    // gpt-5-mini stay out of these runs.
    const observerReflectorModelTag = `observer-reflector-model:${DEFAULT_SMALL_MODEL}`;
    runKeyParts.push(observerReflectorModelTag);
    resultKeyParts.push(observerReflectorModelTag);
    // Content-addressed: include the reflector prompt's hash so any
    // prompt edit (Step 11 tuning, future iterations) automatically
    // invalidates cached answers. No manual fingerprint bump needed.
    runKeyParts.push(`reflector-prompt:${REFLECTOR_PROMPT_HASH.slice(0, 12)}`);
    resultKeyParts.push(`reflector-prompt:${REFLECTOR_PROMPT_HASH.slice(0, 12)}`);
    // Step 12 BM25 parity fingerprint (ADDITIVE mode only). Present
    // whenever ADDITIVE observer is enabled so cached entries are
    // separated from pre-Step-12 Step 7 / Step 11 runs. REPLACEMENT
    // mode already indexed reflection traces into BM25 via its own
    // block, so no fingerprint change is needed for `replace-v2`.
    if (!config.observerReflectorReplace) {
      runKeyParts.push('step-12-bm25-parity-sweep');
      resultKeyParts.push('step-12-bm25-parity-sweep');
    }
  }

  // Fact-graph ingest fingerprint (Step 9): conditional append so runs
  // without the flag keep their cache hashes intact. Includes the
  // extractor-model + schema version so future prompt/schema iterations
  // can bump the fingerprint (`:v1` → `:v2`) without invalidating
  // unrelated runs.
  if (config.factGraphIngest) {
    const factGraphTag = `fact-graph-ingest:${DEFAULT_SMALL_MODEL}:v1`;
    runKeyParts.push(factGraphTag);
    resultKeyParts.push(factGraphTag);
  }

  // Step 13 graph-activation fingerprint. Conditional append so Tier 1
  // (flag off) cache entries remain valid; flag-on runs get a fresh
  // case-run bucket because activation scoring changes the composite
  // ordering and therefore the retrieved top-K that the reader sees.
  if (config.graphActivation) {
    runKeyParts.push('step-13-graph-activation:v1');
    resultKeyParts.push('step-13-graph-activation:v1');
  }

  // Step 14 two-call reader fingerprint. Content-addressed via the
  // extract-prompt hash so any prompt edit auto-invalidates cached
  // answers (mirrors the REFLECTOR_PROMPT_HASH pattern from Step 11).
  if (config.twoCallReader) {
    const tag = `step-14-two-call-reader:${EXTRACT_PROMPT_HASH.slice(0, 12)}`;
    runKeyParts.push(tag);
    resultKeyParts.push(tag);
  }

  // Step 15 observational-memory fingerprint. Content-addressed via the
  // combined observer/reflector/context prompt hash so any prompt edit
  // auto-invalidates cached answers. Also: OM completely changes the
  // reader's context (no retrieval, full observation log instead), so
  // flag-on runs must be in a fresh bucket from any prior step.
  if (config.observationalMemory) {
    const tag = `step-15-om:${OM_PROMPT_HASH.slice(0, 12)}`;
    runKeyParts.push(tag);
    resultKeyParts.push(tag);

    // Step-15 v2: batching strategy + target size. Orthogonal to prompt
    // hash so ablations at different batch targets don't collide in the
    // cache. Default 24_000 matches Mastra's messageTokens ×
    // bufferActivation (30_000 × 0.8) and is applied here even when the
    // config field is undefined, so `--observational-memory` alone runs
    // the v2 batched code path.
    // Step-15 v3: observer ingest config. Mode + batch target both feed
    // the tag so per-session / batched / dual-path variants — and
    // different batch targets within a mode — all cache independently.
    // Replaces the Step-15 v2 `step-15-om-batching:v2:{target}` tag.
    const omMode = config.omMode ?? 'dual-path';
    const batchTokenTarget = config.omBatchTokenTarget ?? 24_000;
    const configTag = `step-15-om-config:${omMode}:${batchTokenTarget}`;
    runKeyParts.push(configTag);
    resultKeyParts.push(configTag);

    // Step-15 v4a: cross-session reasoning scaffold on the reader
    // system prompt. Only appended to the tag when on so existing
    // runs without the scaffold keep their cache bucket.
    if (config.omReaderScaffold) {
      const scaffoldTag = 'step-15-om-scaffold:v4a';
      runKeyParts.push(scaffoldTag);
      resultKeyParts.push(scaffoldTag);
    }

    // Step-15 v4b: hierarchical-mode synthesis model. Different models
    // produce different synthesis outputs, so cache independently.
    if (omMode === 'hierarchical' && config.omSynthesisModel) {
      const synthesisTag = `step-15-om-synthesis:${config.omSynthesisModel}`;
      runKeyParts.push(synthesisTag);
      resultKeyParts.push(synthesisTag);
    }

    // Step-15 v5: observer + reflector LLM model. Tagged unless it is
    // gpt-5-mini, the model behind the untagged v1-v4 buckets. Different
    // observer models produce materially different observation content.
    const observerModel = config.omObserverModel ?? DEFAULT_SMALL_MODEL;
    if (observerModel !== UNTAGGED_CACHE_MODEL) {
      const observerTag = `step-15-om-observer:${observerModel}`;
      runKeyParts.push(observerTag);
      resultKeyParts.push(observerTag);
    }

    // Step-16: OM + HybridRetriever combined. Only tagged when on so
    // existing Step-15 OM-only cache buckets stay untouched. Presence
    // of the tag signals the reader saw both observation log and
    // retrieved top-K passages.
    if (config.omWithRetrieval) {
      const retrievalTag = 'step-16-om-retrieval:v1';
      runKeyParts.push(retrievalTag);
      resultKeyParts.push(retrievalTag);
    }

    // Step-16c v2: dynamic per-question router. When tagged, the case
    // ran through `classifyQuestion` + `routeQuestion` (canonical vs
    // v5 OM). Tag is `:v2` not `:v1` because v2 routing semantics
    // differ from the original spec (v1 routed only between OM
    // variants; v2 routes between canonical and OM). Only appended
    // when both OM and the router flag are on.
    if (config.omDynamicRouter) {
      const routerTag = 'step-16c-router:v2';
      runKeyParts.push(routerTag);
      resultKeyParts.push(routerTag);

      // Step-16c v2: classifier model. Tagged unless it is gpt-5-mini, the
      // model behind the untagged 16c buckets. Different classifier models
      // produce different routing decisions for the same question, so cache
      // independently.
      const classifierModel = config.omClassifierModel ?? DEFAULT_SMALL_MODEL;
      if (classifierModel !== UNTAGGED_CACHE_MODEL) {
        const classifierTag = `step-16c-classifier:${classifierModel}`;
        runKeyParts.push(classifierTag);
        resultKeyParts.push(classifierTag);
      }

      // Step-16c v10: few-shot classifier prompt variant. Only tagged
      // when on so existing 16c cache buckets stay untouched. Different
      // prompt produces different routing decisions for the same question.
      if (config.omClassifierFewshot) {
        const fewshotTag = 'step-16c-classifier-fewshot:v1';
        runKeyParts.push(fewshotTag);
        resultKeyParts.push(fewshotTag);
      }
    }

    // Step-17: OM-guided retrieval. Independent of Step 16c router.
    // When on, the OM observation log scopes HybridRetriever evidence
    // to candidate sessions identified by OM-vs-question relevance.
    if (config.omGuidedRetrieval) {
      // v1 was a broken implementation (parsed finalLog for "(session sX)"
      // markers that don't exist in the actual format — filter ran no-op).
      // v2 uses perSessionBatches directly via extractPerSessionBlocks.
      const guidedTag = 'step-17-om-guided:v2';
      runKeyParts.push(guidedTag);
      resultKeyParts.push(guidedTag);
      // Tag K when overridden from default 5. Different K values produce
      // different candidate-session sets, so cache independently.
      if (typeof config.omGuidedRetrievalK === 'number' && config.omGuidedRetrievalK !== 5) {
        const kTag = `step-17-om-guided-k:${config.omGuidedRetrievalK}`;
        runKeyParts.push(kTag);
        resultKeyParts.push(kTag);
      }
    }
  }

  // Step 18: token-retention instrumentation. One-time fingerprint
  // bump so all runs after this change write fresh case-run entries
  // with metadata.omFinalLog + metadata.expected + metadata.type
  // captured. Subsequent runs reuse the new case-run cache normally.
  // Bumped on BOTH runKey and resultKey so cached scored results are
  // also re-judged once.
  //
  // INTENTIONALLY UNCONDITIONAL — unlike the Step 19 fingerprints
  // below (which are gated on their respective config field being set),
  // this tag is appended on every run so the schema version of
  // `metadata.omFinalLog` / `metadata.expected` / `metadata.type` is
  // always part of the cache key. If you ever need to bump the
  // retention metadata schema (add a new captured field, change a
  // serialization), DO NOT convert this to a conditional gate — bump
  // the version suffix instead (`retention-instrumentation:v2`) so
  // every cached entry invalidates atomically across all runs.
  const retentionTag = 'retention-instrumentation:v1';
  runKeyParts.push(retentionTag);
  resultKeyParts.push(retentionTag);

  // Step 19A: K-override for MS-classified cases. Cache fingerprint
  // appended only when the override is set. Three Step 19 variants
  // (A/B/C) cache independently so they can fire at Tier A in parallel.
  if (typeof config.omRetrieverMsKOverride === 'number') {
    const tag = `step-19a-ms-k:${config.omRetrieverMsKOverride}`;
    runKeyParts.push(tag);
    resultKeyParts.push(tag);
  }
  // Step 19B: BM25-heavy RRF for MS-classified cases.
  if (typeof config.omRetrieverMsBm25Weight === 'number') {
    const tag = `step-19b-ms-bm25:${config.omRetrieverMsBm25Weight.toFixed(2)}`;
    runKeyParts.push(tag);
    resultKeyParts.push(tag);
  }
  // Step 19C: over-fetch multiplier for MS-classified cases.
  if (typeof config.omRetrieverMsOverFetchMultiplier === 'number') {
    const tag = `step-19c-ms-overfetch:${config.omRetrieverMsOverFetchMultiplier.toFixed(1)}`;
    runKeyParts.push(tag);
    resultKeyParts.push(tag);
  }
  if (config.allowOracleCategoryRouting === true) {
    const tag = 'oracle-category-routing:diagnostic';
    runKeyParts.push(tag);
    resultKeyParts.push(tag);
  }

  // Tier 3 policy router fingerprint. CONDITIONAL: only added when the
  // router is enabled, so non-router runs (including Phase B cached runs)
  // don't get invalidated. Hash is over preset name + serialized routing
  // table (so editing a routing table invalidates cache for that preset
  // only) + budget settings. Post-2026-04-24-v2: the serialized routing
  // table is now part of the hash (v1 hashed only preset name + budget,
  // which meant routing-table edits silently cache-hit the prior table's
  // results — discovered when the max-acc TR→Tier 1 v2 fix produced a
  // $0 "re-run" that returned v1 results).
  if (config.policyRouter) {
    const preset = config.policyRouterPreset ?? 'maximize-accuracy';
    const budget =
      config.policyRouterBudgetPerQuery === undefined
        ? 'null'
        : config.policyRouterBudgetPerQuery.toFixed(4);
    const mode = config.policyRouterBudgetMode ?? 'hard';
    const mapping = PRESET_TABLES[preset].defaultMapping;
    const sortedKeys = Object.keys(mapping).sort();
    const tableSerialization = sortedKeys
      .map((k) => `${k}:${mapping[k as keyof typeof mapping]}`)
      .join('|');
    const presetHash = createHash('sha256')
      .update(preset)
      .update(`:${tableSerialization}`)
      .update(`:${budget}`)
      .update(`:${mode}`)
      .digest('hex')
      .slice(0, 8);
    const tag = `policy-router:v1:${presetHash}`;
    runKeyParts.push(tag);
    resultKeyParts.push(tag);

    // Classifier-model fingerprint (2026-04-28 fix). The policy router
    // dispatches per-question backend selection from the few-shot
    // classifier's predicted category. Different classifier models produce
    // different per-case dispatch decisions and therefore different cached
    // actualOutputs. Omitted only for gpt-5-mini, the model behind the
    // untagged policy-router buckets.
    const classifierModel = config.omClassifierModel ?? DEFAULT_SMALL_MODEL;
    if (classifierModel !== UNTAGGED_CACHE_MODEL) {
      const classifierTag = `om-classifier:${classifierModel}`;
      runKeyParts.push(classifierTag);
      resultKeyParts.push(classifierTag);
    }

    // The router can dispatch a case to the observational-memory backend
    // without --observational-memory, and that backend runs the observer
    // model. The step-15 block tags it only when the flag is on, so tag it
    // here otherwise; gpt-5-mini stays untagged like the step-15 buckets.
    const routedObserverModel = config.omObserverModel ?? DEFAULT_SMALL_MODEL;
    if (!config.observationalMemory && routedObserverModel !== UNTAGGED_CACHE_MODEL) {
      const observerTag = `policy-router-om-observer:${routedObserverModel}`;
      runKeyParts.push(observerTag);
      resultKeyParts.push(observerTag);
    }
  }

  // RetrievalConfigRouter (2026-04-26 v2) fingerprint. Conditional so
  // runs without the flag keep existing cache hashes intact. The preset
  // name uniquely identifies the calibrated mapping; bump `:v1` if the
  // MINIMIZE_COST_AUGMENTED_TABLE calibration in agentos core changes
  // (e.g. after a Phase B re-derivation tightens the per-category picks).
  // Includes the classifier prompt variant + classifier model id because
  // the augmented router's dispatch quality is bounded by classifier
  // accuracy — a fewshot vs base classifier produces materially
  // different per-case dispatch decisions and must cache independently.
  if (config.retrievalConfigRouter) {
    const fewshot = config.omClassifierFewshot ? 'fs' : 'base';
    const classifierModel = config.omClassifierModel ?? DEFAULT_SMALL_MODEL;
    const tag = `stage-rcr:${config.retrievalConfigRouter}:${classifierModel}:${fewshot}:v1`;
    runKeyParts.push(tag);
    resultKeyParts.push(tag);
  }

  // Stage C / Tier 4a: session-level NDCG post-process fingerprint.
  // Conditional: appended only when flag is set, so other cached runs
  // remain valid.
  if (config.sessionLevelNdcg) {
    const topK = config.sessionLevelNdcgTopK ?? 3;
    const tag = `stage-c-session-ndcg:v1:top${topK}`;
    runKeyParts.push(tag);
    resultKeyParts.push(tag);
  }

  // Stage F-2: no-abstention prompt variant fingerprint. Conditional so
  // runs without the flag hit existing cached case-results cleanly.
  // Bump the `:v1` suffix if the no-abstention prompt text changes.
  if (config.noAbstention) {
    const tag = 'stage-f2-no-abstention:v1';
    runKeyParts.push(tag);
    resultKeyParts.push(tag);
  }

  // Stage I: entity-linking re-rank weight fingerprint. Conditional so
  // runs without the flag hit existing cached case-results cleanly.
  // Bump the `:v1` suffix if the EntityRetrievalRanker scoring changes.
  if (typeof config.entityLinking === 'number' && config.entityLinking > 0) {
    const tag = `stage-i-entity-linking:w${config.entityLinking}:v1`;
    runKeyParts.push(tag);
    resultKeyParts.push(tag);
  }

  // Stage E: typed-network variant fingerprint. Conditional so runs
  // without the flag hit existing cached case-results cleanly. Bump
  // the `:v1` suffix when the typed-network module's extraction
  // prompt or fusion math changes (versioning the architecture, not
  // the LLM model — observer-model bumps are separate).
  if (config.typedNetwork) {
    const tag = `stage-e-typed-network:${config.typedNetwork}:v1`;
    runKeyParts.push(tag);
    resultKeyParts.push(tag);
    const observerModelTag = `stage-e-typed-network-observer:${DEFAULT_SMALL_MODEL}`;
    runKeyParts.push(observerModelTag);
    resultKeyParts.push(observerModelTag);
  }
  if (config.neighborWindow !== undefined) {
    const nwTag = `neighbor-window:${config.neighborWindow}`;
    runKeyParts.push(nwTag);
    resultKeyParts.push(nwTag);
  }
  if (config.temporalHeaders !== undefined) {
    const thTag = `temporal-headers:${config.temporalHeaders ? 'on' : 'off'}`;
    runKeyParts.push(thTag);
    resultKeyParts.push(thTag);
  }

  // A LongMemEval case whose id ends in `_abs` is graded with the abstention
  // rubric; it was graded with its type's rubric before the loader read the
  // id. Its result key alone changes, so that grading is not reused; the
  // answer (run key) and every other case's keys stay as they were.
  if (takesAbsIdCacheTag(keyCtx.benchmarkId, keyCtx.caseId)) {
    resultKeyParts.push(LONGMEMEVAL_ABS_ID_CACHE_TAG);
  }

  return { runKeyParts, resultKeyParts };
}

// ---------------------------------------------------------------------------
// Post-aggregate enrichment: bootstrap CIs + judge-adversarial probe
// ---------------------------------------------------------------------------

/**
 * Options for {@link attachBootstrapCIs}.
 */
export interface AttachBootstrapCIsOptions {
  /** Bootstrap resamples. Default 10,000. */
  resamples?: number;
  /** Seed for deterministic CIs. When omitted, uses Math.random. */
  seed?: number;
}

/**
 * Layer bootstrap 95 percent CIs onto a {@link BenchResult}. Returns a
 * new result with `accuracyCI`, `weightedAccuracyCI` (when
 * `stratifiedAccuracy` is present), and `byTypeCI` populated.
 *
 * Pure CPU — no API calls. Safe to run inside
 * {@link BenchmarkRunner.run} after `benchmark.aggregate()`.
 *
 * @example
 * ```ts
 * const withCIs = attachBootstrapCIs(aggregate, { seed: 7 });
 * console.log(withCIs.accuracyCI); // { value: 0.85, ciLo: 0.77, ciHi: 0.92, ... }
 * ```
 */
export function attachBootstrapCIs(
  result: BenchResult,
  options: AttachBootstrapCIsOptions = {},
): BenchResult {
  const resamples = options.resamples ?? 10_000;
  const seed = options.seed;

  // Indicator vector: 1 for passed, 0 for failed. Bootstrap over this
  // matches the "sample with replacement from the cases" semantics.
  const indicators = result.cases.map((c) => (c.passed ? 1 : 0));
  if (indicators.length === 0) return result;

  const mean = (s: number[]): number =>
    s.reduce((a, b) => a + b, 0) / s.length;

  const accuracyCI = computeBootstrapCI(indicators, mean, { resamples, seed });

  // Per-type CI: partition indicator by caseType metadata.
  const byTypeIndicators = new Map<string, number[]>();
  for (const c of result.cases) {
    const type =
      ((c.metadata as Record<string, unknown> | undefined)?.caseType as
        | string
        | undefined) ?? 'unknown';
    const arr = byTypeIndicators.get(type) ?? [];
    arr.push(c.passed ? 1 : 0);
    byTypeIndicators.set(type, arr);
  }
  const byTypeCI: Record<string, BootstrapResult> = {};
  for (const [type, arr] of byTypeIndicators) {
    if (arr.length > 0) {
      byTypeCI[type] = computeBootstrapCI(arr, mean, { resamples, seed });
    }
  }

  // Weighted-accuracy CI: resample cases, recompute weighted accuracy
  // each resample using the SAME priors as the original stratified
  // aggregate. Only when stratifiedAccuracy was computed.
  let weightedAccuracyCI: BootstrapResult | undefined;
  if (result.stratifiedAccuracy) {
    const priors = result.stratifiedAccuracy.byType;
    // Build index of case -> type so resamples can reconstruct per-type
    // passed/n counts quickly.
    const typedCases: Array<{ passed: number; type: string }> = result.cases.map(
      (c) => ({
        passed: c.passed ? 1 : 0,
        type:
          ((c.metadata as Record<string, unknown> | undefined)?.caseType as
            | string
            | undefined) ?? 'unknown',
      }),
    );
    const weightedStatistic = (
      sample: Array<{ passed: number; type: string }>,
    ): number => {
      const counts = new Map<string, { n: number; passed: number }>();
      for (const s of sample) {
        const g = counts.get(s.type) ?? { n: 0, passed: 0 };
        g.n += 1;
        g.passed += s.passed;
        counts.set(s.type, g);
      }
      let weighted = 0;
      for (const [type, g] of counts) {
        if (g.n === 0) continue;
        const prior = priors[type]?.prior ?? 0;
        weighted += prior * (g.passed / g.n);
      }
      return weighted;
    };
    weightedAccuracyCI = computeBootstrapCI(typedCases, weightedStatistic, {
      resamples,
      seed,
    });
  }

  return {
    ...result,
    accuracyCI,
    byTypeCI,
    weightedAccuracyCI,
  };
}

/**
 * Parameters for {@link runAdversarialProbeIfEnabled}.
 */
export interface RunAdversarialProbeParams {
  /** The BenchResult produced by the runner so far. */
  result: BenchResult;
  /** The full case list (question, expected, type) — reader outputs unused here. */
  cases: BenchCase[];
  /** Benchmark id (for rubric selection by the judge). */
  benchmarkId: string;
  /**
   * The benchmark that scored the real answers. Its
   * {@link IBenchmark.judgeInputFor} gives each distractor the rubric
   * type and hints its real answer was judged with.
   */
  benchmark?: Pick<IBenchmark, 'judgeInputFor'>;
  /** Same judge instance the runner used on real answers. */
  judge: IJudge;
  /** Synthesizer invoker (cheap LLM producing distractors). */
  synthesizer: IReader;
  /** Disk cache dir for synthesized distractors. */
  cacheDir: string;
  /** Run the probe; when false, returns `result` unchanged. */
  enabled: boolean;
  /** Probe count cap. Default 50. */
  maxProbes?: number;
  /** Bootstrap resamples for the FPR CI. Default 10,000. */
  resamples?: number;
  /** Seed for deterministic bootstrap. */
  seed?: number;
}

/**
 * Conditionally run the judge-adversarial probe and merge its result
 * into the supplied {@link BenchResult}. When `params.enabled` is
 * false, returns the input unchanged (no synth, no judge, zero cost).
 *
 * The synthesizer is typically constructed via `createReader` with
 * `RunConfig.judgeAdversarialSynthModel`. Each distractor is
 * cached under `cacheDir` so re-runs with warm cache pay only the
 * judge calls.
 */
export async function runAdversarialProbeIfEnabled(
  params: RunAdversarialProbeParams,
): Promise<BenchResult> {
  if (!params.enabled) return params.result;
  const probe = await computeJudgeAdversarialRate({
    cases: params.cases.map((c): AdversarialProbeCase => {
      const rubric = params.benchmark?.judgeInputFor?.(c);
      const advSeed =
        typeof c.metadata?.adversarialAnswer === 'string' &&
        c.metadata.adversarialAnswer.trim().length > 0
          ? c.metadata.adversarialAnswer.trim()
          : undefined;
      return {
        id: c.id,
        type: c.type,
        question: c.question,
        expected: c.expected,
        ...(advSeed !== undefined ? { synthGoldAnswer: advSeed } : {}),
        ...(rubric
          ? {
              judgeCaseType: rubric.caseType,
              ...(rubric.acceptableAnswers !== undefined ? { acceptableAnswers: rubric.acceptableAnswers } : {}),
              ...(rubric.hints !== undefined ? { hints: rubric.hints } : {}),
            }
          : {}),
      };
    }),
    benchmarkId: params.benchmarkId,
    judge: params.judge,
    synthesizer: params.synthesizer,
    cacheDir: params.cacheDir,
    maxProbes: params.maxProbes ?? 50,
    resamples: params.resamples ?? 10_000,
    seed: params.seed,
  });
  return { ...params.result, judgeAdversarialFPR: probe };
}

/**
 * Drives one benchmark run end-to-end.
 *
 * @example
 * const runner = new BenchmarkRunner({
 *   dataDir: '/path/to/data',
 *   resultsDir: '/path/to/results',
 *   judge: new LongMemEvalJudge({ model: 'gpt-4o' }),
 * });
 * const result = await runner.run(new LongMemEvalS(), {
 *   reader: 'claude-sonnet-5-5',
 *   memoryMode: 'full-cognitive',
 *   replayMode: 'observe',
 *   sampleN: 20,
 * });
 */
/** The reserve a case in flight holds under --spend-stop before any case of the run has booked a cost. */
export const SPEND_STOP_FIRST_RESERVE_USD = 0.02;

/** USD a case booked in this run: every cost event tagged with its id, or `<id>:<part>`. */
function caseUsd(ctx: BenchContext, caseId: string): number {
  let usd = 0;
  for (const e of ctx.costTracker.events) {
    if (e.tag === caseId || e.tag?.startsWith(`${caseId}:`)) usd += e.usd;
  }
  return usd;
}

/** A case --spend-stop left unstarted: listed, scored nothing, never cached. */
function notRunForSpend(c: BenchCase, limit: number): CaseResult {
  return {
    caseId: c.id,
    actualOutput: '',
    latencyMs: 0,
    tokensIn: 0,
    tokensOut: 0,
    usd: 0,
    error: `not run (spend stop at ${limit.toFixed(4)} USD)`,
    score: 0,
    passed: false,
    answerFrom: 'fresh',
    gradeFrom: 'fresh',
    metadata: { caseType: c.type, type: c.type, errored: true, notRun: 'spend stop' },
  };
}

/** The recall settings a souled row's cognitive memory takes (`--souled-mode gmi-memory`). */
const SOULED_RECALL_KEYS: ReadonlySet<string> = new Set([
  'budgetTokens',
  'layout',
  'retrieval',
  'rerank',
  'graphActivation',
  'graphRag',
]);

/** Known `GmiRecallConfig` keys checked directly so inherited/non-enumerable getters cannot slip past validation. */
const KNOWN_GMI_RECALL_KEYS = ['budgetTokens', 'layout', 'retrieval', 'store', 'rerank', 'graphActivation', 'graphRag'] as const;

/** Safe diagnostic representation for rejected values (`bigint`, `symbol`, `null`, arrays, etc.). */
function formatRejectedValue(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'bigint') return `${value.toString()}n`;
  if (typeof value === 'symbol') return value.toString();
  if (typeof value === 'number') return String(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * Returns a view of `config` that overrides `gmiRecall` with its already-snapshotted value without ever re-invoking a
 * `gmiRecall` getter on `config`. Binding non-`gmiRecall` reads to `target` preserves prototype getters and class
 * `#private` fields, while `ownKeys` / `getOwnPropertyDescriptor` expose `gmiRecall` only when defined.
 */
function withMaterializedGmiRecall(config: RunConfig, recall: RunConfig['gmiRecall'] | undefined): RunConfig {
  const recallDescriptor: PropertyDescriptor | undefined =
    recall !== undefined ? { value: recall, enumerable: true, configurable: true, writable: true } : undefined;
  return new Proxy(config, {
    get(target, prop) {
      if (prop === 'gmiRecall') return recall;
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
    has(target, prop) {
      if (prop === 'gmiRecall') return recall !== undefined;
      return Reflect.has(target, prop);
    },
    ownKeys(target) {
      const keys = Reflect.ownKeys(target).filter((k) => k !== 'gmiRecall');
      if (recall !== undefined) keys.push('gmiRecall');
      return keys;
    },
    getOwnPropertyDescriptor(target, prop) {
      if (prop === 'gmiRecall') return recallDescriptor;
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
}

/**
 * Copies a nested `rerank` object once into a plain fixed-order object (`kind`, `model`, `revision`, and optional
 * `maxCandidates`/`timeoutMs` omitted when `undefined`) so getter-backed instances or differently ordered plain
 * objects never diverge between validation, cache keys, execution, and persistence.
 */
function snapshotRerankValue(rawRerank: unknown): unknown {
  if (typeof rawRerank !== 'object' || rawRerank === null || Array.isArray(rawRerank)) {
    return rawRerank;
  }
  const r = rawRerank as {
    kind?: unknown;
    model?: unknown;
    revision?: unknown;
    maxCandidates?: unknown;
    timeoutMs?: unknown;
  };
  const maxCandidates = r.maxCandidates;
  const timeoutMs = r.timeoutMs;
  return {
    kind: r.kind,
    model: r.model,
    revision: r.revision,
    ...(maxCandidates !== undefined ? { maxCandidates } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

/** Validates a snapshotted `gmiRecall.rerank` value (shared by `--driver gmi` and `--driver souled`). */
function gmiRerankValueProblem(rerank: unknown): string | null {
  if (rerank === undefined || rerank === 'none') return null;
  if (typeof rerank !== 'object' || rerank === null || Array.isArray(rerank)) {
    return `gmiRecall.rerank must be 'none' or { kind: 'local', model, revision, maxCandidates?, timeoutMs? }, as --rerank takes it, got ${formatRejectedValue(rerank)}`;
  }
  const r = rerank as {
    kind?: unknown;
    model?: unknown;
    revision?: unknown;
    maxCandidates?: unknown;
    timeoutMs?: unknown;
  };
  const validBase =
    r.kind === 'local' &&
    typeof r.model === 'string' &&
    typeof r.revision === 'string' &&
    /^(?:[A-Za-z0-9][\w.-]*\/)?[A-Za-z0-9][\w.-]*$/.test(r.model) &&
    !r.model.includes('..') &&
    /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(r.revision);
  if (!validBase) {
    return `gmiRecall.rerank must be 'none' or { kind: 'local', model, revision, maxCandidates?, timeoutMs? }, as --rerank takes it, got ${formatRejectedValue(rerank)}`;
  }
  if (r.maxCandidates !== undefined && !isValidPositiveInt32(r.maxCandidates)) {
    return `gmiRecall.rerank.maxCandidates must be a positive integer (1..${MAX_RERANK_INT32}), got ${formatRejectedValue(r.maxCandidates)}`;
  }
  if (r.timeoutMs !== undefined && !isValidPositiveInt32(r.timeoutMs)) {
    return `gmiRecall.rerank.timeoutMs must be a positive integer (1..${MAX_RERANK_INT32}), got ${formatRejectedValue(r.timeoutMs)}`;
  }
  return null;
}

/**
 * Reads a souled run's `gmiRecall` once into a null-prototype plain record, refusing non-object values (`null`,
 * primitives, arrays) and preserving own `__proto__` / enumerable symbol keys so allowlist validation rejects them.
 * Each own enumerable key and each known recall key is read at most once so a stateful getter cannot diverge between
 * validation, execution and persistence.
 */
function readSouledRecallSnapshot(raw: unknown): {
  record: Record<string, unknown> | undefined;
  error: string | null;
} {
  if (raw === undefined) return { record: undefined, error: null };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { record: undefined, error: `gmiRecall must be an object, got ${formatRejectedValue(raw)}` };
  }
  const source = raw as Record<PropertyKey, unknown>;
  const record: Record<string, unknown> = Object.create(null);
  const seen = new Set<string>();
  for (const key of Object.keys(source)) {
    seen.add(key);
    const value = source[key];
    if (value !== undefined) record[key] = value;
  }
  for (const sym of Object.getOwnPropertySymbols(source)) {
    if (!Object.prototype.propertyIsEnumerable.call(source, sym)) continue;
    const value = source[sym];
    if (value !== undefined) record[sym.toString()] = value;
  }
  for (const key of KNOWN_GMI_RECALL_KEYS) {
    if (seen.has(key)) continue;
    const value = source[key];
    if (value !== undefined) record[key] = value;
  }
  // Canonicalize nested `rerank` object once in fixed field order so getter-backed instances
  // or differently ordered plain objects never diverge between validation, cache keys, and execution.
  if (record.rerank !== undefined) {
    record.rerank = snapshotRerankValue(record.rerank);
  }
  return { record: Object.keys(record).length > 0 ? record : undefined, error: null };
}

/**
 * Why a souled run's `gmiRecall` cannot run, or null. Under `--souled-mode gmi-memory` it may hold `budgetTokens`
 * (`--budget`), `layout` (`--gmi-memory-layout`), `retrieval` (`--recall`), and `rerank` (`--rerank`), which the driver
 * hands the soul's cognitive memory; any other key (`store`) is refused by name, since the soul keeps its own store.
 * Under `legacy` and `gmi`, whose recall is the soul store's keyword recall, it must hold nothing.
 */
export function souledRecallProblem(config: Pick<RunConfig, 'gmiRecall' | 'souledMode'>): string | null {
  const { record, error } = readSouledRecallSnapshot(config.gmiRecall);
  if (error) return error;
  if (!record) return null;
  const set = Object.keys(record);
  const other = set.filter((key) => !SOULED_RECALL_KEYS.has(key));
  if (other.length > 0) {
    return `gmiRecall.${other.join(', gmiRecall.')}: the soul keeps its own store, so only the budget (--budget), the layout (--gmi-memory-layout), the retrieval mode (--recall), the reranker (--rerank, --rerank-max-candidates, --rerank-timeout-ms), --graph-activation and --graphrag set a souled agent's recall`;
  }
  // The CLI takes a budget of 1 or more written in digits; a direct caller's 0, fraction, NaN or text is refused alike,
  // before the library is handed a budget the run would be labelled and keyed by.
  const budget: unknown = record.budgetTokens;
  if (budget !== undefined && !(typeof budget === 'number' && Number.isSafeInteger(budget) && budget >= 1)) {
    return `gmiRecall.budgetTokens must be a positive integer (>= 1), as --budget takes it, got ${formatRejectedValue(budget)}`;
  }
  const layout: unknown = record.layout;
  if (layout !== undefined && !(typeof layout === 'string' && (GMI_MEMORY_LAYOUTS as readonly string[]).includes(layout))) {
    return `gmiRecall.layout must be ${GMI_MEMORY_LAYOUTS.map((l) => `'${l}'`).join(' | ')}, as --gmi-memory-layout takes it, got ${formatRejectedValue(layout)}`;
  }
  const retrieval: unknown = record.retrieval;
  if (retrieval !== undefined && retrieval !== 'dense' && retrieval !== 'hybrid') {
    return `gmiRecall.retrieval must be 'dense' | 'hybrid', as --recall takes it, got ${formatRejectedValue(retrieval)}`;
  }
  const rerankProblem = gmiRerankValueProblem(record.rerank);
  if (rerankProblem) return rerankProblem;
  const graphActivation: unknown = record.graphActivation;
  if (graphActivation !== undefined && typeof graphActivation !== 'boolean') {
    return `gmiRecall.graphActivation must be a boolean, got ${formatRejectedValue(graphActivation)}`;
  }
  const graphRag: unknown = record.graphRag;
  if (graphRag !== undefined && typeof graphRag !== 'boolean') {
    return `gmiRecall.graphRag must be a boolean, got ${formatRejectedValue(graphRag)}`;
  }
  if (souledModeOf(config) !== 'gmi-memory') {
    return `--budget, --gmi-memory-layout, --recall, --rerank, --rerank-max-candidates, --rerank-timeout-ms, --graph-activation and --graphrag set cognitive memory's recall over the soul's store, which only --souled-mode gmi-memory runs`;
  }
  return null;
}

export class BenchmarkRunner {
  /** Each run's `frozenFrom` digest, for its case keys. */
  private readonly frozenFromSha256 = new WeakMap<BenchContext, string>();

  constructor(private readonly opts: BenchmarkRunnerOptions) {}

  /** Run the benchmark end-to-end and persist the result. */
  async run(benchmark: IBenchmark, config: RunConfig): Promise<BenchResult> {
    // Snapshot a souled run's `gmiRecall` once before any guard reads it so outer or nested getters cannot diverge
    // between validation, execution and persistence, non-object values are refused cleanly, and non-enumerable/inherited
    // fields on `config` remain intact for all guards.
    let workingConfig = config;
    if (config.driver === 'souled') {
      const rawRecall = config.gmiRecall;
      const snapshot = readSouledRecallSnapshot(rawRecall);
      if (snapshot.error) throw new Error(`--driver souled: ${snapshot.error}`);
      workingConfig = withMaterializedGmiRecall(
        config,
        snapshot.record !== undefined ? (snapshot.record as RunConfig['gmiRecall']) : undefined,
      );
    } else if (config.driver === 'gmi') {
      const rawRecall = config.gmiRecall;
      if (rawRecall !== undefined) {
        if (rawRecall === null || typeof rawRecall !== 'object' || Array.isArray(rawRecall)) {
          throw new Error(`--driver gmi: gmiRecall must be an object, got ${formatRejectedValue(rawRecall)}`);
        }
        const source = rawRecall as Record<string, unknown>;
        const snapped: Record<string, unknown> = {};
        let hasRerank = false;
        for (const key of Object.keys(source)) {
          const val = source[key];
          if (key === 'rerank') {
            hasRerank = true;
            if (val !== undefined) snapped.rerank = snapshotRerankValue(val);
          } else if (val !== undefined) {
            snapped[key] = val;
          }
        }
        if (!hasRerank) {
          const inheritedRerank = source.rerank;
          if (inheritedRerank !== undefined) snapped.rerank = snapshotRerankValue(inheritedRerank);
        }
        workingConfig = withMaterializedGmiRecall(config, snapped as RunConfig['gmiRecall']);
      }
    }
    // A named endpoint with credentials, a query or a fragment is refused
    // before anything is created: the run would record and key it in a form
    // that drops them.
    const namedProblem = gmiNamedUpstreamProblem(workingConfig.gmiUpstream);
    if (namedProblem) throw new Error(`--driver gmi: ${namedProblem}`);
    if (workingConfig.driver === 'souled') {
      if (workingConfig.souledMode !== undefined && !SOULED_MODES.includes(workingConfig.souledMode)) {
        throw new Error(`--souled-mode must be 'legacy' | 'gmi' | 'gmi-memory', got '${String(workingConfig.souledMode)}'`);
      }
      const problem = souledRecallProblem(workingConfig);
      if (problem) throw new Error(`--driver souled: ${problem}`);
    } else if (workingConfig.driver === 'gmi' && workingConfig.gmiRecall?.rerank !== undefined) {
      const rerankProblem = gmiRerankValueProblem(workingConfig.gmiRecall.rerank);
      if (rerankProblem) throw new Error(`--driver gmi: ${rerankProblem}`);
    }
    // Verify the installed @framers/agentos recognizes and honors maxCandidates/timeoutMs before starting cases.
    if (
      (workingConfig.driver === 'gmi' && agentMemoryOf(workingConfig) === 'on') ||
      (workingConfig.driver === 'souled' && souledModeOf(workingConfig) === 'gmi-memory')
    ) {
      const activeRerank = workingConfig.gmiRecall?.rerank;
      if (
        activeRerank !== undefined &&
        activeRerank !== 'none' &&
        (activeRerank.maxCandidates !== undefined || activeRerank.timeoutMs !== undefined)
      ) {
        const rerankOptionsProblem = await gmiRerankOptionsProblem(undefined, {
          maxCandidates: activeRerank.maxCandidates !== undefined,
          timeoutMs: activeRerank.timeoutMs !== undefined,
        });
        if (rerankOptionsProblem) throw new Error(`--driver ${workingConfig.driver}: ${rerankOptionsProblem}`);
      }
    }
    // A layout places cognitive memory's block, which only --driver gmi with memory on sends: anywhere else it would
    // name and key a row it changed nothing in. A layout the installed release does not take would be dropped without
    // a word, every row the library's default under another name: asked of the library before anything is created.
    // A souled agent's cognitive memory (--souled-mode gmi-memory) sends a block too, and takes the same option.
    if (workingConfig.gmiRecall?.layout !== undefined) {
      const souledMemory = workingConfig.driver === 'souled' && souledModeOf(workingConfig) === 'gmi-memory';
      if (!souledMemory && (workingConfig.driver !== 'gmi' || agentMemoryOf(workingConfig) !== 'on')) {
        throw new Error(
          `--gmi-memory-layout places cognitive memory's block, which only --driver gmi with memory on and --driver souled --souled-mode gmi-memory have`,
        );
      }
      if (!(GMI_MEMORY_LAYOUTS as readonly unknown[]).includes(workingConfig.gmiRecall.layout)) {
        throw new Error(
          `--gmi-memory-layout must be ${GMI_MEMORY_LAYOUTS.map((layout) => `'${layout}'`).join(' | ')}, got ${formatRejectedValue(workingConfig.gmiRecall.layout)}`,
        );
      }
      const layoutProblem = await gmiMemoryLayoutProblem(undefined, { layout: workingConfig.gmiRecall?.layout });
      if (layoutProblem) throw new Error(`--driver ${workingConfig.driver}: ${layoutProblem}`);
    }
    if (workingConfig.gmiRecall?.graphActivation === true || workingConfig.gmiRecall?.graphRag === true) {
      const souledMemory = workingConfig.driver === 'souled' && souledModeOf(workingConfig) === 'gmi-memory';
      const gmiMemory = workingConfig.driver === 'gmi' && agentMemoryOf(workingConfig) === 'on';
      if (!souledMemory && !gmiMemory) {
        throw new Error(
          '--graph-activation and --graphrag require cognitive memory (--driver gmi with memory on, or --driver souled --souled-mode gmi-memory)',
        );
      }
    }
    // A souled row named for another driver, or for none, would be a row that changed nothing.
    if (workingConfig.gmiResendMemory && (workingConfig.driver !== 'souled' || workingConfig.souledMode !== 'gmi-memory')) {
      throw new Error('--gmi-resend-memory requires --driver souled --souled-mode gmi-memory');
    }
    if (workingConfig.premiseGuardrail && (workingConfig.driver !== 'souled' || workingConfig.souledMode !== 'gmi-memory')) {
      throw new Error('--premise-guardrail requires --driver souled --souled-mode gmi-memory');
    }
    if (workingConfig.souledMode !== undefined && workingConfig.driver !== 'souled') {
      throw new Error(`--souled-mode picks a souled agent's row: it takes effect only with --driver souled`);
    }
    // A memory mode the driver has no use for would run as another mode under this one's label and keys.
    if (workingConfig.driver) {
      const mode = agentMemoryOf(workingConfig);
      if (!AGENT_MEMORY_MODES[workingConfig.driver].includes(mode)) {
        throw new Error(`--agent-memory '${mode}' is not a mode of --driver ${workingConfig.driver} (${AGENT_MEMORY_MODES[workingConfig.driver].join(' | ')})`);
      }
      if ((mode === 'frozen') !== (workingConfig.frozenFrom !== undefined)) {
        throw new Error('--agent-memory frozen and --frozen-from <a --driver gmi run file> go together');
      }
      if (workingConfig.souledMode !== undefined && !SOULED_MODES.includes(workingConfig.souledMode)) {
        throw new Error(`--souled-mode must be 'legacy' | 'gmi' | 'gmi-memory', got '${String(workingConfig.souledMode)}'`);
      }
      // A release older than the souledAgent() the driver was written against builds another agent under the label.
      if (workingConfig.driver === 'souled') {
        const releaseProblem = souledAgentosProblem();
        if (releaseProblem) throw new Error(`--driver souled: ${releaseProblem}`);
      }
      // A souled row's recall settings: a gmi-memory row takes a budget, a layout and a retrieval mode for the soul's
      // cognitive memory, and nothing else (the soul keeps its own store); a keyword row takes none.
      if (workingConfig.driver === 'souled') {
        const problem = souledRecallProblem(workingConfig);
        if (problem) throw new Error(`--driver souled: ${problem}`);
      }
      if (workingConfig.turnDates !== undefined && !TURN_DATES_MODES.includes(workingConfig.turnDates)) {
        throw new Error(`--turn-dates must be 'all' | 'filed' | 'off', got '${String(workingConfig.turnDates)}'`);
      }
      // An installed release that would drop each turn's time is refused before anything is created.
      const datesProblem = turnDatesAgentosProblem(turnDatesOf(workingConfig));
      if (datesProblem) throw new Error(`--driver ${workingConfig.driver}: ${datesProblem}`);
    }
    // The agent driver's memory controls act only where the run has what they control; elsewhere a row would be
    // labelled and keyed by a control that changed nothing.
    const controlProblem = agentMemoryControlProblem(workingConfig);
    if (controlProblem) throw new Error(controlProblem);
    // Checked once, before anything is created: a run whose blocks come from another kind replays nothing a table
    // can use. The digest is the one the case keys name; the driver replays blocks only from bytes with it.
    let frozenDigest: string | undefined;
    if (workingConfig.frozenFrom) {
      const bytes = await fs.readFile(workingConfig.frozenFrom);
      const named = (JSON.parse(bytes.toString('utf8')) as { config?: { driver?: string; agentMemory?: string } }).config;
      if (named?.driver !== 'gmi' || (named.agentMemory !== undefined && named.agentMemory !== 'on')) {
        throw new Error(`--frozen-from must be a --driver gmi run with memory on, got driver '${named?.driver}'`);
      }
      frozenDigest = createHash('sha256').update(bytes).digest('hex');
    }

    const startedAt = new Date().toISOString();

    const scratchDir = await this.makeScratchDir(benchmark.id);
    const cache = new Cache(path.join(this.opts.dataDir, 'cache'));
    const costTracker = new CostTracker();

    const materializedConfig =
      workingConfig.driver === 'souled'
        ? withMaterializedGmiRecall(
            workingConfig,
            workingConfig.gmiRecall !== undefined ? souledRecallOf(workingConfig) : undefined,
          )
        : workingConfig;

    const ctx: BenchContext = {
      config: resolveRunConfig(materializedConfig),
      judge: this.opts.judge,
      cache,
      costTracker,
      dataDir: this.opts.dataDir,
      scratchDir,
    };
    if (frozenDigest !== undefined) {
      this.frozenFromSha256.set(ctx, frozenDigest);
      ctx.frozenFromSha256 = frozenDigest;
    }

    try {
      await benchmark.setup(ctx);

      const allCases = await benchmark.loadTestCases(ctx);
      const cases = selectConfiguredCases(allCases, ctx.config);

      await this.refuseGmiRun(benchmark, cases, ctx);
      const all = await this.runCases(benchmark, cases, ctx);
      // A case --spend-stop left unstarted is listed apart: it is neither a case of the run nor a miss in its
      // statistics, and a run it cut short holds fewer cases, so it never replaces a fuller summary row.
      const results = all.filter((r) => (r.metadata as { notRun?: unknown } | undefined)?.notRun === undefined);
      const notRunCaseIds = all.filter((r) => !results.includes(r)).map((r) => r.caseId);

      const aggregate = benchmark.aggregate(results, ctx);
      // Overwrite runner-owned fields with authoritative values so
      // aggregation implementations can't silently drift.
      const finalResult: BenchResult = {
        ...aggregate,
        benchmarkId: benchmark.id,
        benchmarkVersion: benchmark.version,
        // A driver run records its endpoint as the cache keyed it, in the form the CLI writes: the one it
        // names, or else the one OPENAI_BASE_URL gave when it started. Preserve driver-defining fields even if supplied
        // via prototype getters so the persisted config and summary label always match what executed.
        config: redactSecretsFromConfig(
          ctx.config.driver
            ? {
                ...materializedConfig,
                ...(materializedConfig.gmiResendMemory ? { gmiResendMemory: true } : {}),
                ...(materializedConfig.premiseGuardrail ? { premiseGuardrail: true } : {}),
                ...(materializedConfig.souledMode !== undefined ? { souledMode: materializedConfig.souledMode } : {}),
                gmiUpstream: ctx.config.gmiUpstream,
              }
            : materializedConfig,
        ),
        startedAt,
        completedAt: new Date().toISOString(),
        totalCases: results.length,
        cases: results,
        ...(notRunCaseIds.length > 0 ? { notRunCaseIds } : {}),
        totalUsd: costTracker.totals.totalUsd,
        totalReaderTokens:
          costTracker.byCategory.reader.totalTokensIn + costTracker.byCategory.reader.totalTokensOut,
        costPerCorrect:
          aggregate.passedCases > 0
            ? costTracker.totals.totalUsd / aggregate.passedCases
            : Number.POSITIVE_INFINITY,
      };

      // Answer-overlap origin: bucket per-case answerOverlap.sourceType
      // across cases that ran the pass. `undefined` on a case means the pass
      // did not run (legacy or non-participating benchmark); `null` means
      // the pass ran but no retrieved trace matched. Attach only when at
      // least one case participated so legacy runs stay clean.
      let answerOverlapSamples = 0;
      const answerOverlapOrigin: Record<string, number> = {};
      for (const c of results) {
        if (c.answerOverlap === undefined) continue;
        answerOverlapSamples++;
        const key = c.answerOverlap?.sourceType ?? 'none';
        answerOverlapOrigin[key] = (answerOverlapOrigin[key] ?? 0) + 1;
      }
      if (answerOverlapSamples > 0) {
        finalResult.answerOverlapOrigin = answerOverlapOrigin;
      }

      // Delivered evidence: the cases' records (metadata.evidenceDelivery)
      // summed per run and per question type, abstention questions apart.
      // Absent when no case carries a record.
      const evidenceDelivery = summariseEvidenceDelivery(results);
      if (evidenceDelivery) finalResult.evidenceDelivery = evidenceDelivery;

      // Layer bootstrap CIs over per-case results (pure CPU, no API
      // calls). Seed flows from RunConfig for reproducibility; undefined
      // seed falls back to Math.random.
      const withCIs = attachBootstrapCIs(finalResult, {
        resamples: ctx.config.bootstrapResamples ?? 10_000,
        seed: ctx.config.seed,
      });

      // Optionally run the judge-adversarial probe. Opt-in because it
      // adds one cheap synth call + one judge call per probed case.
      // Synthesizer constructed only when flag is set so runs that
      // don't need the probe do not require OPENAI_API_KEY for a
      // non-GPT reader.
      const synthModel =
        ctx.config.judgeAdversarialSynthModel ?? DEFAULT_SMALL_MODEL;
      const synthesizer = ctx.config.judgeAdversarial
        ? createReader(synthModel as ReaderModel)
        : undefined;
      const withProbe =
        ctx.config.judgeAdversarial && synthesizer
          ? await runAdversarialProbeIfEnabled({
              result: withCIs,
              cases: allCases,
              benchmark,
              benchmarkId: benchmark.id,
              judge: this.opts.judge,
              synthesizer,
              cacheDir: path.join(
                this.opts.dataDir,
                '.judge-adversarial-cache',
              ),
              enabled: true,
              maxProbes: ctx.config.judgeAdversarialMaxProbes ?? 50,
              resamples: ctx.config.bootstrapResamples ?? 10_000,
              seed: ctx.config.seed,
            })
          : withCIs;

      const store = new ResultStore(this.opts.resultsDir);
      await store.save(withProbe, benchmark.family);

      if (ctx.config.outputPath) {
        const resolvedOut = path.resolve(ctx.config.outputPath);
        await fs.mkdir(path.dirname(resolvedOut), { recursive: true });
        const tmpOut = `${resolvedOut}.${process.pid}.tmp`;
        await fs.writeFile(tmpOut, `${JSON.stringify(withProbe, null, 2)}\n`, 'utf8');
        await fs.rename(tmpOut, resolvedOut);
      }

      return withProbe;
    } finally {
      await fs.rm(scratchDir, { recursive: true, force: true });
    }
  }

  /**
   * Run `cases` with bounded concurrency, using the case-run + case-result
   * caches to skip work that's already been done.
   */
  private async runCases(
    benchmark: IBenchmark,
    cases: BenchCase[],
    ctx: BenchContext,
  ): Promise<CaseResult[]> {
    const results: CaseResult[] = new Array(cases.length);
    const limit = ctx.config.concurrency;
    let cursor = 0;
    // The first setup fault (setupFault.ts) any case meets: no case starts after it, the cases already running
    // finish, and then the run stops with it, before anything is aggregated or saved.
    // A worker's other error (a cache it cannot write) stops new cases the same way; once every running case has
    // finished, a setup fault is thrown before it.
    const halt: { fault?: SetupFaultError; error?: { thrown: unknown } } = {};
    // --spend-stop: a case starts only while the run's booked spend plus a reserve for every case in flight, and for
    // this one, stays under the limit. The reserve is the largest cost a finished case has booked (failed cases
    // included), SPEND_STOP_FIRST_RESERVE_USD before any has; a case past the limit is listed, not run.
    const spendLimit = ctx.config.spendStop;
    const spend = { inFlight: 0, largest: 0, waiters: [] as Array<() => void> };
    // Resolves when the next running case finishes, so a case that does not fit beside the running ones waits for
    // the reserve they hold to become their booked cost instead of being given up at once.
    const nextFinish = (): Promise<void> => new Promise((resolve) => spend.waiters.push(resolve));

    const worker = async (workerId: number): Promise<void> => {
      void workerId;
      while (!halt.fault && !halt.error) {
        const i = cursor++;
        if (i >= cases.length) return;
        const c = cases[i]!;
        if (spendLimit !== undefined) {
          let fits = false;
          while (!halt.fault && !halt.error) {
            const reserve = spend.largest > 0 ? spend.largest : SPEND_STOP_FIRST_RESERVE_USD;
            if (ctx.costTracker.totals.totalUsd + reserve * (spend.inFlight + 1) < spendLimit) {
              fits = true;
              break;
            }
            // Nothing running holds a reserve that could free up: this case is past the limit.
            if (spend.inFlight === 0) break;
            await nextFinish();
          }
          if (!fits) {
            results[i] = notRunForSpend(c, spendLimit);
            continue;
          }
        }
        spend.inFlight += 1;
        try {
          results[i] = await this.runOneCase(benchmark, c, ctx);
        } catch (err: unknown) {
          const setup = setupFaultOf(err);
          if (setup) halt.fault ??= setup;
          else halt.error ??= { thrown: err };
        } finally {
          spend.inFlight -= 1;
          spend.largest = Math.max(spend.largest, caseUsd(ctx, c.id));
          for (const wake of spend.waiters.splice(0)) wake();
        }
      }
    };

    await Promise.all(Array.from({ length: Math.max(1, limit) }, (_, i) => worker(i)));
    if (halt.fault) throw halt.fault;
    if (halt.error) throw halt.error.thrown;
    return results;
  }

  /**
   * Throws when the GMI driver would refuse a case of this run that the
   * case-run cache does not answer. Such a case is refused before it
   * sends anything and scored zero, and a run of them would still be
   * saved: its summary row would replace a real driver row with the same
   * number of cases. A run the cache answers in full sends nothing and
   * goes ahead, as each of its cases would.
   */
  private async refuseGmiRun(benchmark: IBenchmark, cases: BenchCase[], ctx: BenchContext): Promise<void> {
    if (!ctx.config.driver) return;
    const refusal = gmiRunRefusal(ctx.config);
    if (!refusal) return;
    for (const c of cases) {
      const { runKeyParts } = this.caseKeyParts(benchmark, c, ctx);
      const run = await ctx.cache.get<CaseRun>('case-run', ...runKeyParts);
      if (!run || run.error) throw new Error(refusal);
    }
  }

  private caseKeyParts(
    benchmark: IBenchmark,
    c: BenchCase,
    ctx: BenchContext,
  ): { runKeyParts: unknown[]; resultKeyParts: unknown[] } {
    // Delegate cache-key construction to the shared helper so test
    // coverage (tests/readerTopK.spec.ts) can exercise the key-build
    // path directly, and so conditional-append for readerTopK stays
    // in one place rather than duplicated here and in tests.
    return computeCaseRunKeyParts(ctx.config, {
      benchmarkId: benchmark.id,
      benchmarkVersion: benchmark.version,
      caseId: c.id,
      judgeModel: ctx.judge.model,
      judgeRubricVersion: ctx.judge.rubricVersion,
      frozenFromSha256: this.frozenFromSha256.get(ctx),
    });
  }

  private async runOneCase(
    benchmark: IBenchmark,
    c: BenchCase,
    ctx: BenchContext,
  ): Promise<CaseResult> {
    const { runKeyParts, resultKeyParts } = this.caseKeyParts(benchmark, c, ctx);

    // Step 1 — produce or recall the answer.
    let run = await ctx.cache.get<CaseRun>('case-run', ...runKeyParts);
    // Don't honour cached error responses — the error may be transient
    // (rate limit, network blip) or may be fixed in a later code change
    // (e.g. embedder chunk-splitting). Force a rerun for cached errors.
    if (run?.error) run = undefined;
    // A driver case answered on a haystack its memory failed to write a side of, cached before such a case failed:
    // asked again, and its grade with it.
    const filedShortInCache = filedShort(run);
    if (filedShortInCache) run = undefined;
    const answerFrom: 'fresh' | 'cache' = run ? 'cache' : 'fresh';
    if (!run) {
      let errored = false;
      try {
        run = await benchmark.runCase(c, ctx);
      } catch (err: unknown) {
        // A refused key, an exhausted quota or another snapshot stops the run: every case would meet it.
        const setup = setupFaultOf(err);
        if (setup) throw setup;
        errored = true;
        // Preserve the case's ground-truth type in metadata even when the
        // run errored. Without this, the aggregator's `caseType` lookup
        // (`r.metadata?.caseType ?? 'unknown'`) buckets all errored cases
        // as 'unknown' with 0% accuracy, which silently destroys the
        // per-category breakdown when error rates are non-trivial. Bug
        // surfaced 2026-04-28 on a LongMemEval-M Phase B run where 232/500
        // cases hit transient OpenAI fetch failures + context-length
        // errors and got mis-categorized, masking a real-category accuracy
        // of 78.7% on the 268 attempted cases as a misleading 42.2%
        // aggregate. The aggregator still treats errored cases as failed
        // (score=0), but at least categorizes them correctly so per-type
        // accuracy in the run JSON reflects what actually happened.
        run = {
          caseId: c.id,
          actualOutput: '',
          latencyMs: 0,
          tokensIn: 0,
          tokensOut: 0,
          usd: 0,
          error: err instanceof Error ? err.message : String(err),
          metadata: {
            caseType: c.type,
            type: c.type,
            errored: true,
          },
        };
      }
      // Only cache successful runs — errored ones retry next time so
      // future code fixes actually get exercised.
      if (!errored) {
        await ctx.cache.set('case-run', run, ...runKeyParts);
      }
    }

    // Step 2 — score it.
    let result = await ctx.cache.get<CaseResult>('case-result', ...resultKeyParts);
    // An errored run is scored zero and not cached, like the run itself: a
    // cached zero would stand in for the case's next run once it succeeds
    // (and a refused case, such as a driver run whose named upstream the
    // environment does not give, would leave one under a key it never ran).
    if (result?.error) result = undefined;
    if (filedShortInCache || filedShort(result)) result = undefined;
    // A grade the judge could not give (its request failed) is no grade: the case is judged again from its answer.
    if ((result?.scoreMetadata as { scoringError?: unknown } | undefined)?.scoringError !== undefined) result = undefined;
    const gradeFrom: 'fresh' | 'cache' = result ? 'cache' : 'fresh';
    if (!result) {
      if (run.error) {
        result = { ...run, score: 0, passed: false };
      } else {
        try {
          result = await benchmark.scoreCase(c, run, ctx);
        } catch (err: unknown) {
          // The judge's own setup faults stop the run too: the case is not graded at all.
          const setup = setupFaultOf(err);
          if (setup) throw setup;
          result = {
            ...run,
            score: 0,
            passed: false,
            scoreMetadata: {
              scoringError: err instanceof Error ? err.message : String(err),
            },
          };
        }
      }
      if (!run.error) await ctx.cache.set('case-result', result, ...resultKeyParts);
    }

    // Where this run's answer and grade came from: a table can tell the cases that ran fresh.
    return { ...result, answerFrom, gradeFrom };
  }

  /**
   * A new directory of this run's own under `<scratchRoot>/agentos-bench`.
   * `mkdtemp` picks a name no other run holds, so two runs of one benchmark
   * that start in the same millisecond, in one process or two, never share
   * it: each removes its own when it ends.
   */
  private async makeScratchDir(benchId: string): Promise<string> {
    const parent = path.join(this.opts.scratchRoot ?? os.tmpdir(), 'agentos-bench');
    await fs.mkdir(parent, { recursive: true });
    return fs.mkdtemp(path.join(parent, `${benchId}-`));
  }
}

/**
 * Whether a driver case's record says its memory failed to write a filed side (`metadata.ingest.writes.failed`): its
 * answer came from a haystack short of that side. Such a case now fails before its question (gmiDriver.ts); a record
 * cached before then is not reused.
 */
function filedShort(record: { metadata?: Record<string, unknown> } | undefined): boolean {
  const failed = (record?.metadata?.ingest as { writes?: { failed?: unknown } } | undefined)?.writes?.failed;
  return typeof failed === 'number' && failed > 0;
}
