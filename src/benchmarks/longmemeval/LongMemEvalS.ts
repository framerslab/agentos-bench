/**
 * @file LongMemEvalS.ts
 * @description LongMemEval-S benchmark adapter.
 *
 * Drives AgentOS memory through the canonical 500-case LongMemEval-S
 * set (~115k-token haystacks). Each case:
 *
 *   1. Build a fresh memory instance for this run's memory mode.
 *   2. Replay `case.haystack` via {@link ConversationReplay} (observe
 *      for cognitive, ingest for base, no-op for none).
 *   3. Recall the top-K traces relevant to `case.question`.
 *   4. Invoke the reader with a system prompt composed of the
 *      retrieved context plus the question as the user message.
 *   5. Return the answer text.
 *
 * Scoring uses {@link LongMemEvalJudge} with GPT-4o. Per-type accuracy
 * breakdown is emitted in {@link BenchResult.byType}.
 *
 * This adapter pins against the public facade APIs (`Memory`,
 * `CognitiveMemoryManager`) so internal memory refactors don't break
 * the benchmark harness.
 *
 * @module agentos-bench/benchmarks/longmemeval/LongMemEvalS
 */

import path from 'node:path';
import { JUDGE_SNAPSHOT_CHECKED_TAG, isDatedSnapshot } from '../../core/snapshots.js';
import { setupFaultOf } from '../../core/setupFault.js';
import { promises as fs } from 'node:fs';
import { Memory } from '@framers/agentos';
import type { MemoryRetrievalPolicy } from '@framers/agentos';
import type { ScoredTrace } from '@framers/agentos';
import type { IEmbeddingManager } from '@framers/agentos/core/embeddings/IEmbeddingManager';
import type {
  BenchCase,
  BenchContext,
  BenchResult,
  CaseResult,
  CaseRun,
  IBenchmark,
  JudgeRubricInput,
  ReaderModel,
} from '../../core/IBenchmark.js';
import {
  buildHaystackContext,
  replayViaIngest,
} from '../../core/ConversationReplay.js';
import { mean, percentile, stdDev } from '../../core/statsUtil.js';
import {
  computeRetrievalMetrics,
  computeRetrievalStageMetrics,
  STAGE_NAMES,
  type RetrievalStageMeans,
  type RetrievalStageMetrics,
  type StageMetric,
  type StageRankedIds,
  computeAnswerOverlap,
  type EvidenceTrace,
  recordEvidenceDelivery,
  SPAN_RUN_MIN_CHARS,
  type DeliveredItem,
  computeLatencyBreakdown,
  computePolicyRouterStats,
  computeStratifiedAccuracy,
  computeTokenEfficiency,
  computeTokenRetention,
  LONGMEMEVAL_S_PRIORS,
  type MemoryFootprint,
  type PolicyRouterStats,
} from '../../core/metrics/index.js';
import type { IReader } from '../../readers/IReader.js';
import { createReader } from '../../readers/createReader.js';
import { DEFAULT_SMALL_MODEL } from '../../core/defaultModels.js';
import type { SessionSummarizer } from '@framers/agentos/memory';
import { extractEntities } from '@framers/agentos/memory';
import { twoCallRead, type RetrievedPassage } from '../../readers/twoCallReader.js';
import {
  ingestSessions,
  buildOmReaderSystemPrompt,
  classifyQuestion,
  routeQuestion,
  DEFAULT_ROUTE,
  extractPerSessionBlocks,
  scoreSessionsByQueryRelevance,
  pickCandidateSessions,
  CONDITIONAL_VERBATIM_CITATION,
  type OmSession,
  type QuestionCategory,
  type RouterConfig,
} from '../../observational-memory/index.js';
import {
  createCognitiveManager,
  getOrCreateSharedRecallReranker,
} from '../../cognitive/createCognitiveManager.js';
import { MODEL_PRICES } from '../../core/CostTracker.js';
import {
  DEFAULT_BACKEND_COSTS,
  PRESET_TABLES,
  selectBackend,
  type PolicyBackend,
  type PolicyRouterConfig,
  type PolicyRouterDecision,
} from '../../core/policyRouter.js';
import {
  selectReader,
  type ReaderRouterPreset,
} from '../../core/readerRouter.js';
import {
  MINIMIZE_COST_AUGMENTED_TABLE,
  S_BEST_CAT_HYDE_MS_2026_04_28_TABLE,
  S_BEST_CAT_TOPK50_MULT5_MS_2026_04_29_TABLE,
  RETRIEVAL_CONFIG_SPECS,
  selectAugmentedDispatch,
  type AugmentedRoutingTable,
  type MemoryQueryCategory,
  type RetrievalConfigId,
} from '@framers/agentos/memory-router';
import { loadLongMemEvalDataset, type LongMemEvalVariant } from './dataset.js';
import { LONGMEMEVAL_ABS_ID_CACHE_TAG, takesAbsIdCacheTag } from './abstention.js';
import { pickCases, readCaseIds } from '../../core/caseIds.js';
import {
  BENCH_SESSION_TAG_PREFIX,
  extractBenchSessionTag,
} from './extractBenchSessionTag.js';
import { parseDatasetDate, sendableAt } from '../../drivers/turnDates.js';
import { SetupFaultError } from '../../core/setupFault.js';

/**
 * Parse a benchmark session or question date into historical Unix milliseconds,
 * returning `undefined` when unparseable or outside AgentOS's valid event-time skew.
 */
export function parseHistoricalTimestampMs(
  rawDate: string | undefined | null,
  nowMs: number = Date.now(),
): number | undefined {
  if (typeof rawDate !== 'string' || !rawDate.trim()) return undefined;
  const dsTime = parseDatasetDate(rawDate);
  if (dsTime !== undefined) {
    return sendableAt(dsTime, nowMs) ? dsTime : undefined;
  }
  const fallback = Date.parse(rawDate);
  if (Number.isFinite(fallback) && fallback > 0) {
    const truncated = Math.trunc(fallback);
    return sendableAt(truncated, nowMs) ? truncated : undefined;
  }
  return undefined;
}

/**
 * Fuse multi-hop `typedNetwork` activated traces with base retrieved chunks *before*
 * slicing to `recallTopK`, deduplicating by trace ID and normalized content and reserving
 * up to 2 slots inside `recallTopK` when non-empty typed-network traces survive.
 */
export function fuseTypedNetworkRetrievedTraces<
  T extends { id: string; content?: string; retrievalScore?: number },
>(
  allTraces: readonly T[],
  typedNetworkIds: ReadonlySet<string>,
  recallTopK: number,
  scoreFloor: number,
): T[] {
  if (allTraces.length === 0 || recallTopK <= 0) return [];
  if (typedNetworkIds.size === 0) {
    const filtered = allTraces.filter((t) => (t.retrievalScore ?? 0) >= scoreFloor);
    return (filtered.length > 0 ? filtered : allTraces.slice(0, 1)).slice(0, recallTopK);
  }

  const baseAll = allTraces.filter((t) => !typedNetworkIds.has(t.id));
  const typedAll = allTraces.filter((t) => typedNetworkIds.has(t.id));
  const basePassing = baseAll.filter((t) => (t.retrievalScore ?? 0) >= scoreFloor);
  const basePool = basePassing.length > 0 ? basePassing : baseAll.slice(0, 1);

  const seenIds = new Set<string>();
  const seenContent = new Set<string>();
  const norm = (s: string | undefined) => String(s ?? '').trim().toLowerCase();

  const dedupedTyped: T[] = [];
  for (const t of typedAll) {
    const cKey = norm(t.content);
    if (seenIds.has(t.id) || (cKey.length > 0 && seenContent.has(cKey))) continue;
    seenIds.add(t.id);
    if (cKey.length > 0) seenContent.add(cKey);
    dedupedTyped.push(t);
  }

  if (dedupedTyped.length === 0 || recallTopK < 2) {
    return (basePool.length > 0 ? basePool : dedupedTyped.slice(0, 1)).slice(0, recallTopK);
  }

  const reservedTypedSlots = Math.min(
    2,
    dedupedTyped.length,
    Math.max(1, Math.floor(recallTopK / 3)),
  );
  const baseCap = Math.max(1, recallTopK - reservedTypedSlots);

  const out: T[] = [];
  const chosenIds = new Set<string>();
  const chosenContent = new Set<string>();
  const tryPush = (t: T): boolean => {
    const cKey = norm(t.content);
    if (chosenIds.has(t.id) || (cKey.length > 0 && chosenContent.has(cKey))) return false;
    chosenIds.add(t.id);
    if (cKey.length > 0) chosenContent.add(cKey);
    out.push(t);
    return true;
  };

  for (const b of basePool) {
    if (out.length >= baseCap) break;
    tryPush(b);
  }
  for (const t of dedupedTyped) {
    if (out.length >= recallTopK) break;
    tryPush(t);
  }
  for (const b of basePool) {
    if (out.length >= recallTopK) break;
    tryPush(b);
  }

  return out.slice(0, recallTopK);
}

/**
 * Configuration specific to the LongMemEval adapter. Separate from
 * {@link RunConfig} because the reader and the (optional) memory
 * provider live outside the general bench context.
 */
export interface LongMemEvalAdapterOptions {
  /** Reader LLM for answering questions. Bench tests inject a MockReader. */
  reader: IReader;
  /**
   * Optional auxiliary reader pool for the per-category reader-tier router
   * ({@link ../../core/readerRouter.ts}). Required only when
   * `ctx.config.readerRouter` is set; supplies the reader instances the
   * router can dispatch to (e.g. `{ 'gpt-4o': IReader, 'gpt-5-mini':
   * IReader }`). When the dispatched tier is missing from this pool, the
   * router silently falls back to {@link reader} for that case.
   */
  readerByTier?: Partial<Record<import('../../core/readerRouter.js').ReaderTier, IReader>>;
  /** Variant — `s`, `m`, or `oracle`. */
  variant: LongMemEvalVariant;
  /** Maximum reader answer tokens. Defaults to 256 — answers are usually short. */
  maxAnswerTokens?: number;
  /** How many recalled memory traces to fold into the reader's prompt. */
  recallTopK?: number;
  /**
   * Optional {@link IEmbeddingManager} for the full-cognitive path.
   * Defaults to the CharHashEmbedder stub (offline, deterministic
   * lexical only). Production / publishable runs should inject an
   * OpenAIEmbedder or equivalent so the cognitive retrieval path sees
   * real semantic similarity.
   */
  embedder?: IEmbeddingManager;
  /**
   * Optional session-level contextual-retrieval summarizer
   * (Anthropic Sep 2024 variant, `@framers/agentos/memory`). When set,
   * every chunk fed to the cognitive memory's embedder is prepended
   * with a 50-100 token LLM-generated summary of its source session,
   * giving the embedding session-wide context it would otherwise miss.
   * The CLI constructs this from `--context-summary <model>` and
   * passes it here so the adapter stays framework-agnostic.
   */
  sessionSummarizer?: SessionSummarizer;
  /**
   * Step-2 session-level retrieval store. When set, summaries
   * produced by `sessionSummarizer` are indexed into this store during
   * replay, and the runFullCognitive path uses a `SessionRetriever`
   * backed by this store instead of single-stage `manager.retrieve`.
   */
  sessionSummaryStore?: import('@framers/agentos/memory').SessionSummaryStore;
  /** Step-2: K sessions for Stage 1 (default 5). */
  sessionRetrievalTopSessions?: number;
  /** Step-2: M chunks per session for Stage 2 (default 3). */
  sessionRetrievalChunksPerSession?: number;
  /**
   * Step-3: enable hybrid BM25 + dense RRF retrieval. The per-case
   * `HybridRetriever` is constructed inside `runFullCognitiveCase`
   * using the manager's `MemoryStore`. Mutually exclusive with
   * `sessionSummaryStore` in MVP — throws a runtime error if both
   * are set.
   */
  hybridRetrievalEnabled?: boolean;
  /**
   * Step-4: enable HyDE (Hypothetical Document Embedding). When
   * true, the adapter builds a cheap LLM invoker wrapping the main
   * `reader` and passes it to `createCognitiveManager` as
   * `hydeLlmInvoker`. On the baseline branch it sets `hyde: true`
   * in the `manager.retrieve(...)` options. On the hybrid branch it
   * passes `manager.getHydeRetriever()` into the `HybridRetriever`
   * constructor so the hypothesis queries BOTH dense and sparse.
   */
  hydeEnabled?: boolean;
  /**
   * Step-5: enable FactSupersession post-retrieval filter. Adapter
   * constructs a cheap LLM invoker around the main `reader` and
   * runs `FactSupersession.resolve()` on the retrieved traces
   * before feeding them to the reader's system prompt.
   */
  factSupersessionEnabled?: boolean;
  /**
   * Step-6: threshold for split-on-ambiguous rerank refinement. When
   * > 0 and `hybridRetrievalEnabled` is true, the adapter passes this
   * to the `HybridRetriever` constructor. Typical: 0.3.
   */
  splitAmbiguousThreshold?: number;
  /**
   * Step-7 (Tier 2): enable Observer/Reflector pipeline. Adapter builds
   * a gpt-6-luna invoker, passes to `createCognitiveManager` as
   * `observerReflectorLlmInvoker`, and calls `manager.observe(...)` on
   * each conversation turn during `replayForCognitive`. At end of each
   * benchmark case, force-drains buffered notes through compression
   * and reflection cycles.
   */
  observerReflectorEnabled?: boolean;
  /**
   * Step-8: REPLACEMENT semantics. When true (requires
   * `observerReflectorEnabled`), adapter skips raw chunk encoding,
   * forces reflection at session boundaries via
   * `manager.flushReflection()`, and indexes reflection-derived trace
   * IDs into BM25.
   */
  observerReflectorReplaceEnabled?: boolean;
  /**
   * Step-9 (Tier 3): when true, the adapter constructs a cost-tracked
   * gpt-6-luna invoker and wires Mem0-style fact-graph ingest through
   * `createCognitiveManager`. Per-session fact extraction runs at
   * ingest boundaries; synthetic fact-graph traces are prepended to
   * the `HybridRetriever` merged pool. Mutually exclusive with
   * `observerReflectorEnabled` (enforced in resolveRunConfig).
   */
  factGraphIngestEnabled?: boolean;
  /**
   * Step-13: enable graph-activation wire-up. When true, the bench runs
   * heuristic entity extraction at every `manager.encode` call
   * (populating `trace.entities`) and passes
   * `enableGraphActivation: true` to `createCognitiveManager` so ingest
   * creates entity nodes + co-occurrence edges and retrieve computes
   * per-candidate spreading-activation scores (sixth composite signal).
   */
  graphActivationEnabled?: boolean;
  /**
   * Step-15: enable Mastra-style Observational Memory. When true, the
   * retrieval pipeline is bypassed entirely. Each haystack session
   * is processed by an Observer LLM into dated priority-tagged
   * observations. A single Reflector pass consolidates if the log
   * exceeds 40k tokens. The reader sees the consolidated observation
   * log as its system prompt plus the question.
   */
  observationalMemoryEnabled?: boolean;
  /**
   * Explicit diagnostic opt-in allowing oracle category-dependent retrieval
   * overrides (`omRetrieverMs*`) that inspect ground-truth `c.type`.
   * Disabled by default to prevent accidental label leakage in scored runs.
   */
  allowOracleCategoryRouting?: boolean;
  /**
   * Explicit offline unit-test opt-in allowing fallback to `CharHashEmbedder`
   * when `embedder` is omitted. Disabled by default on scored benchmark runs.
   */
  allowCharHashFallback?: boolean;
}

/**
 * LongMemEval-S benchmark adapter.
 *
 * Memory-mode handling:
 *
 * - `none`           → haystack is concatenated into the reader's system prompt.
 * - `base-memory`    → standalone `Memory` facade with per-case ingest + recall.
 * - `full-cognitive` → scratch `CognitiveMemoryManager` replay + retrieval,
 *                      with optional observer / reflector variants.
 */
export class LongMemEvalS implements IBenchmark {
  readonly id: string;
  readonly version = '1.0.0';
  readonly family = 'external' as const;
  readonly passThreshold = 0.5;

  constructor(private readonly opts: LongMemEvalAdapterOptions) {
    this.id = `longmemeval-${opts.variant}`;
  }

  private assertOracleCategoryRoutingAllowed(ctx: BenchContext): void {
    const hasOracleMsOverrides =
      typeof ctx.config.omRetrieverMsKOverride === 'number' ||
      typeof ctx.config.omRetrieverMsBm25Weight === 'number' ||
      typeof ctx.config.omRetrieverMsOverFetchMultiplier === 'number';
    const allowOracleCategoryRouting =
      this.opts.allowOracleCategoryRouting === true ||
      ctx.config.allowOracleCategoryRouting === true;
    if (hasOracleMsOverrides && !allowOracleCategoryRouting) {
      throw new SetupFaultError(
        'Oracle category-dependent retrieval routing (omRetrieverMs* overrides inspecting c.type) is disabled by default to prevent ground-truth label leakage in scored runs. Set allowOracleCategoryRouting: true explicitly for diagnostic ablations.',
      );
    }
  }

  async setup(ctx: BenchContext): Promise<void> {
    // Validate oracle routing opt-in up front before any cache read or worker dispatch.
    this.assertOracleCategoryRoutingAllowed(ctx);
  }

  async loadTestCases(ctx: BenchContext): Promise<BenchCase[]> {
    const requestedIds = ctx.config.caseIdsFile
      ? await readCaseIds(ctx.config.caseIdsFile)
      : undefined;
    const loaded = await loadLongMemEvalDataset(
      ctx.dataDir,
      this.opts.variant,
      requestedIds ? { filterIds: new Set(requestedIds) } : undefined,
    );
    const allCases = requestedIds ? pickCases(loaded, requestedIds) : loaded;
    const perType = ctx.config.samplePerType;
    // Stratified sampling: take up to `samplePerType` cases from each
    // case type, preserving dataset order within a type. Caps at the
    // available case count when the type has fewer than N cases.
    if (ctx.config.stratified && typeof perType === 'number' && perType > 0) {
      const groups = new Map<string, BenchCase[]>();
      for (const c of allCases) {
        const g = groups.get(c.type) ?? [];
        if (g.length < perType) g.push(c);
        groups.set(c.type, g);
      }
      // Flatten, preserving a stable type-order by case-type name.
      return Array.from(groups.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .flatMap(([, cases]) => cases);
    }
    return allCases;
  }

  async runCase(c: BenchCase, ctx: BenchContext): Promise<CaseRun> {
    // `--driver gmi` answers through an AgentOS agent; the agent runtime
    // loads only for a run that asks for it.
    if (ctx.config.driver === 'agent') {
      const { runAgentCase } = await import('../../drivers/agentDriver.js');
      return runAgentCase(c, ctx);
    }
    if (ctx.config.driver === 'gmi') {
      const { runGmiCase } = await import('../../drivers/gmiDriver.js');
      return runGmiCase(c, ctx);
    }
    if (ctx.config.driver === 'souled') {
      const { runSouledCase } = await import('../../drivers/souledDriver.js');
      return runSouledCase(c, ctx);
    }
    const start = Date.now();
    const mode = ctx.config.memoryMode;

    let system: string;
    // The delivered-evidence record's stages on the full-cognitive paths: the
    // ranked candidates (selection), and the items the reader's prompt carries
    // beside its text (request).
    let deliverySelection: DeliveredItem[] | undefined;
    let deliveryRequestItems: DeliveredItem[] = [];
    const retrievalPolicy = buildBenchRetrievalPolicy(ctx);
    const runMetadata: Record<string, unknown> = {
      memoryMode: mode,
      replayMode: ctx.config.replayMode,
      caseType: c.type,
      // Step 18: carry gold answer + canonical-name category for the
      // token-retention metric. The aggregator reads these without
      // needing the original BenchmarkCase object.
      expected: c.expected,
      type: c.type,
    };

    // Step 16c v2: per-question dynamic router. When --om-dynamic-router
    // is on (and --observational-memory is on), classify the question
    // first and route to either canonical Step 3 HybridRetriever (no OM)
    // or v5 OM (gpt-4o observer + scaffold + dual-path) based on the
    // per-category Phase A best. Routing table is grounded in v5 Phase
    // A N=102 results: SSU/SSA/SSP/TR → canonical; KU/MS → v5 OM.
    //
    // ARCHITECTURE ASSUMPTION (router caller's responsibility):
    //   For 16c v2 to reproduce its theoretical 79.2% Phase A ceiling,
    //   the run command MUST include the v5/canonical-compatible flags:
    //     --memory full-cognitive --replay ingest
    //     --om-mode dual-path --om-batch-tokens 24000
    //     --om-observer-model gpt-4o
    //     --rerank cohere --context-summary gpt-5-mini --hybrid-retrieval
    //   The router does NOT validate these flags. Running with non-Phase-A
    //   settings (e.g., --om-mode batched, --om-observer-model gpt-5-mini,
    //   missing --hybrid-retrieval) means the OM and canonical routes
    //   reflect those alternative configurations, NOT the empirical
    //   Phase-A-grounded routing table this design encodes.
    //   See docs/specs/2026-04-22-step-16c-llm-judge-router-design.md §8
    //   for the canonical Tier A and Phase A commands.
    let routerCategory: QuestionCategory | null = null;
    let routerDecision: RouterConfig | null = null;
    // Tier 3 policy router state. Populated only when `policyRouter === true`.
    // Mutually exclusive with `dynamicRouterOn` (validated at CLI layer).
    let policyRouterDecision: PolicyRouterDecision | null = null;
    const policyRouterOn = Boolean(ctx.config.policyRouter);
    if (policyRouterOn) {
      // Tier 3 policy router. Dispatch per-query based on the v10
      // classifier's predicted category + the routing table for the
      // selected preset. Backend selection {tier_1_canonical, tier_2a_v10,
      // tier_2b_v11} drives whether to use OM path or canonical path; for
      // OM-backend picks, it also controls whether conditional verbatim
      // fires (pass routerCategory only for tier_2b, undefined for tier_2a).
      const presetName = ctx.config.policyRouterPreset ?? 'maximize-accuracy';
      const table = PRESET_TABLES[presetName];
      const classifierModelName = (ctx.config.omClassifierModel ?? DEFAULT_SMALL_MODEL) as ReaderModel;
      const classifierReader = createReader(classifierModelName);
      let classifierTokensIn = 0;
      let classifierTokensOut = 0;
      let classifierModel: string = classifierModelName;
      let predictedCategory: QuestionCategory = 'multi-session';
      try {
        const result = await classifyQuestion({
          reader: classifierReader,
          question: c.question,
          useFewshotPrompt: Boolean(ctx.config.omClassifierFewshot),
        });
        predictedCategory = result.category;
        classifierTokensIn = result.tokensIn;
        classifierTokensOut = result.tokensOut;
        classifierModel = result.model;
      } catch (err) {
        // A refused key, an exhausted quota or another snapshot stops the run; any other classifier error falls back.
        if (setupFaultOf(err)) throw err;
        // Classifier errored: fall back to multi-session (routes to an OM
        // backend under every shipping preset, preserving OM's cross-
        // session signal). Same fallback posture as the v10 dynamic router.
        predictedCategory = 'multi-session';
      }
      if (classifierTokensIn > 0 || classifierTokensOut > 0) {
        ctx.costTracker.record({
          category: 'reader',
          model: classifierModel,
          priceAs: classifierModelName,
          tokensIn: classifierTokensIn,
          tokensOut: classifierTokensOut,
          tag: `${c.id}:policy-router-classifier`,
        });
      }
      const policyConfig: PolicyRouterConfig = {
        table,
        budgetPerQuery: ctx.config.policyRouterBudgetPerQuery ?? null,
        budgetMode: ctx.config.policyRouterBudgetMode ?? 'hard',
        backendCosts: DEFAULT_BACKEND_COSTS,
      };
      // c.type is the ground-truth LongMemEval category. Cast because the
      // caseType metadata is loosely typed upstream.
      const groundTruthCategory = (c.type as QuestionCategory | undefined) ?? null;
      policyRouterDecision = selectBackend({
        predictedCategory,
        groundTruthCategory,
        config: policyConfig,
      });
      runMetadata.policyRouter = true;
      runMetadata.policyRouterDecision = policyRouterDecision;
      // Mirror v10 router's pattern so downstream retention / graphing tools
      // that consume metadata.omRouterCategory still see the classifier's
      // prediction. Policy router is a superset of v10.
      runMetadata.omRouterCategory = predictedCategory;
    }
    const dynamicRouterOn = Boolean(
      this.opts.observationalMemoryEnabled && ctx.config.omDynamicRouter,
    );
    if (dynamicRouterOn) {
      const classifierModelName = (ctx.config.omClassifierModel ?? DEFAULT_SMALL_MODEL) as ReaderModel;
      const classifierReader = createReader(classifierModelName);
      let classifierTokensIn = 0;
      let classifierTokensOut = 0;
      let classifierModel: string = classifierModelName;
      try {
        const result = await classifyQuestion({
          reader: classifierReader,
          question: c.question,
          useFewshotPrompt: Boolean(ctx.config.omClassifierFewshot),
        });
        routerCategory = result.category;
        routerDecision = routeQuestion(routerCategory);
        classifierTokensIn = result.tokensIn;
        classifierTokensOut = result.tokensOut;
        classifierModel = result.model;
      } catch (err) {
        // A refused key, an exhausted quota or another snapshot stops the run; any other classifier error falls back.
        if (setupFaultOf(err)) throw err;
        // Classifier errored: fall back to the static DEFAULT_ROUTE
        // (multi-session / runOM=true) so behavior degrades to v5 OM-only
        // semantics rather than to the canonical retriever (which would
        // bypass OM entirely and lose the cross-session signal).
        // The 'multi-session' default category is intentional and pinned
        // — if DEFAULT_ROUTE ever changes to a category not represented
        // in the v11 routing table, revisit this default to ensure the
        // fallback still routes through OM.
        routerCategory = 'multi-session';
        routerDecision = DEFAULT_ROUTE;
        // Skip cost record: no tokens were consumed by us (the error came
        // from the reader), so recording zeros is the honest accounting.
      }
      if (classifierTokensIn > 0 || classifierTokensOut > 0) {
        ctx.costTracker.record({
          category: 'reader',
          model: classifierModel,
          tokensIn: classifierTokensIn,
          tokensOut: classifierTokensOut,
          tag: `${c.id}:om-classifier`,
        });
      }
      runMetadata.omDynamicRouter = true;
      runMetadata.omRouterCategory = routerCategory;
      runMetadata.omRouterRunOM = routerDecision.runOM;
      runMetadata.omRouterScaffold = routerDecision.useScaffold;
      runMetadata.omRouterRetrieval = routerDecision.runRetrieval;
    }

    // RetrievalConfigRouter: per-case retrieval-config dispatch on
    // canonical-hybrid. Classifies the question via gpt-6-luna, looks
    // up the chosen preset's table, and produces a per-case override
    // spec that supersedes the run-level --hyde / --reader-top-k /
    // --rerank-candidate-multiplier flags for this case only. Reuses
    // the policy-router's classifier output when both flags are on
    // (saves one LLM call per case). Backend axis of the augmented
    // table is ignored on this path — the backend stays canonical-
    // hybrid and only the retrieval-config axis is applied.
    //
    // Presets:
    // - minimize-cost-augmented (v2 calibration; LongMemEval-M Phase A
    //   N=54 ablation matrix per category).
    // - s-best-cat-hyde-ms-2026-04-28 (S Pareto-win pre-validation
    //   hypothesis; canonical everywhere except multi-session → HyDE).
    let retrievalConfigOverride:
      | {
          hyde?: boolean;
          readerTopK?: number;
          rerankCandidateMultiplier?: number;
        }
      | undefined;
    let retrievalConfigDispatchedId: RetrievalConfigId | undefined;
    let retrievalConfigClassifierCategory: MemoryQueryCategory | undefined;
    const rcrPreset = ctx.config.retrievalConfigRouter;
    if (rcrPreset) {
      const augmentedTable: AugmentedRoutingTable | undefined =
        rcrPreset === 'minimize-cost-augmented'
          ? MINIMIZE_COST_AUGMENTED_TABLE
          : rcrPreset === 's-best-cat-hyde-ms-2026-04-28'
            ? S_BEST_CAT_HYDE_MS_2026_04_28_TABLE
            : rcrPreset === 's-best-cat-topk50-mult5-ms-2026-04-29'
              ? S_BEST_CAT_TOPK50_MULT5_MS_2026_04_29_TABLE
              : undefined;
      if (!augmentedTable) {
        throw new Error(
          `[longmemeval] retrievalConfigRouter='${rcrPreset}' is not a registered preset.`,
        );
      }
      // Reuse the policy-router classifier when active (predictedCategory
      // populated above). When neither policy nor om-dynamic router fired,
      // run a fresh classifier call using gpt-6-luna with the same
      // few-shot prompt variant the existing routers use.
      let predictedCategory: QuestionCategory;
      if (policyRouterOn && policyRouterDecision) {
        predictedCategory = policyRouterDecision.predictedCategory;
      } else if (dynamicRouterOn && routerCategory) {
        predictedCategory = routerCategory;
      } else {
        const classifierModelName = (ctx.config.omClassifierModel ??
          DEFAULT_SMALL_MODEL) as ReaderModel;
        const classifierReader = createReader(classifierModelName);
        let cTokensIn = 0;
        let cTokensOut = 0;
        let cModel: string = classifierModelName;
        try {
          const result = await classifyQuestion({
            reader: classifierReader,
            question: c.question,
            useFewshotPrompt: Boolean(ctx.config.omClassifierFewshot),
          });
          predictedCategory = result.category;
          cTokensIn = result.tokensIn;
          cTokensOut = result.tokensOut;
          cModel = result.model;
        } catch (err) {
          // A refused key, an exhausted quota or another snapshot stops the run; any other classifier error falls back.
          if (setupFaultOf(err)) throw err;
          // Classifier errored: fall back to multi-session — every
          // shipped preset's MS dispatch is the most-coverage retrieval
          // config (HyDE on s-best-cat-hyde-ms-2026-04-28; combined on
          // minimize-cost-augmented), the safest default for an
          // unknown query.
          predictedCategory = 'multi-session';
        }
        if (cTokensIn > 0 || cTokensOut > 0) {
          ctx.costTracker.record({
            category: 'reader',
            model: cModel,
            tokensIn: cTokensIn,
            tokensOut: cTokensOut,
            tag: `${c.id}:retrieval-config-classifier`,
          });
        }
      }
      // QuestionCategory and MemoryQueryCategory are structurally identical
      // (same six string-literal members); cast through unknown so the
      // bench's local type aligns with the agentos memory-router type.
      const memoryCategory = predictedCategory as unknown as MemoryQueryCategory;
      const dispatchKey = selectAugmentedDispatch(memoryCategory, augmentedTable);
      const spec = RETRIEVAL_CONFIG_SPECS[dispatchKey.retrievalConfig];
      retrievalConfigOverride = {
        hyde: spec.hyde,
        readerTopK: spec.readerTopK,
        rerankCandidateMultiplier: spec.rerankCandidateMultiplier,
      };
      retrievalConfigDispatchedId = dispatchKey.retrievalConfig;
      retrievalConfigClassifierCategory = memoryCategory;
      runMetadata.retrievalConfigRouter = rcrPreset;
      runMetadata.retrievalConfigDispatched = retrievalConfigDispatchedId;
      runMetadata.retrievalConfigCategory = retrievalConfigClassifierCategory;
      runMetadata.retrievalConfigBackendIgnored = dispatchKey.backend;
    }

    // Effective branch decision:
    // - Tier 3 policy router ON: use OM branch iff chosenBackend != tier_1_canonical
    // - Legacy v10 router ON: use OM branch per routerDecision.runOM
    // - Both OFF: static --observational-memory flag
    const useOmBranch = policyRouterOn
      ? policyRouterDecision!.chosenBackend !== 'tier_1_canonical'
      : dynamicRouterOn
      ? routerDecision!.runOM
      : Boolean(this.opts.observationalMemoryEnabled);

    // Step 15: Observational Memory bypasses ALL retrieval. When the flag
    // is on we ignore `mode` and run a dedicated OM ingest + single-call
    // reader path. Mastra's published 84.23% at gpt-4o uses this shape.
    if (useOmBranch) {
      // Step 15 v5: Observer/Reflector model selectable. Default
      // gpt-6-luna (v1-v4 ran on gpt-5-mini); --om-observer-model upgrades
      // to a stronger model (e.g. gpt-4o) when the caller wants to test
      // the observer-tier hypothesis.
      const observerModel = (ctx.config.omObserverModel ?? DEFAULT_SMALL_MODEL) as ReaderModel;
      const observerReader = createReader(observerModel);
      const sessions: OmSession[] = c.haystack.map((s) => ({
        sessionId: s.sessionId,
        date: s.date,
        turns: s.turns.map((t) => ({
          role: t.role,
          content: t.content,
          timestamp: t.timestamp,
        })),
      }));
      // Step 15 v4b: hierarchical mode uses a separate synthesis reader
      // (typically a stronger model like gpt-4o) for the single cross-
      // session synthesis call over the per-session observation log. Not
      // instantiated outside hierarchical mode to avoid unnecessary
      // client overhead.
      const synthesisReader =
        ctx.config.omMode === 'hierarchical' && ctx.config.omSynthesisModel
          ? createReader(ctx.config.omSynthesisModel as ReaderModel)
          : undefined;
      const ingest = await ingestSessions({
        observerReader,
        sessions,
        observerConcurrency: 6,
        batchTokenTarget: ctx.config.omBatchTokenTarget ?? 24_000,
        omMode: ctx.config.omMode ?? 'dual-path',
        synthesisReader,
      });
      // Cost-track observer + reflector calls, tagged so run JSON
      // attributions separate OM ingest spend from the main reader.
      ctx.costTracker.record({
        category: 'reader',
        model: observerModel,
        tokensIn: ingest.observerTokensIn,
        tokensOut: ingest.observerTokensOut,
        tag: `${c.id}:om-observer`,
      });
      if (ingest.reflectorTokensIn > 0 || ingest.reflectorTokensOut > 0) {
        ctx.costTracker.record({
          category: 'reader',
          model: observerModel,
          tokensIn: ingest.reflectorTokensIn,
          tokensOut: ingest.reflectorTokensOut,
          tag: `${c.id}:om-reflector`,
        });
      }
      // Step 16: when --om-with-retrieval is on, ALSO run the full-
      // cognitive HybridRetriever pipeline to produce top-K retrieved
      // passages, then fuse into the reader's system prompt alongside
      // OM's observation log. Both ingest pipelines run; reader sees
      // dense cross-session synthesis + per-chunk verbatim specifics.
      //
      // Step 17: when --om-guided-retrieval is on, also run Step-16-
      // shaped retrieval but POST-HOC FILTER the evidence to candidate
      // sessions identified by OM-vs-question relevance scoring. This
      // is the architectural alternative to Step 16c routing: instead
      // of choosing canonical-or-OM per question, always run BOTH but
      // scope retrieval by OM relevance.
      //
      // When the Step 16c v2 router OR the Tier 3 policy router is on AND
      // the dispatch routed to an OM-using backend (we're here), retrieval
      // is FORCED OFF: router-picked OM paths go through OM-only because
      // the Step 16 family was RED. Step 16 logic is preserved for non-
      // router runs via the static --om-with-retrieval flag.
      const effectiveRetrieval = policyRouterOn || dynamicRouterOn
        ? false
        : Boolean(ctx.config.omWithRetrieval);
      const guidedRetrievalOn =
        !policyRouterOn && !dynamicRouterOn && Boolean(ctx.config.omGuidedRetrieval);
      let retrievedPassages: { id: string; content: string }[] | undefined;
      if (effectiveRetrieval || guidedRetrievalOn) {
        const finalK = ctx.config.readerTopK ?? this.opts.recallTopK ?? 10;
        // Step 17: when guided retrieval is on, over-fetch by 6x so the
        // post-hoc session filter has enough headroom to find candidate-
        // session traces. Step 16 path uses finalK directly.
        const retrievalRecallTopK = guidedRetrievalOn ? finalK * 6 : finalK;
        // Step 19: hybridSparseWeightOverride and hybridOverFetchMultiplier
        // are intentionally NOT passed here. The Step 19 conditional retriever
        // knobs are scoped to the canonical `runFullCognitiveCase` callsite
        // below (line ~622) which serves the v10 router's canonical-route
        // path. This OM-with-retrieval branch (Step 16 family, RED at Tier A)
        // is reached only via static --om-with-retrieval, where the multi-
        // session knob overrides have no validated effect.
        const fullCog = await runFullCognitiveCase(
          c,
          ctx,
          retrievalRecallTopK,
          'longmemeval-s',
          retrievalPolicy,
          this.opts.embedder,
          this.opts.sessionSummarizer,
          this.opts.sessionSummaryStore,
          ctx.config.sessionRetrievalTopSessions,
          ctx.config.sessionRetrievalChunksPerSession,
          this.opts.hybridRetrievalEnabled ?? true,
          this.opts.hydeEnabled,
          this.opts.reader,
          this.opts.factSupersessionEnabled,
          this.opts.splitAmbiguousThreshold,
          this.opts.observerReflectorEnabled,
          this.opts.observerReflectorReplaceEnabled,
          this.opts.factGraphIngestEnabled,
          this.opts.graphActivationEnabled,
          undefined,
          undefined,
          undefined,
          this.opts.allowCharHashFallback,
        );
        let evidenceForReader = fullCog.retrievedEvidence ?? [];

        // Step 17: score sessions by OM-vs-question relevance, pick
        // top-K candidates, filter retrieved evidence to those sessions.
        if (guidedRetrievalOn) {
          const guidedK = ctx.config.omGuidedRetrievalK ?? 5;
          if (this.opts.embedder) {
            // Step 17 v2: pass perSessionBatches directly (each has
            // {sessionId, rawOutput}). v1 parsed finalLog but the
            // observation log uses date-based headers that don't include
            // session IDs, so the parser returned empty for every case.
            const perSessionBlocks = extractPerSessionBlocks(ingest.perSessionBatches);
            if (perSessionBlocks.size > 0) {
              const sessionScores = await scoreSessionsByQueryRelevance({
                question: c.question,
                perSessionBlocks,
                embedder: this.opts.embedder,
              });
              const candidateSessionIds = pickCandidateSessions(sessionScores, guidedK);
              const beforeFilter = evidenceForReader.length;
              // Keep traces with NO sessionId (untagged corpus content);
              // only EXCLUDE traces whose sessionId is known and not in
              // the candidate set. This avoids dropping useful retrieved
              // chunks that happen to lack session-tag metadata.
              const filtered = evidenceForReader.filter((ev) =>
                ev.sessionId ? candidateSessionIds.has(ev.sessionId) : true,
              );
              // Defensive fallback: if filter would return zero, fall
              // back to unfiltered (top-K) to avoid catastrophic recall
              // loss from session-scoping going wrong.
              evidenceForReader = filtered.length > 0 ? filtered : evidenceForReader;
              runMetadata.omGuidedCandidateSessionCount = candidateSessionIds.size;
              runMetadata.omGuidedEvidenceFilteredFrom = beforeFilter;
              runMetadata.omGuidedEvidenceFilteredTo = filtered.length;
              runMetadata.omGuidedSessionScores = sessionScores
                .slice(0, Math.min(guidedK, sessionScores.length))
                .map((s) => ({ sessionId: s.sessionId, score: s.score }));
            } else {
              // No per-session blocks parseable; skip filter.
              runMetadata.omGuidedCandidateSessionCount = 0;
              runMetadata.omGuidedEvidenceFilteredFrom = evidenceForReader.length;
              runMetadata.omGuidedEvidenceFilteredTo = evidenceForReader.length;
            }
          } else {
            // No embedder configured; skip filter, behave like Step 16.
            runMetadata.omGuidedCandidateSessionCount = 0;
            runMetadata.omGuidedEvidenceFilteredFrom = evidenceForReader.length;
            runMetadata.omGuidedEvidenceFilteredTo = evidenceForReader.length;
          }
          // Take final top-K of the filtered (or unfiltered fallback) set.
          evidenceForReader = evidenceForReader.slice(0, finalK);
        }

        retrievedPassages = evidenceForReader.map((ev, idx) => ({
          id: ev.id ?? `P${idx}`,
          content: ev.content ?? '',
        }));
        deliverySelection = fullCog.candidates;
        deliveryRequestItems = evidenceForReader.map(deliveredItemOf);
        runMetadata.omRetrievedPassagesCount = retrievedPassages?.length ?? 0;
        runMetadata.replayStats = fullCog.replayStats;
        runMetadata.recalledTraces = fullCog.recallCount;
        runMetadata.omGuidedRetrieval = guidedRetrievalOn;
      }

      // Effective scaffold: policy router → always true on OM-route picks
      // (both Tier 2a and Tier 2b ship with the scaffold); legacy v10 router
      // → use routerDecision.useScaffold; otherwise → static CLI flag.
      const effectiveScaffold = policyRouterOn
        ? true
        : dynamicRouterOn
        ? routerDecision!.useScaffold
        : Boolean(ctx.config.omReaderScaffold);

      // Router category passthrough for conditional verbatim (Step 18 v2
      // rule fires only on KU/SSU when passed):
      // - Policy router tier_2b_v11 → pass predictedCategory (verbatim fires
      //   if it's KU/SSU; otherwise noop).
      // - Policy router tier_2a_v10 → pass undefined (no verbatim — Tier 2a
      //   is defined as v10 router WITHOUT conditional verbatim).
      // - Legacy v10 router → pass existing routerCategory (unchanged).
      // - Neither router on → routerCategory is null → pass undefined.
      const effectiveRouterCategory: QuestionCategory | undefined = policyRouterOn
        ? policyRouterDecision!.chosenBackend === 'tier_2b_v11'
          ? policyRouterDecision!.predictedCategory
          : undefined
        : routerCategory ?? undefined;

      system = buildOmReaderSystemPrompt(ingest.finalLog, {
        includeScaffold: effectiveScaffold,
        retrievedPassages,
        routerCategory: effectiveRouterCategory,
      });
      runMetadata.omBatchTokenTarget = ctx.config.omBatchTokenTarget ?? 24_000;
      runMetadata.omMode = ctx.config.omMode ?? 'dual-path';
      runMetadata.omReaderScaffold = effectiveScaffold;
      runMetadata.omObserverModel = observerModel;
      runMetadata.omWithRetrieval = effectiveRetrieval;
      runMetadata.omSynthesisModel = ingest.synthesisModel;
      runMetadata.omSynthesisFired = ingest.synthesisOutput !== null;
      runMetadata.omObservationBatches = ingest.observationBatches.length;
      runMetadata.omPerSessionBatches = ingest.perSessionBatches.length;
      runMetadata.omBatchedBatches = ingest.batchedBatches.length;
      runMetadata.omReflectionsFired = ingest.reflections.length;
      runMetadata.omFinalLogChars = ingest.finalLog.length;
      // Step 18: capture full text for the token-retention metric.
      // Default behavior captures the full log so the per-stage retention
      // rates are computable; opt out via --no-capture-retention-inputs
      // when running benchmarks that don't consume the metric (saves
      // ~10-20MB per cached run JSON at N=500).
      if (ctx.config.captureRetentionInputs !== false) {
        runMetadata.omFinalLog = ingest.finalLog;
      }
      runMetadata.omObserverTokensIn = ingest.observerTokensIn;
      runMetadata.omObserverTokensOut = ingest.observerTokensOut;
      runMetadata.omReflectorTokensIn = ingest.reflectorTokensIn;
      runMetadata.omReflectorTokensOut = ingest.reflectorTokensOut;
    } else if (mode === 'none') {
      system = buildNoMemorySystemPrompt(c, { noAbstention: ctx.config.noAbstention });
    } else if (mode === 'base-memory') {
      // Resolution priority for K:
      //   1. ctx.config.readerTopK  (from --reader-top-k CLI flag)
      //   2. this.opts.recallTopK   (from adapter construction)
      //   3. 10                     (hardcoded fallback)
      // `??` propagates only on null/undefined, so an explicit 0 from
      // ctx.config would stick — but parsePositiveInteger at the CLI
      // layer rejects 0, so this branch can't actually produce K=0.
      const effectiveRecallTopK =
        ctx.config.readerTopK ?? this.opts.recallTopK ?? 10;
      const { prompt, replayStats, recallCount } = await runBaseMemoryCase(
        c,
        ctx,
        effectiveRecallTopK,
        retrievalPolicy,
      );
      system = prompt;
      runMetadata.replayStats = replayStats;
      runMetadata.recalledTraces = recallCount;
      runMetadata.retrievalPolicy = retrievalPolicy;
    } else {
      // full-cognitive — real CognitiveMemoryManager, optional observer/
      // reflector pipeline depending on replayMode.
      //
      // Resolution priority for K mirrors the base-memory branch:
      //   1. ctx.config.readerTopK  (from --reader-top-k CLI flag)
      //   2. this.opts.recallTopK   (from adapter construction)
      //   3. 10                     (hardcoded fallback)
      const baseRecallTopK =
        ctx.config.readerTopK ?? this.opts.recallTopK ?? 10;

      // Step 19A/B/C diagnostic per-case retriever overrides inspect ground-truth
      // category `c.type` and are strictly disabled by default to prevent accidental
      // label leakage in scored runs unless `allowOracleCategoryRouting: true` is set.
      this.assertOracleCategoryRoutingAllowed(ctx);
      const hasOracleMsOverrides =
        typeof ctx.config.omRetrieverMsKOverride === 'number' ||
        typeof ctx.config.omRetrieverMsBm25Weight === 'number' ||
        typeof ctx.config.omRetrieverMsOverFetchMultiplier === 'number';
      const allowOracleCategoryRouting =
        this.opts.allowOracleCategoryRouting === true ||
        ctx.config.allowOracleCategoryRouting === true;
      const isMsCase =
        hasOracleMsOverrides && allowOracleCategoryRouting && c.type === 'multi-session';
      if (hasOracleMsOverrides && allowOracleCategoryRouting) {
        runMetadata.oracleCategoryRoutingDiagnostic = true;
      }
      const effectiveRecallTopK =
        isMsCase && typeof ctx.config.omRetrieverMsKOverride === 'number'
          ? ctx.config.omRetrieverMsKOverride
          : baseRecallTopK;
      if (isMsCase && typeof ctx.config.omRetrieverMsKOverride === 'number') {
        runMetadata.omRetrieverMsKApplied = ctx.config.omRetrieverMsKOverride;
      }

      // Step 19B: per-case BM25 weight override for MS questions (diagnostic-only).
      const hybridSparseWeightForCase =
        isMsCase && typeof ctx.config.omRetrieverMsBm25Weight === 'number'
          ? ctx.config.omRetrieverMsBm25Weight
          : undefined;
      if (hybridSparseWeightForCase !== undefined) {
        runMetadata.omRetrieverMsBm25Applied = hybridSparseWeightForCase;
      }

      // Step 19C: per-case over-fetch multiplier for MS questions (diagnostic-only).
      const hybridOverFetchForCase =
        isMsCase && typeof ctx.config.omRetrieverMsOverFetchMultiplier === 'number'
          ? ctx.config.omRetrieverMsOverFetchMultiplier
          : undefined;
      if (hybridOverFetchForCase !== undefined) {
        runMetadata.omRetrieverMsOverFetchApplied = hybridOverFetchForCase;
      }

      const out = await runFullCognitiveCase(
        c,
        ctx,
        effectiveRecallTopK,
        'longmemeval-s',
        retrievalPolicy,
        this.opts.embedder,
        this.opts.sessionSummarizer,
        this.opts.sessionSummaryStore,
        ctx.config.sessionRetrievalTopSessions,
        ctx.config.sessionRetrievalChunksPerSession,
        this.opts.hybridRetrievalEnabled,
        this.opts.hydeEnabled,
        this.opts.reader,
        this.opts.factSupersessionEnabled,
        this.opts.splitAmbiguousThreshold,
        this.opts.observerReflectorEnabled,
        this.opts.observerReflectorReplaceEnabled,
        this.opts.factGraphIngestEnabled,
        this.opts.graphActivationEnabled,
        hybridSparseWeightForCase,
        hybridOverFetchForCase,
        retrievalConfigOverride,
        this.opts.allowCharHashFallback,
      );
      system = out.prompt;
      // Step 18 v2 + Step 19 stacked test (NULL at Tier A): the
      // canonical-verbatim wiring added briefly here did not move
      // accuracy on canonical mode. Reverted to keep Phase B v2
      // confirmation exact to the variant that hit 78.4% Phase A.
      // (Step 18 v2's verbatim rule fires only via the OM reader
      // path, gated by routerCategory inside buildOmReaderSystemPrompt.)
      runMetadata.replayStats = out.replayStats;
      runMetadata.recalledTraces = out.recallCount;
      runMetadata.workingMemorySlots = out.workingMemorySlots;
      runMetadata.observationsEmitted = out.observationsEmitted;
      runMetadata.retrievedEvidence = out.retrievedEvidence;
      runMetadata.retrievalPolicy = retrievalPolicy;
      // v2 metric inputs — consumed by scoreCase via attachPerCaseMetrics.
      runMetadata.encodeMsSamples = out.encodeMsSamples;
      runMetadata.peakWorkingMemorySlots = out.peakWorkingMemorySlots;
      runMetadata.retrieveDiagnostics = out.retrieveDiagnostics;
      runMetadata.traceIdToSessionId = out.traceIdToSessionId;
      runMetadata.traceCount = out.traceCount;
      runMetadata.brainBytes = out.brainBytes;
      deliverySelection = out.candidates;
      deliveryRequestItems = out.retrievedEvidence.map(deliveredItemOf);

      // Stage C / Tier 4a: session-level NDCG retrieval post-process
      // (Emergence AI "Simple" recipe). After HybridRetriever returns top-K
      // traces, group by sessionId, compute NDCG per session from trace
      // ranks, pick top-K sessions, expand to ALL turns from haystack.
      // Reader sees full session conversations for the highest-scored
      // sessions rather than scattered top-K chunks.
      if (
        ctx.config.sessionLevelNdcg &&
        out.retrievedEvidence &&
        out.retrievedEvidence.length > 0
      ) {
        const topK = ctx.config.sessionLevelNdcgTopK ?? 3;
        const sessionScores = new Map<string, number>();
        out.retrievedEvidence.forEach((ev, rank) => {
          const sid = ev.sessionId;
          if (!sid) return;
          const ndcgWeight = 1 / Math.log2(rank + 2);
          sessionScores.set(sid, (sessionScores.get(sid) ?? 0) + ndcgWeight);
        });
        const topSessionIds = new Set(
          [...sessionScores.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, topK)
            .map(([sid]) => sid),
        );
        // Expand to full session turns from the case haystack
        const expandedEvidence: Array<{
          id: string;
          content: string;
          sessionId: string;
          retrievalScore: number;
          turns: number[];
        }> = [];
        for (const session of c.haystack) {
          if (!topSessionIds.has(session.sessionId)) continue;
          const kept = [...session.turns.entries()].filter(([, t]) => t.content.trim().length > 0);
          const turns = kept.map(([, t]) => `${t.role}: ${t.content}`).join('\n');
          const dateBracket = session.date ? `[${session.date}]` : '';
          expandedEvidence.push({
            id: session.sessionId,
            content: `${dateBracket} ${turns}`.trim(),
            sessionId: session.sessionId,
            retrievalScore: sessionScores.get(session.sessionId) ?? 0,
            turns: kept.map(([index]) => index),
          });
        }
        // Sort sessions by NDCG score descending
        expandedEvidence.sort(
          (a, b) => (b.retrievalScore ?? 0) - (a.retrievalScore ?? 0),
        );
        if (expandedEvidence.length > 0) {
          runMetadata.retrievedEvidence = expandedEvidence;
          runMetadata.sessionLevelNdcgActive = true;
          runMetadata.sessionLevelNdcgTopSessionIds = [...topSessionIds];
          runMetadata.sessionLevelNdcgExpandedCount = expandedEvidence.length;
          deliveryRequestItems = expandedEvidence.map(deliveredItemOf);
          // Rebuild the reader system prompt with expanded evidence
          system = buildFullCognitivePrompt(c, expandedEvidence, {
            noAbstention: ctx.config.noAbstention,
          });
        }
      }
    }

    let actualOutput: string;
    let tokensIn: number;
    let tokensOut: number;
    let usd: number;

    // Reader-router dispatch (2026-04-28). When `--reader-router <preset>` is
    // active, pick the answer reader per case from `this.opts.readerByTier`
    // based on the predicted question category. Reuses the classifier output
    // already produced by policyRouter / omDynamicRouter / retrievalConfigRouter
    // when any of them ran (zero extra LLM calls). When NO other router fired
    // the classifier (canonical-only run), fall back to a standalone gpt-6-luna
    // few-shot classifier call here — the reader-router still needs the
    // predicted category to dispatch. Falls back to `this.opts.reader` when (a)
    // the router is off, (b) the dispatched tier isn't in the auxiliary pool,
    // or (c) the classifier errored.
    let dispatchedReader: IReader = this.opts.reader;
    if (ctx.config.readerRouter && this.opts.readerByTier) {
      let dispatchCategory: QuestionCategory | null =
        policyRouterDecision?.predictedCategory ??
        routerCategory ??
        // retrievalConfigClassifierCategory is MemoryQueryCategory which is
        // structurally identical to QuestionCategory (same six string-literal
        // members); cast through unknown so the router types align.
        ((retrievalConfigClassifierCategory ?? null) as unknown as
          | QuestionCategory
          | null);
      // Standalone classifier fallback: when no other router ran, fire a
      // fresh classify call so the reader router can dispatch. Cost is a
      // single small-model call per case (default classifier).
      if (!dispatchCategory) {
        const classifierModelName = (ctx.config.omClassifierModel ??
          DEFAULT_SMALL_MODEL) as ReaderModel;
        const classifierReader = createReader(classifierModelName);
        try {
          const result = await classifyQuestion({
            reader: classifierReader,
            question: c.question,
            useFewshotPrompt: Boolean(ctx.config.omClassifierFewshot),
          });
          dispatchCategory = result.category;
          if (result.tokensIn > 0 || result.tokensOut > 0) {
            ctx.costTracker.record({
              category: 'reader',
              model: result.model,
              priceAs: classifierModelName,
              tokensIn: result.tokensIn,
              tokensOut: result.tokensOut,
              tag: `${c.id}:reader-router-classifier`,
            });
          }
        } catch (err) {
          // A refused key, an exhausted quota or another snapshot stops the run; any other classifier error falls back.
          if (setupFaultOf(err)) throw err;
          // Classifier errored: leave dispatchCategory null so the
          // dispatch is bypassed and `this.opts.reader` answers the case.
          // Same fallback posture as policy router on classifier error.
        }
      }
      if (dispatchCategory) {
        try {
          const dispatchedTier = selectReader(
            dispatchCategory,
            ctx.config.readerRouter as ReaderRouterPreset,
          );
          const candidate = this.opts.readerByTier[dispatchedTier];
          if (candidate) {
            dispatchedReader = candidate;
            runMetadata.readerRouter = ctx.config.readerRouter;
            runMetadata.readerRouterDispatched = dispatchedTier;
            runMetadata.readerRouterCategory = dispatchCategory;
          }
        } catch {
          // selectReader throws on unknown preset / category. Fall through
          // to the default reader; the metadata.readerRouter mark stays
          // unset so the run JSON shows the dispatch was bypassed.
        }
      }
    }

    // The delivered-evidence record: the ranked candidates, and the reader's
    // system text as it goes out (under the two-call reader, the text its
    // extract call is built from), with the items it carries.
    if (mode === 'full-cognitive') {
      runMetadata.evidenceDelivery = recordEvidenceDelivery(c, {
        ...(deliverySelection ? { selection: { items: deliverySelection } } : {}),
        request: { items: deliveryRequestItems, text: system },
      });
    }

    const evidenceForTwoCall = runMetadata.retrievedEvidence as
      | Array<{ id: string; content: string }>
      | undefined;
    if (
      ctx.config.twoCallReader &&
      Array.isArray(evidenceForTwoCall) &&
      evidenceForTwoCall.length > 0
    ) {
      // Step 14: Emergence-style two-call read. Extract facts from the
      // already-retrieved evidence (raw content) and answer from the
      // scratchpad only. Cost-tracked per-call so the findings-doc
      // breakdown can attribute spend to extract vs answer.
      const passages: RetrievedPassage[] = evidenceForTwoCall.map((ev, idx) => ({
        id: `P${idx}`,
        content: ev.content,
      }));

      const twoCall = await twoCallRead({
        reader: dispatchedReader,
        query: c.question,
        passages,
        answerMaxTokens: this.opts.maxAnswerTokens ?? 256,
        // Fallback uses the bench's full memory-retrieval system prompt
        // so malformed-JSON cases run identical to pre-Step-14 baseline.
        fallbackSystemPrompt: system,
      });

      const extractUsd = ctx.costTracker.record({
        category: 'reader',
        model: twoCall.extractCost.model,
        priceAs: dispatchedReader.model,
        tokensIn: twoCall.extractCost.tokensIn,
        tokensOut: twoCall.extractCost.tokensOut,
        tag: `${c.id}:extract`,
      });
      const answerUsd = ctx.costTracker.record({
        category: 'reader',
        model: twoCall.answerCost.model,
        priceAs: dispatchedReader.model,
        tokensIn: twoCall.answerCost.tokensIn,
        tokensOut: twoCall.answerCost.tokensOut,
        tag: `${c.id}:answer`,
      });

      actualOutput = twoCall.answer;
      tokensIn = twoCall.extractCost.tokensIn + twoCall.answerCost.tokensIn;
      tokensOut = twoCall.extractCost.tokensOut + twoCall.answerCost.tokensOut;
      usd = extractUsd + answerUsd;

      runMetadata.twoCallFallbackUsed = twoCall.fallbackUsed;
      // --keep-prompts: what the two-call reader was given (its extract and answer prompts are built from these).
      if (ctx.config.keepPrompts) {
        runMetadata.keptPrompt = { system, user: c.question, model: twoCall.answerCost.model, twoCall: true };
      }
      runMetadata.twoCallFactCount = twoCall.scratchpadFacts.length;
    } else {
      const response = await dispatchedReader.invoke({
        system,
        user: c.question,
        maxTokens: this.opts.maxAnswerTokens ?? 256,
        temperature: 0,
      });

      usd = ctx.costTracker.record({
        category: 'reader',
        model: response.model,
        priceAs: dispatchedReader.model,
        tokensIn: response.tokensIn,
        tokensOut: response.tokensOut,
        tag: c.id,
      });
      // --keep-prompts: what the reader saw, and the model that answered.
      if (ctx.config.keepPrompts) runMetadata.keptPrompt = { system, user: c.question, model: response.model };

      actualOutput = response.text;
      tokensIn = response.tokensIn;
      tokensOut = response.tokensOut;
    }

    return {
      caseId: c.id,
      actualOutput,
      latencyMs: Date.now() - start,
      tokensIn,
      tokensOut,
      usd,
      metadata: runMetadata,
    };
  }

  /**
   * The case's own type picks the rubric; `abstention` (set by the loader
   * for an id ending in `_abs`) swaps in the abstention rubric.
   */
  judgeInputFor(c: BenchCase): JudgeRubricInput {
    return {
      caseType: c.type,
      acceptableAnswers: c.acceptableAnswers,
      hints: { abstention: Boolean(c.metadata?.abstention) },
    };
  }

  async scoreCase(c: BenchCase, run: CaseRun, ctx: BenchContext): Promise<CaseResult> {
    const turn = run.metadata?.questionTurn as { outcome?: string } | undefined;
    if (turn?.outcome === 'step_limit') {
      return this.attachPerCaseMetrics(c, run, {
        ...run, score: 0, passed: false,
        scoreMetadata: { judgeModel: ctx.judge.model, rubricVersion: ctx.judge.rubricVersion, reasoning: 'Tool step limit reached.' },
      });
    }
    const judgment = await ctx.cache.memoize(
      'judge',
      () =>
        ctx.judge.judge({
          benchmarkId: this.id,
          caseId: c.id,
          question: c.question,
          actual: run.actualOutput,
          expected: c.expected,
          ...this.judgeInputFor(c),
        }),
      this.id,
      this.version,
      c.id,
      ctx.config.reader,
      ctx.config.memoryMode,
      ctx.config.replayMode,
      ctx.judge.model,
      ctx.judge.rubricVersion,
      run.actualOutput,
      ...(isDatedSnapshot(ctx.judge.model) ? [JUDGE_SNAPSHOT_CHECKED_TAG] : []),
      // An `_abs` case was judged with its type's rubric before the loader
      // read the id: a judgment cached under the earlier key is not reused.
      ...(takesAbsIdCacheTag(this.id, c.id) ? [LONGMEMEVAL_ABS_ID_CACHE_TAG] : []),
    );

    ctx.costTracker.record({
      category: 'judge',
      model: judgment.judgeModel,
      priceAs: ctx.judge.model,
      tokensIn: judgment.tokensIn,
      tokensOut: judgment.tokensOut,
      tag: c.id,
    });

    const baseResult: CaseResult = {
      ...run,
      score: judgment.score,
      passed: judgment.correct,
      scoreMetadata: {
        judgeModel: judgment.judgeModel,
        rubricVersion: judgment.rubricVersion,
        reasoning: judgment.reasoning,
      },
    };

    return this.attachPerCaseMetrics(c, run, baseResult);
  }

  /**
   * Attach v2 metric fields to a scored case result. Returns the
   * input result unchanged for paths that don't produce metrics
   * inputs (e.g. memory-mode=none runs emit no encodeMsSamples).
   */
  private attachPerCaseMetrics(
    c: BenchCase,
    run: CaseRun,
    base: CaseResult,
  ): CaseResult {
    const md = (run.metadata ?? {}) as Record<string, unknown>;
    const retrievedEvidence =
      (md.retrievedEvidence as
        | Array<{
            id?: string;
            sessionId?: string;
            sourceType?: string;
            content?: string;
            snippet?: string;
          }>
        | undefined) ?? [];
    const goldSessionIds =
      (c.metadata?.answerSessionIds as string[] | undefined) ?? [];
    const k = retrievedEvidence.length > 0 ? retrievedEvidence.length : 10;

    // The GMI driver records recall in `memoryRecall` by memory id, not as
    // retrieved sessions: an empty evidence list there would score as a
    // retrieval miss, so a driver case gets no retrieval score at all.
    const retrievalMetrics =
      md.driver === 'gmi' || md.driver === 'agent' || md.driver === 'souled'
        ? null
        : computeRetrievalMetrics({
            goldSessionIds,
            retrievedSessionIds: retrievedEvidence.map((e) => e.sessionId),
            k,
          });

    const encodeMsSamples = (md.encodeMsSamples as number[] | undefined) ?? [];
    const diagnostics = md.retrieveDiagnostics as
      | import('@framers/agentos').CognitiveRetrievalResult['diagnostics']
      | undefined;
    const replayDurationMs =
      (md.replayStats as { durationMs?: number } | undefined)?.durationMs ?? 0;

    const encodeMsMean =
      encodeMsSamples.length === 0
        ? 0
        : encodeMsSamples.reduce((s, v) => s + v, 0) / encodeMsSamples.length;

    const latencyBreakdown = diagnostics
      ? {
          encodeMs: encodeMsMean,
          retrieveMs: diagnostics.totalTimeMs ?? 0,
          vectorSearchMs: diagnostics.vectorSearchTimeMs ?? 0,
          scoringMs: diagnostics.scoringTimeMs ?? 0,
          replayMs: replayDurationMs,
        }
      : undefined;

    const peakSlots = (md.peakWorkingMemorySlots as number | undefined) ?? 0;
    const encodeCalls = (md.observationsEmitted as number | undefined) ?? 0;
    const traceCount = (md.traceCount as number | undefined) ?? 0;
    const brainBytes = (md.brainBytes as number | undefined) ?? 0;

    const memoryFootprint: MemoryFootprint | undefined =
      md.brainBytes !== undefined
        ? {
            brainBytes,
            traceCount,
            peakWorkingMemorySlots: peakSlots,
            encodeCalls,
          }
        : undefined;

    // Step 9 Phase 1a: per-stage retrieval metrics. When the hybrid
    // retriever ran, diagnostics.stageIds carries per-stage trace IDs.
    // Translate via md.traceIdToSessionId into the session-ID space the
    // gold set lives in, then compute Recall@K / NDCG@K / MRR per stage.
    // A trace with no session (a reflection, a synthetic fact) keeps its
    // slot as `undefined`, so the hits behind it keep their ranks. A stage
    // the diagnostics leave out stays out: it did not run, while an empty
    // list the retriever emitted is read by computeRetrievalStageMetrics.
    // Per-case scores here changed with LONGMEMEVAL_CASE_SCORES_TAG
    // (core/BenchmarkRunner.ts), which keys the cached case results.
    let retrievalStageMetrics: RetrievalStageMetrics | null = null;
    const stageIdsDiag = diagnostics?.stageIds;
    const traceToSession =
      (md.traceIdToSessionId as Record<string, string> | undefined) ?? {};
    if (stageIdsDiag && goldSessionIds.length > 0) {
      const toSessionIds = (ids: readonly string[] | undefined): Array<string | undefined> | undefined =>
        ids?.map((id) => {
          const session = traceToSession[id];
          return typeof session === 'string' ? session : undefined;
        });
      const ranked: StageRankedIds = {};
      for (const stage of STAGE_NAMES) {
        const ids = toSessionIds(stageIdsDiag[stage]);
        if (ids) ranked[stage] = ids;
      }
      retrievalStageMetrics = computeRetrievalStageMetrics(
        ranked,
        new Set(goldSessionIds),
        k,
      );
    }

    // Step 9 Phase 1b: answer-overlap pass. Shingle-match the reader's
    // answer, the question's shingles left out, against each retrieved
    // trace and record the max-overlap match (null if no shingles
    // overlap). Aggregated into BenchResult.answerOverlapOrigin by the
    // runner so we can see whether fact-graph synthetic traces are the
    // ones the answer's wording follows on Step 9 vs the raw chunks that
    // already contained the value. What the reader was given is
    // `metadata.evidenceDelivery`.
    let answerOverlap: CaseResult['answerOverlap'] = undefined;
    if (retrievedEvidence.length > 0) {
      const traces: EvidenceTrace[] = retrievedEvidence
        .filter((e): e is typeof e & { id: string } => typeof e.id === 'string')
        .map((e) => ({
          id: e.id,
          content: e.content ?? e.snippet ?? '',
          sourceType: e.sourceType ?? 'raw_chunk',
        }));
      const answer = run.actualOutput ?? '';
      answerOverlap = computeAnswerOverlap(answer, traces, 3, { question: c.question });
    }

    return {
      ...base,
      retrievalMetrics,
      retrievalStageMetrics,
      latencyBreakdown,
      memoryFootprint,
      goldSessionIds,
      answerOverlap,
    };
  }

  aggregate(results: CaseResult[], ctx: BenchContext): BenchResult {
    const scores = results.map((r) => r.score);
    const latencies = results.map((r) => r.latencyMs).sort((a, b) => a - b);
    const passed = results.filter((r) => r.passed).length;
    const avgScore = scores.reduce((s, v) => s + v, 0) / Math.max(1, scores.length);

    const byType: BenchResult['byType'] = {};
    const groups = new Map<string, { n: number; passed: number; score: number }>();
    for (const r of results) {
      const caseType = ((r.metadata as Record<string, unknown> | undefined)?.caseType as string) ?? 'unknown';
      const g = groups.get(caseType) ?? { n: 0, passed: 0, score: 0 };
      g.n += 1;
      if (r.passed) g.passed += 1;
      g.score += r.score;
      groups.set(caseType, g);
    }
    for (const [type, g] of groups) {
      byType[type] = {
        n: g.n,
        accuracy: g.passed / g.n,
        avgScore: g.score / g.n,
      };
    }

    // --- v2 aggregate metrics ---

    const scoredWithGold = results.filter(
      (r) => r.retrievalMetrics !== null && r.retrievalMetrics !== undefined,
    );
    const aggregateRetrievalMetrics =
      scoredWithGold.length === 0
        ? undefined
        : {
            meanRecallAtK: mean(scoredWithGold.map((r) => r.retrievalMetrics!.recallAtK)),
            meanPrecisionAtK: mean(scoredWithGold.map((r) => r.retrievalMetrics!.precisionAtK)),
            meanNdcgAtK: mean(scoredWithGold.map((r) => r.retrievalMetrics!.ndcgAtK)),
            meanMrr: mean(scoredWithGold.map((r) => r.retrievalMetrics!.mrr)),
            k: scoredWithGold[0]!.retrievalMetrics!.k,
            sampleSize: scoredWithGold.length,
          };

    // Step 9 Phase 1a: mean per-stage retrieval metrics across cases
    // that carried a retrievalStageMetrics (hybrid-retrieval path only).
    const stageScored = results.filter(
      (r): r is CaseResult & { retrievalStageMetrics: RetrievalStageMetrics } =>
        r.retrievalStageMetrics != null,
    );
    // Each stage's mean counts only the cases in which it ran: a stage
    // that did not run on a case (`null`, an empty list such as no
    // reranker) is left out, never averaged in as 0.
    const aggregateStageMetrics: RetrievalStageMeans | undefined =
      stageScored.length === 0
        ? undefined
        : STAGE_NAMES.reduce(
            (acc, stage) => {
              const samples = stageScored
                .map((r) => r.retrievalStageMetrics[stage])
                .filter((m): m is StageMetric => m != null);
              acc[stage] =
                samples.length === 0
                  ? null
                  : {
                      recallAtK: mean(samples.map((s) => s.recallAtK)),
                      precisionAtK: mean(samples.map((s) => s.precisionAtK)),
                      ndcgAtK: mean(samples.map((s) => s.ndcgAtK)),
                      mrr: mean(samples.map((s) => s.mrr)),
                      k: samples[0]!.k,
                      cases: samples.length,
                    };
              return acc;
            },
            {} as RetrievalStageMeans,
          );

    // Flatten per-case latency samples into per-op arrays. encodeMs is a
    // per-case MEAN (one entry per case, not per encode), so the aggregate
    // is mean-of-means — good enough for the leaderboard pitch.
    const encodeMsAll = results
      .map((r) => r.latencyBreakdown?.encodeMs ?? 0)
      .filter((v) => v > 0);
    const retrieveMsAll = results
      .map((r) => r.latencyBreakdown?.retrieveMs ?? 0)
      .filter((v) => v > 0);
    const vectorSearchMsAll = results
      .map((r) => r.latencyBreakdown?.vectorSearchMs ?? 0)
      .filter((v) => v > 0);
    const scoringMsAll = results
      .map((r) => r.latencyBreakdown?.scoringMs ?? 0)
      .filter((v) => v > 0);
    const replayMsAll = results
      .map((r) => r.latencyBreakdown?.replayMs ?? 0)
      .filter((v) => v > 0);

    const aggregateLatencyBreakdown =
      results.some((r) => r.latencyBreakdown !== undefined)
        ? computeLatencyBreakdown({
            encodeMs: encodeMsAll,
            retrieveMs: retrieveMsAll,
            vectorSearchMs: vectorSearchMsAll,
            scoringMs: scoringMsAll,
            replayMs: replayMsAll,
          })
        : undefined;

    const stratifiedAccuracy = computeStratifiedAccuracy(
      results,
      this.opts.variant === 's' ? LONGMEMEVAL_S_PRIORS : {},
    );

    const footprintSamples = results
      .map((r) => r.memoryFootprint)
      .filter((fp): fp is MemoryFootprint => fp !== undefined);
    const brainBytesSorted = footprintSamples
      .map((fp) => fp.brainBytes)
      .filter((v) => v > 0)
      .sort((a, b) => a - b);
    const aggregateMemoryFootprint =
      footprintSamples.length === 0
        ? undefined
        : {
            meanBrainBytes: mean(brainBytesSorted),
            p95BrainBytes: percentile(brainBytesSorted, 95),
            meanTraceCount: mean(footprintSamples.map((fp) => fp.traceCount)),
            maxPeakWorkingMemorySlots: Math.max(
              0,
              ...footprintSamples.map((fp) => fp.peakWorkingMemorySlots),
            ),
            totalEncodeCalls: footprintSamples.reduce((s, fp) => s + fp.encodeCalls, 0),
          };

    const tokensPerCorrect = computeTokenEfficiency(ctx.costTracker, passed);

    // Step 18: per-stage token retention. Pure aggregation over case
    // metadata (omFinalLog, retrievedEvidence, expected, type/caseType).
    // Reuses the bench's bootstrap-resamples + seed for CI consistency
    // with accuracyCI / weightedAccuracyCI.
    const tokenRetention = computeTokenRetention({
      cases: results,
      bootstrapResamples: ctx.config.bootstrapResamples ?? 10_000,
      seed: ctx.config.seed ?? 42,
    });

    // Tier 3 policy router stats. Populated only when any case has a
    // policyRouterDecision in metadata (i.e., policyRouter was enabled
    // during runCase). Oracle counterfactual uses the same preset's
    // routing table as the decision to answer: "what if the classifier
    // had been perfect?"
    const anyPolicyDecisions = results.some(
      (c) => (c.metadata as Record<string, unknown> | undefined)?.policyRouterDecision,
    );
    let policyRouterStats: PolicyRouterStats | undefined;
    if (anyPolicyDecisions) {
      const presetName = ctx.config.policyRouterPreset ?? 'maximize-accuracy';
      const oracleTable = PRESET_TABLES[presetName].defaultMapping;
      const stats = computePolicyRouterStats({
        cases: results,
        backendCosts: DEFAULT_BACKEND_COSTS,
        oracleTable,
      });
      if (stats) policyRouterStats = stats;
    }

    return {
      benchmarkId: this.id,
      benchmarkVersion: this.version,
      config: ctx.config,
      totalCases: results.length,
      passedCases: passed,
      accuracy: passed / Math.max(1, results.length),
      avgScore,
      scoreStdDev: stdDev(scores),
      byType,
      avgLatencyMs: latencies.reduce((s, v) => s + v, 0) / Math.max(1, latencies.length),
      p50LatencyMs: percentile(latencies, 50),
      p95LatencyMs: percentile(latencies, 95),
      totalReaderTokens: ctx.costTracker.byCategory.reader.totalTokensIn + ctx.costTracker.byCategory.reader.totalTokensOut,
      totalUsd: ctx.costTracker.totals.totalUsd,
      costPerCorrect: passed > 0 ? ctx.costTracker.totals.totalUsd / passed : 0,
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      retrievalMetrics: aggregateRetrievalMetrics,
      retrievalStageMetrics: aggregateStageMetrics,
      latencyBreakdown: aggregateLatencyBreakdown,
      stratifiedAccuracy,
      memoryFootprint: aggregateMemoryFootprint,
      tokensPerCorrect,
      tokenRetention,
      policyRouterStats,
      cases: results,
    };
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** A retrieved evidence entry as a delivered item: its session and turns, when known (its text is in the prompt). */
function deliveredItemOf(ev: { sessionId?: string; turns?: number[] }): DeliveredItem {
  return {
    ...(ev.sessionId !== undefined ? { sessionId: ev.sessionId } : {}),
    ...(ev.turns ? { turns: ev.turns } : {}),
  };
}

function buildNoMemorySystemPrompt(
  c: BenchCase,
  options?: { noAbstention?: boolean },
): string {
  const haystack = c.haystack.length > 0 ? buildHaystackContext(c.haystack) : '';
  const abstentionLine = options?.noAbstention
    ? 'Be concise. Every question has an answer in the conversation history — commit to your best-effort answer and never say "I don\'t know".'
    : 'Be concise. If you cannot find the answer in the history, say "I don\'t know".';
  const header = [
    'You are being evaluated on long-term conversation memory.',
    'Answer the question based on the conversation history below.',
    abstentionLine,
  ].join(' ');
  const dateHeader = c.questionDate ? `\n\n[Question asked on ${c.questionDate}]` : '';
  return `${header}${dateHeader}\n\n--- Conversation History ---\n${haystack}\n--- End History ---`;
}

interface BaseMemoryCaseOutput {
  prompt: string;
  replayStats: { sessionsReplayed: number; turnsReplayed: number; durationMs: number };
  recallCount: number;
}

/**
 * Run one case through the base-memory path:
 *  1. Open a fresh SQLite-backed {@link Memory} under ctx.scratchDir.
 *  2. Replay the haystack via `Memory.remember` (one trace per session).
 *  3. Recall the top-K relevant traces for the question.
 *  4. Build the reader system prompt from the recalled traces.
 *  5. Close the Memory and delete its SQLite file (best-effort).
 *
 * No embedding function is wired in this adapter — recall falls back to
 * Memory's FTS5 path, which is sufficient for a functional end-to-end
 * pipeline. Real benchmark sweeps should pair this adapter with an
 * embedder via a subclass or config extension before publishing numbers.
 */
async function runBaseMemoryCase(
  c: BenchCase,
  ctx: BenchContext,
  recallTopK: number,
  retrievalPolicy: MemoryRetrievalPolicy,
): Promise<BaseMemoryCaseOutput> {
  const brainPath = path.join(
    ctx.scratchDir,
    `bench-${c.id.replace(/[^a-zA-Z0-9-_]/g, '_')}.sqlite`,
  );
  const mem = await Memory.createSqlite({ path: brainPath, selfImprove: false });
  try {
    const replayStats = await replayViaIngest(c.haystack, mem);
    const recalled = await mem.recall(c.question, {
      limit: recallTopK,
      policy: retrievalPolicy,
    });
    return {
      prompt: buildBaseMemoryPrompt(c, recalled, {
        noAbstention: ctx.config.noAbstention,
      }),
      replayStats: {
        sessionsReplayed: replayStats.sessionsReplayed,
        turnsReplayed: replayStats.turnsReplayed,
        durationMs: replayStats.durationMs,
      },
      recallCount: recalled.length,
    };
  } finally {
    await mem.close().catch(() => {});
    await fs.rm(brainPath, { force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Full-cognitive path
// ---------------------------------------------------------------------------

interface FullCognitiveOutput {
  prompt: string;
  replayStats: { sessionsReplayed: number; turnsReplayed: number; durationMs: number };
  recallCount: number;
  workingMemorySlots: number;
  observationsEmitted: number;
  /** Compact audit trail of what memory returned for the question. */
  retrievedEvidence: Array<{
    id: string;
    score: number;
    snippet: string;
    /**
     * Source session ID parsed off the `bench-session:` tag on the
     * retrieved trace. Undefined when the retrieved trace carries no
     * bench-session tag.
     */
    sessionId?: string;
    /**
     * Step 9: provenance of this retrieved trace ('raw_chunk',
     * 'fact_graph', 'reflection', etc.) — used by attachPerCaseMetrics
     * to bucket `answerOverlap.sourceType` via shingle overlap against
     * the reader's answer.
     */
    sourceType?: string;
    /**
     * Step 9: full trace content (not just snippet) — needed for
     * accurate shingle matching in computeEvidenceProvenance. The
     * snippet is still emitted for audit/CSV export.
     */
    content?: string;
    /**
     * The indexes, in its session's turns, of the dataset turns the trace
     * holds. Undefined for a trace the replay did not encode from turns.
     */
    turns?: number[];
  }>;
  /**
   * Every candidate the retrieval ranked, in rank order, before the score
   * floor and the reader-K cut: the delivered-evidence record's selection
   * stage. Not kept in the case's metadata.
   */
  candidates: DeliveredItem[];
  /** Per-call encode wall time (ms). One entry per successful encode. */
  encodeMsSamples: number[];
  /** Max working-memory slot count sampled during replay. */
  peakWorkingMemorySlots: number;
  /**
   * Retrieval diagnostics emitted by CognitiveMemoryManager.retrieve;
   * used by downstream metric helpers (computeLatencyBreakdown) for
   * per-case vectorSearchMs / scoringMs / totalTimeMs attribution.
   */
  retrieveDiagnostics: import('@framers/agentos').CognitiveRetrievalResult['diagnostics'];
  /**
   * Trace ID → session ID mapping built during replay. Used by
   * `attachPerCaseMetrics` to translate `HybridRetriever.diagnostics.stageIds`
   * (trace IDs) into the session-ID space `CaseResult.goldSessionIds` uses,
   * so Step 9's stage-level retrieval metrics can score against gold.
   * Serialized as a plain object for metadata round-tripping.
   */
  traceIdToSessionId: Record<string, string>;
  /**
   * Post-replay trace count in the manager's in-memory cache. Captured
   * before cleanup via the agentos public `getTraceCount()`.
   */
  traceCount: number;
  /**
   * SQLite brain file path — used by memory-footprint probes to
   * measure bytes-on-disk before the file is deleted on case close.
   */
  brainPath: string;
  /**
   * Brain file size in bytes, measured before `close()` deletes the
   * file. Zero when the brain was never materialised.
   */
  brainBytes: number;
}

/**
 * Run one case through the full-cognitive path:
 *   1. Open a scratch `CognitiveMemoryManager` (SQLite brain +
 *      SqlKnowledgeGraph + InMemoryVectorStore + CharHashEmbedder).
 *   2. Replay the haystack. `observe` drives per-turn
 *      {@link CognitiveMemoryManager.observe} (exercises the observer /
 *      reflector / working-memory pipeline). `ingest` drives the more
 *      direct `encode` path, session by session.
 *   3. `retrieve(question, topK)` for the reader context.
 *   4. Build the system prompt from the retrieved traces.
 *   5. Close the manager, delete the brain file.
 *
 * The CharHashEmbedder is deterministic lexical (not semantic). Real
 * benchmark sweeps should inject an API-backed embedder via a subclass
 * override or a direct `createCognitiveManager({ embedder })` wrapper.
 *
 * Exported so Locomo (and future adapters) can reuse the same path.
 */
export async function runFullCognitiveCase(
  c: BenchCase,
  ctx: BenchContext,
  recallTopK: number,
  adapterId: string,
  retrievalPolicy: MemoryRetrievalPolicy,
  embedder?: IEmbeddingManager,
  sessionSummarizer?: SessionSummarizer,
  sessionSummaryStore?: import('@framers/agentos/memory').SessionSummaryStore,
  sessionRetrievalTopSessions?: number,
  sessionRetrievalChunksPerSession?: number,
  hybridRetrievalEnabled?: boolean,
  hydeEnabled?: boolean,
  hydeReader?: IReader,
  factSupersessionEnabled?: boolean,
  splitAmbiguousThreshold?: number,
  observerReflectorEnabled?: boolean,
  observerReflectorReplaceEnabled?: boolean,
  factGraphIngestEnabled?: boolean,
  graphActivationEnabled?: boolean,
  // Step 19B/C: per-case retriever overrides for the HybridRetriever
  // pipeline. Applied at the `hybridRetriever.retrieve()` call site
  // when set. Caller (runCase) decides whether to populate these based
  // on the v10 router category. HybridRetriever already supports these
  // as per-call options; bench just plumbs them through.
  hybridSparseWeightOverride?: number,
  hybridOverFetchMultiplierOverride?: number,
  // RetrievalConfigRouter (2026-04-26 v2): per-case override of the
  // run-level retrieval flags. When the caller supplies this, it
  // supersedes the function-level `hydeEnabled` / `recallTopK` args
  // and the `ctx.config.rerank.candidateMultiplier` config read.
  // Calibrated source: M_TUNED_PER_CATEGORY_TABLE in agentos
  // memory-router. Three flags fully describe a retrieval-config
  // variant; missing fields fall back to the run-level values.
  retrievalConfigOverride?: {
    hyde?: boolean;
    readerTopK?: number;
    rerankCandidateMultiplier?: number;
  },
  allowCharHashFallback?: boolean,
): Promise<FullCognitiveOutput> {
  // Apply the RetrievalConfigRouter per-case overrides BEFORE any
  // downstream code reads the flags. This lets the rest of the
  // function continue to read `hydeEnabled` / `recallTopK` as locals
  // — the override is invisible past this point.
  if (retrievalConfigOverride) {
    if (retrievalConfigOverride.hyde !== undefined) {
      hydeEnabled = retrievalConfigOverride.hyde;
    }
    if (typeof retrievalConfigOverride.readerTopK === 'number') {
      recallTopK = retrievalConfigOverride.readerTopK;
    }
  }
  // Step 3 mutex: combined hybrid + session-level retrieval is Step 7
  // territory; MVP rejects the combination explicitly.
  if (hybridRetrievalEnabled && sessionSummaryStore) {
    throw new Error(
      '--hybrid-retrieval and --session-retrieval are mutually exclusive in Step 3 MVP.',
    );
  }

  const brainPath = path.join(
    ctx.scratchDir,
    `${adapterId}-cog-${c.id.replace(/[^a-zA-Z0-9-_]/g, '_')}.sqlite`,
  );
  // Resolve reranker config. `apiKey` precedence: RunConfig override →
  // COHERE_API_KEY env. `--rerank local` runs in-process / worker-pooled
  // ONNX MiniLM-L6 at $0 API cost without any COHERE_API_KEY.
  const rerankRequest = ctx.config.rerank;
  const isLocalRerank = rerankRequest?.provider === 'local';
  const rerankApiKey =
    rerankRequest?.provider === 'cohere'
      ? rerankRequest.apiKey ?? process.env.COHERE_API_KEY ?? ''
      : '';
  if (rerankRequest?.provider === 'cohere' && !rerankApiKey) {
    // eslint-disable-next-line no-console
    console.warn(
      '[longmemeval] rerank requested but no Cohere API key resolved. ' +
        'Set COHERE_API_KEY or pass --rerank-api-key. Falling back to cognitive-only scoring.',
    );
  }

  const trackedEmbedder: IEmbeddingManager | undefined = embedder
    ? wrapCostTrackedEmbedder(embedder, ctx, c.id)
    : undefined;

  // Step-4: HyDE invoker. Reuses the main reader to keep the CLI
  // surface tiny and cost tracked through the existing CostTracker.
  // Low-temp, short-token budget keeps per-call cost under $0.0003.
  let hydeLlmInvoker:
    | ((systemPrompt: string, userPrompt: string) => Promise<string>)
    | undefined;
  if (hydeEnabled && hydeReader) {
    hydeLlmInvoker = async (systemPrompt: string, userPrompt: string) => {
      const resp = await hydeReader.invoke({
        system: systemPrompt,
        user: userPrompt,
        maxTokens: 150,
        temperature: 0.3,
      });
      ctx.costTracker.record({
        category: 'reader',
        model: resp.model,
        tokensIn: resp.tokensIn,
        tokensOut: resp.tokensOut,
        tag: `hyde:${c.id}`,
      });
      return resp.text;
    };
  }

  // Step-7 (Tier 2): Observer/Reflector invoker. Uses gpt-6-luna
  // (not the main reader) — summarization doesn't need the reader's
  // quality, and Mastra's OM uses gpt-5-mini too. Cost-tracked per
  // case via the bench's CostTracker.
  let observerReflectorLlmInvoker:
    | ((systemPrompt: string, userPrompt: string) => Promise<string>)
    | undefined;
  if (observerReflectorEnabled) {
    const observerReader = createReader(DEFAULT_SMALL_MODEL);
    observerReflectorLlmInvoker = async (systemPrompt: string, userPrompt: string) => {
      const resp = await observerReader.invoke({
        system: systemPrompt,
        user: userPrompt,
        maxTokens: 2000,
        temperature: 0.3,
      });
      ctx.costTracker.record({
        category: 'reader',
        model: resp.model,
        tokensIn: resp.tokensIn,
        tokensOut: resp.tokensOut,
        tag: `observer-reflector:${c.id}`,
      });
      return resp.text;
    };
  }

  // Step-9 (Tier 3): fact-graph extractor invoker. Mirrors the
  // observer-reflector pattern — gpt-6-luna, cost-tracked per case.
  // The handle's FactExtractor + FactStore fields are populated when
  // this is set (see createCognitiveManager Task 14).
  let factExtractorLlmInvoker:
    | ((systemPrompt: string, userPrompt: string) => Promise<string>)
    | undefined;
  if (factGraphIngestEnabled) {
    const extractorReader = createReader(DEFAULT_SMALL_MODEL);
    factExtractorLlmInvoker = async (systemPrompt: string, userPrompt: string) => {
      const resp = await extractorReader.invoke({
        system: systemPrompt,
        user: userPrompt,
        maxTokens: 1024,
        temperature: 0,
      });
      ctx.costTracker.record({
        category: 'reader',
        model: resp.model,
        tokensIn: resp.tokensIn,
        tokensOut: resp.tokensOut,
        tag: `fact-graph-ingest:${c.id}`,
      });
      return resp.text;
    };
  }

  // Stage E: typed-network observer config. When --typed-network is
  // set, instantiate the LLM invoker (gpt-6-luna, same cost-tracking
  // pattern as fact-graph) so the createCognitiveManager factory can
  // wire up the typed-network observer + store.
  let typedNetworkConfig:
    | { variant: 'minimal' | 'full' | 'production'; llmInvoker: (systemPrompt: string, userPrompt: string) => Promise<string> }
    | undefined;
  const typedNetworkVariant = ctx.config.typedNetwork;
  if (typedNetworkVariant) {
    const observerReader = createReader(DEFAULT_SMALL_MODEL);
    let observerCallCounter = 0;
    const llmInvoker = async (systemPrompt: string, userPrompt: string) => {
      const callId = ++observerCallCounter;
      const t0 = Date.now();
      // Verbose stderr trace gated on AGENTOS_BENCH_TRACE_STAGE_E so it's
      // only emitted when explicitly debugging Stage E hangs. Each line is
      // a single LLM round-trip with elapsed-ms; the final case's last
      // logged START with no matching DONE localizes the hung call.
      if (process.env.AGENTOS_BENCH_TRACE_STAGE_E) {
        process.stderr.write(`[stage-e-trace] case=${c.id} obs#${callId} START sys-len=${systemPrompt.length} user-len=${userPrompt.length}\n`);
      }
      try {
        const resp = await observerReader.invoke({
          system: systemPrompt,
          user: userPrompt,
          maxTokens: 4096,
          temperature: 0,
        });
        ctx.costTracker.record({
          category: 'reader',
          model: resp.model,
          tokensIn: resp.tokensIn,
          tokensOut: resp.tokensOut,
          tag: `typed-network-observer:${c.id}`,
        });
        if (process.env.AGENTOS_BENCH_TRACE_STAGE_E) {
          process.stderr.write(`[stage-e-trace] case=${c.id} obs#${callId} DONE elapsed=${Date.now() - t0}ms tokensOut=${resp.tokensOut}\n`);
        }
        return resp.text;
      } catch (err) {
        if (process.env.AGENTOS_BENCH_TRACE_STAGE_E) {
          process.stderr.write(`[stage-e-trace] case=${c.id} obs#${callId} ERROR elapsed=${Date.now() - t0}ms err=${err instanceof Error ? err.message : String(err)}\n`);
        }
        throw err;
      }
    };
    typedNetworkConfig = { variant: typedNetworkVariant, llmInvoker };
  }

  if (process.env.AGENTOS_BENCH_TRACE_STAGE_E) {
    process.stderr.write(`[stage-e-trace] case=${c.id} STAGE=createCognitiveManager-START\n`);
  }
  const memModDynamic = (await import(
    '@framers/agentos/memory'
  )) as unknown as Record<string, unknown>;
  const HybridCtorDynamic = memModDynamic.HybridRetriever as
    | (typeof import('@framers/agentos/memory').HybridRetriever & {
        createTiered?: (
          cfg: Record<string, unknown>,
        ) => import('@framers/agentos/memory').HybridRetriever;
      })
    | undefined;
  const supportsNeighborRuntime =
    typeof memModDynamic.expandExchangeNeighbors === 'function' ||
    typeof memModDynamic.expandNeighborTraces === 'function';
  if (ctx.config.neighborWindow === 1 && !supportsNeighborRuntime) {
    throw new Error(
      '--neighbor-window 1 requires @framers/agentos >= 0.27.3 with expandExchangeNeighbors support',
    );
  }
  const effectiveNeighborWindow: 0 | 1 =
    ctx.config.neighborWindow !== undefined
      ? ctx.config.neighborWindow
      : supportsNeighborRuntime
        ? 1
        : 0;

  const rerankActive = Boolean(
    rerankRequest && (isLocalRerank || Boolean(rerankApiKey)),
  );
  const baseCandidateMultiplier = rerankRequest?.candidateMultiplier ?? 3;
  const overrideCandidateMultiplier =
    retrievalConfigOverride?.rerankCandidateMultiplier;
  const candidateMultiplier = rerankActive
    ? Math.max(
        1,
        typeof overrideCandidateMultiplier === 'number'
          ? overrideCandidateMultiplier
          : baseCandidateMultiplier,
      )
    : 1;
  const retrievalTopK = Math.max(recallTopK, recallTopK * candidateMultiplier);

  const canUseTieredLocalHybrid = Boolean(
    hybridRetrievalEnabled &&
      isLocalRerank &&
      typeof HybridCtorDynamic?.createTiered === 'function' &&
      !hydeEnabled &&
      !factGraphIngestEnabled &&
      (!splitAmbiguousThreshold || splitAmbiguousThreshold <= 0),
  );
  const sharedRecall = canUseTieredLocalHybrid
    ? await getOrCreateSharedRecallReranker({
        model: rerankRequest?.model,
        maxCandidates: Math.max(24, retrievalTopK),
        concurrency: ctx.config.concurrency,
        memModuleOverride: undefined,
      })
    : null;
  const useTieredLocalHybrid = Boolean(canUseTieredLocalHybrid && sharedRecall);

  const handle = await createCognitiveManager({
    brainPath,
    embedder: trackedEmbedder,
    allowCharHashFallback,
    disableMechanism: ctx.config.ablateMechanism,
    reranker:
      rerankRequest?.provider === 'cohere' && rerankApiKey
        ? {
            provider: 'cohere',
            apiKey: rerankApiKey,
            model: (rerankRequest.model as
              | 'rerank-v3.5'
              | 'rerank-v4.0-pro'
              | 'rerank-v4.0-fast'
              | undefined) ?? 'rerank-v3.5',
          }
        : isLocalRerank
          ? {
              provider: 'local',
              model: rerankRequest.model,
              managedByTieredHybrid: useTieredLocalHybrid,
            }
          : undefined,
    hydeLlmInvoker,
    observerReflectorLlmInvoker,
    factExtractorLlmInvoker,
    enableGraphActivation: graphActivationEnabled,
    typedNetwork: typedNetworkConfig,
  });
  try {
    // Step 3: construct per-case HybridRetriever if enabled. When
    // `--rerank local` runs against `@framers/agentos >= 0.27.1` / `0.28.0`,
    // prefer `HybridRetriever.createTiered` with a process-shared pooled
    // `RecallReranker` (`2x1` ONNX worker pool on 0.28.0+); on `0.21.9`,
    // fall back to `new HybridRetriever({ rerankerService })`.
    let hybridRetriever:
      | import('@framers/agentos/memory').HybridRetriever
      | undefined;
    if (hybridRetrievalEnabled) {
      const { HybridRetriever } = await import('@framers/agentos/memory');
      if (useTieredLocalHybrid && HybridCtorDynamic?.createTiered && sharedRecall) {
        hybridRetriever = HybridCtorDynamic.createTiered({
          memoryStore: handle.manager.getStore(),
          hydrateSparseOnly: true,
          localRerank: sharedRecall.reranker,
          localRerankMode: 'always',
          escalation: {
            mode: 'never',
            maxRerankCandidates: Math.max(24, retrievalTopK),
            localRerankTimeoutMs: 20_000,
          },
          rerankBlendBase: 'rrf-normalized',
        });
      } else {
        hybridRetriever = new HybridRetriever({
          memoryStore: handle.manager.getStore(),
          rerankerService: handle.manager.getRerankerService?.() ?? undefined,
          hydeRetriever:
            hydeEnabled
              ? handle.manager.getHydeRetriever?.() ?? undefined
              : undefined,
          splitAmbiguousThreshold,
          // Step 9: thread the per-case FactStore into the retriever so
          // synthetic fact-graph traces get prepended to the merged pool
          // before rerank. Falls back to undefined when fact-graph ingest
          // is disabled (handle.factStore is undefined in that case).
          factStore: handle.factStore,
        });
      }
    }

    if (process.env.AGENTOS_BENCH_TRACE_STAGE_E) {
      process.stderr.write(`[stage-e-trace] case=${c.id} STAGE=createCognitiveManager-DONE; replayForCognitive-START sessions=${c.haystack.length}\n`);
    }

    // Isolate SessionSummaryStore per case via a dedicated per-case vector store
    // while keeping `scopeId: 'bench'` so SessionRetriever Stage 2 matches raw chunks.
    const caseSummaryScopeId = 'bench';
    let perCaseSummaryVectorStore:
      | { shutdown?: () => Promise<void> }
      | undefined;
    let isolatedSessionSummaryStore = sessionSummaryStore;
    if (sessionSummaryStore && trackedEmbedder) {
      const [{ InMemoryVectorStore }, { SessionSummaryStore }] = await Promise.all([
        import('@framers/agentos/cognition/rag'),
        import('@framers/agentos/memory'),
      ]);
      const dimRaw = await Promise.resolve(
        trackedEmbedder.getEmbeddingDimension?.(),
      ).catch(() => 1536);
      const summaryDim =
        typeof dimRaw === 'number' && Number.isInteger(dimRaw) && dimRaw > 0
          ? dimRaw
          : 1536;
      const caseVecStore = new InMemoryVectorStore();
      await caseVecStore.initialize({
        id: `bench-session-summaries-${c.id.replace(/[^a-zA-Z0-9-_]/g, '_')}`,
        type: 'in_memory',
        defaultEmbeddingDimension: summaryDim,
        similarityMetric: 'cosine',
      } as import('@framers/agentos/core/vector-store/IVectorStore').VectorStoreProviderConfig);
      perCaseSummaryVectorStore = caseVecStore as unknown as {
        shutdown?: () => Promise<void>;
      };
      isolatedSessionSummaryStore = new SessionSummaryStore({
        vectorStore: caseVecStore,
        embeddingManager: trackedEmbedder,
      });
    }

    try {
    const replayStats = await replayForCognitive(
      c,
      handle,
      ctx.config.replayMode,
      sessionSummarizer,
      isolatedSessionSummaryStore,
      hybridRetriever?.bm25,
      observerReflectorEnabled,
      observerReflectorReplaceEnabled,
      factGraphIngestEnabled,
      graphActivationEnabled,
      {
        neighborWindow: ctx.config.neighborWindow,
        temporalHeaders: ctx.config.temporalHeaders,
        memMod: memModDynamic,
      },
      caseSummaryScopeId,
    );

    if (process.env.AGENTOS_BENCH_TRACE_STAGE_E) {
      process.stderr.write(`[stage-e-trace] case=${c.id} STAGE=replayForCognitive-DONE\n`);
    }

    // Build a per-call weight override when --ablate-signal is set; otherwise
    // prefer FACTUAL_SCORING_WEIGHTS (falling back to the matching 0.27+ weight
    // vector on @framers/agentos@0.21.9 so historical `at` timestamps rank on
    // similarity rather than decaying strength/recency).
    const FALLBACK_FACTUAL_SCORING_WEIGHTS: Record<string, number> = {
      similarity: 0.78,
      strength: 0.08,
      recency: 0.04,
      emotionalCongruence: 0,
      graphActivation: 0.05,
      importance: 0.05,
    };
    const rootAgentosMod = (await import('@framers/agentos')) as unknown as Record<
      string,
      unknown
    >;
    const factualScoringWeights = ((memModDynamic.FACTUAL_SCORING_WEIGHTS ??
      rootAgentosMod.FACTUAL_SCORING_WEIGHTS) as Record<string, number> | undefined) ??
      FALLBACK_FACTUAL_SCORING_WEIGHTS;
    const effectiveScoringWeights = ctx.config.ablateSignal
      ? { ...factualScoringWeights, [ctx.config.ablateSignal]: 0 }
      : factualScoringWeights;
    const questionAtMs = parseHistoricalTimestampMs(c.questionDate);
    let maxHaystackAtMs: number | undefined;
    for (const sess of c.haystack) {
      const sessAt = parseHistoricalTimestampMs(sess.date);
      if (sessAt !== undefined && (maxHaystackAtMs === undefined || sessAt > maxHaystackAtMs)) {
        maxHaystackAtMs = sessAt;
      }
    }
    const effectiveRetrieveAtMs =
      questionAtMs ??
      (maxHaystackAtMs !== undefined
        ? Math.min(Date.now(), maxHaystackAtMs + 3_600_000)
        : undefined);

    // Step 2/3: swap retrieval path based on which opt-in retriever is
    // configured. HybridRetriever wins when both (guarded by mutex
    // at function entry). Same CognitiveRetrievalResult shape so
    // downstream score-floor + slice-to-recallTopK logic continues
    // unchanged.
    let retrieval: import('@framers/agentos').CognitiveRetrievalResult;
    if (hybridRetriever) {
      // Step 19B/C: when caller passes per-case overrides, derive the
      // HybridRetrieve options. sparseWeight maps directly; denseWeight
      // is the complement (sums to 1.0 for a normalized RRF blend).
      const hybridOptions: Record<string, unknown> & {
        recallTopK: number;
        sparseWeight?: number;
        denseWeight?: number;
        overFetchMultiplier?: number;
      } = {
        recallTopK: useTieredLocalHybrid ? recallTopK : retrievalTopK,
        neutralMood: true,
        scoringWeights: effectiveScoringWeights,
        ...(effectiveRetrieveAtMs !== undefined ? { at: effectiveRetrieveAtMs } : {}),
        ...(useTieredLocalHybrid ? { overFetchMultiplier: Math.max(3, candidateMultiplier) } : {}),
        ...(effectiveNeighborWindow === 1
          ? {
              neighborExpansion: {
                window: 1,
                maxSeedHits: 2,
                maxNeighborSlots: 2,
              },
            }
          : {}),
      };
      if (typeof hybridSparseWeightOverride === 'number') {
        hybridOptions.sparseWeight = hybridSparseWeightOverride;
        hybridOptions.denseWeight = 1 - hybridSparseWeightOverride;
      }
      if (typeof hybridOverFetchMultiplierOverride === 'number') {
        hybridOptions.overFetchMultiplier = hybridOverFetchMultiplierOverride;
      }
      retrieval = await hybridRetriever.retrieve(
        c.question,
        { valence: 0, arousal: 0, dominance: 0 },
        { scope: 'user', scopeId: 'bench' },
        hybridOptions as Parameters<typeof hybridRetriever.retrieve>[3],
      );
    } else if (isolatedSessionSummaryStore && trackedEmbedder) {
      const { SessionRetriever } = await import('@framers/agentos/memory');
      const sessionRetriever = new SessionRetriever({
        summaryStore: isolatedSessionSummaryStore,
        memoryStore: handle.manager.getStore(),
        embeddingManager: trackedEmbedder,
        defaultTopSessions: sessionRetrievalTopSessions ?? 5,
        defaultChunksPerSession: sessionRetrievalChunksPerSession ?? 3,
      });
      retrieval = await sessionRetriever.retrieve(
        c.question,
        { valence: 0, arousal: 0, dominance: 0 },
        { scope: 'user', scopeId: caseSummaryScopeId },
        {
          recallTopK: retrievalTopK,
          ...(effectiveRetrieveAtMs !== undefined ? { at: effectiveRetrieveAtMs } : {}),
        } as Parameters<typeof sessionRetriever.retrieve>[3],
      );
    } else {
      retrieval = await handle.manager.retrieve(
        c.question,
        { valence: 0, arousal: 0, dominance: 0 },
        {
          topK: retrievalTopK,
          neutralMood: true,
          // Keep `minScore: 0` inside manager confidence gating unless explicitly
          // specified on `retrievalPolicy`, so FactSupersession and LongMemEvalS's
          // own `RETRIEVAL_SCORE_MIN` + top-1 fallback evaluate all ranked candidates.
          policy: {
            ...retrievalPolicy,
            minScore: retrievalPolicy.minScore ?? 0,
          },
          scoringWeights: effectiveScoringWeights,
          hyde: hydeEnabled === true ? true : undefined,
          ...(effectiveRetrieveAtMs !== undefined ? { at: effectiveRetrieveAtMs } : {}),
        } as Parameters<typeof handle.manager.retrieve>[2],
      );
    }

    // Stage E retrieval: typed-network spreading-activation pool.
    // When --typed-network is set, instantiate a TypedNetworkRetriever
    // (cached on first use) and append top-K activated facts to the
    // canonical retrieval pool. The reader then sees both raw chunks
    // and typed facts. Errors are non-critical; canonical pool stays
    // intact on any failure.
    const typedNetworkIds = new Set<string>();
    if (
      handle.typedNetworkStore &&
      handle.typedNetworkSpreadingActivation &&
      handle.typedNetworkVariant
    ) {
      try {
        const { TypedNetworkRetriever } = await import('@framers/agentos/memory');
        const tnRetriever = new TypedNetworkRetriever({
          store: handle.typedNetworkStore,
          spreading: handle.typedNetworkSpreadingActivation,
        });
        const typedTraces = await tnRetriever.retrieve(c.question, {
          topK: retrievalTopK,
          scope: { scope: 'user', scopeId: 'bench' },
        });
        if (typedTraces.length > 0) {
          const existingIds = new Set(retrieval.retrieved.map((t) => t.id));
          const existingContents = new Set(
            retrieval.retrieved
              .map((t) => String(t.content ?? '').trim().toLowerCase())
              .filter(Boolean),
          );
          const uniqueTyped = typedTraces.filter((t) => {
            const cNorm = String(t.content ?? '').trim().toLowerCase();
            if (existingIds.has(t.id) || (cNorm.length > 0 && existingContents.has(cNorm))) {
              return false;
            }
            existingIds.add(t.id);
            if (cNorm.length > 0) existingContents.add(cNorm);
            typedNetworkIds.add(t.id);
            return true;
          });
          if (uniqueTyped.length > 0) {
            retrieval = {
              ...retrieval,
              retrieved: [...retrieval.retrieved, ...uniqueTyped],
            };
          }
        }
      } catch {
        // Typed-network retrieval errors non-critical; canonical pool intact.
      }
    }

    // The ranked candidates, as the retrieval returned them: the
    // delivered-evidence selection stage reads these, so a candidate fact
    // supersession drops below is a cut before the reader, not a miss.
    const rankedCandidates = retrieval.retrieved;

    // Step-5: FactSupersession post-retrieval filter. Runs when
    // --fact-supersession is set. Uses the already-threaded
    // `hydeReader` (the main adapter reader) as the LLM invoker.
    // Drops traces whose facts are superseded by later traces about
    // the same subject. Errors fall back to the unfiltered set.
    if (factSupersessionEnabled && retrieval.retrieved.length > 0) {
      const fsReader = hydeReader;
      if (!fsReader) {
        throw new Error(
          'FactSupersession requires a reader to be threaded through runFullCognitiveCase.',
        );
      }
      const { FactSupersession } = await import('@framers/agentos/memory');
      const fsInvoker = async (system: string, user: string) => {
        const resp = await fsReader.invoke({
          system,
          user,
          maxTokens: 200,
          temperature: 0,
        });
        ctx.costTracker.record({
          category: 'reader',
          model: resp.model,
          tokensIn: resp.tokensIn,
          tokensOut: resp.tokensOut,
          tag: `fact-supersession:${c.id}`,
        });
        return resp.text;
      };
      const fs = new FactSupersession({ llmInvoker: fsInvoker });
      const fsResult = await fs.resolve({
        traces: retrieval.retrieved,
        query: c.question,
      });
      retrieval = {
        ...retrieval,
        retrieved: fsResult.traces,
        diagnostics: {
          ...retrieval.diagnostics,
          factSupersession: {
            droppedIds: fsResult.droppedIds,
            parseOk: fsResult.diagnostics.parseOk,
            llmLatencyMs: fsResult.diagnostics.llmLatencyMs,
            ...(fsResult.diagnostics.notes ? { notes: fsResult.diagnostics.notes } : {}),
          },
        },
      };
    }
    const wmSlots = handle.manager.getWorkingMemory?.().getSlotCount?.() ?? 0;

    // Drop low-relevance chunks before they reach the reader. Retrieval
    // often returns 10 chunks even when only the top 3-5 are meaningfully
    // related to the question, and the tail dilutes the reader's
    // attention on the actual hero memory. Threshold is conservative
    // (0.2) — retrieved items with a composite score below this are
    // consistently off-topic in the pilot CSVs.
    //
    // When the neural reranker is active, retrieve blends 0.7 cog + 0.3
    // neural; a chunk with a perfect neural score (1.0) but a mediocre
    // cognitive score (0.2) sits at 0.44 after blend. Lowering the
    // cutoff to RETRIEVAL_SCORE_MIN_RERANKED keeps that chunk in.
    const scoreFloor = rerankActive
      ? RETRIEVAL_SCORE_MIN_RERANKED
      : RETRIEVAL_SCORE_MIN;
    const reader_chunks = fuseTypedNetworkRetrievedTraces(
      retrieval.retrieved,
      typedNetworkIds,
      recallTopK,
      scoreFloor,
    );

    const traceTurns = replayStats.traceIdToTurns;
    const retrievedEvidence = reader_chunks.map((t) => {
      const turns = traceTurns.get(t.id);
      return {
        id: t.id,
        score: t.retrievalScore ?? 0,
        snippet: String(t.content ?? '').slice(0, 280),
        sessionId: extractBenchSessionTag(t.tags),
        // Step 9: surface provenance so attachPerCaseMetrics can compute
        // answerOverlap via shingle overlap. Fact-graph synthetic traces
        // carry `sourceType: 'fact_graph'`; raw chunks carry
        // `user_statement` (or whatever the encode call set); observer-
        // reflector traces carry `reflection`.
        sourceType: t.provenance?.sourceType ?? 'raw_chunk',
        content: String(t.content ?? ''),
        ...(turns ? { turns: [...turns] } : {}),
      };
    });
    // The selection stage: every ranked candidate, before fact supersession, the floor and the cut.
    const candidates: DeliveredItem[] = rankedCandidates.map((t) => {
      const sessionId = extractBenchSessionTag(t.tags);
      const turns = traceTurns.get(t.id);
      return {
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(turns ? { turns } : {}),
        text: String(t.content ?? ''),
      };
    });

    // Snapshot footprint fields BEFORE close() deletes the brain file.
    const traceCount = handle.manager.getTraceCount?.() ?? 0;
    let brainBytes = 0;
    try {
      const stat = await fs.stat(brainPath);
      brainBytes = stat.size;
    } catch {
      // brain file may not exist (e.g., close was called prematurely)
    }

    return {
      prompt: buildFullCognitivePrompt(c, reader_chunks, {
        noAbstention: ctx.config.noAbstention,
      }),
      replayStats: {
        sessionsReplayed: replayStats.sessionsReplayed,
        turnsReplayed: replayStats.turnsReplayed,
        durationMs: replayStats.durationMs,
      },
      recallCount: reader_chunks.length,
      workingMemorySlots: wmSlots,
      observationsEmitted: replayStats.observationsEmitted,
      retrievedEvidence,
      candidates,
      encodeMsSamples: replayStats.encodeMsSamples,
      peakWorkingMemorySlots: replayStats.peakWorkingMemorySlots,
      retrieveDiagnostics: retrieval.diagnostics,
      traceIdToSessionId: Object.fromEntries(replayStats.traceIdToSessionId),
      traceCount,
      brainPath,
      brainBytes,
    };
    } finally {
      await perCaseSummaryVectorStore?.shutdown?.().catch(() => undefined);
    }
  } finally {
    await handle.close();
  }
}

/**
 * Composite-score threshold below which a retrieved trace is dropped
 * from the reader prompt. Items below this consistently turned out to
 * be off-topic in the pilot CSVs (0.25 top hit = semantically adjacent
 * but wrong session). Too aggressive a floor drops real recall, so we
 * always keep at least the top-1 result regardless.
 */
/** The full-cognitive reader prompt's version (readerPrompt.ts), part of that path's cache keys. */
export { READER_PROMPT_VERSION } from './readerPrompt.js';

const RETRIEVAL_SCORE_MIN = 0.2;

/**
 * Lower floor applied when the neural reranker is active. With the
 * manager's 0.7 cognitive + 0.3 neural blend, a perfect neural score
 * (1.0) paired with a mediocre cognitive score (0.2) lands at 0.44;
 * a weak neural signal on an already-good cognitive hit may fall
 * slightly below 0.2. Dropping to 0.1 keeps high-neural low-cognitive
 * rescues in the reader context without flooding it with noise.
 */
const RETRIEVAL_SCORE_MIN_RERANKED = 0.1;

/**
 * Safe upper bound on chunk text length sent to embedders. OpenAI's
 * `text-embedding-3-*` enforces an 8192-token limit. Token:char ratio
 * varies widely: plain English ~4 chars/token, dense structured text
 * (Wikipedia with acronyms / citations / numeric references) ~1-1.5
 * chars/token. A 10k-char piece of Wikipedia content has been observed
 * to exceed 8192 tokens (confirmed live: question_id=852ce960 failed
 * at chunk lengths up to 10.4k chars even after splitting). 6k chars
 * fits under 8192 tokens for every content profile we've seen in
 * LongMemEval-S — even 1:1 char/token pathological content.
 *
 * Chunks above this are split at newline / whitespace boundaries until
 * every piece fits. All pieces carry the same bench-session tag so
 * session-level retrieval metrics still work.
 *
 * TODO(future): replace with a real tokenizer (gpt-tokenizer) for
 * precise token-level splitting. The char-level fallback is
 * intentionally conservative.
 */
const SAFE_EMBEDDING_CHAR_LIMIT = 6_000;

/**
 * Split a single chunk into embedding-safe pieces. Recursively halves
 * the chunk along line or whitespace boundaries until every piece is
 * under {@link SAFE_EMBEDDING_CHAR_LIMIT}.
 */
export function splitForEmbedding(chunk: string): string[] {
  if (chunk.length <= SAFE_EMBEDDING_CHAR_LIMIT) return [chunk];
  // Prefer splitting at a newline near the midpoint; fall back to any
  // whitespace; last resort is a hard slice.
  const mid = Math.floor(chunk.length / 2);
  const searchFrom = Math.max(0, mid - 500);
  const searchTo = Math.min(chunk.length, mid + 500);
  const window = chunk.slice(searchFrom, searchTo);
  let cut = window.indexOf('\n');
  if (cut < 0) cut = window.lastIndexOf(' ');
  const splitAt = cut >= 0 ? searchFrom + cut + 1 : mid;
  const left = chunk.slice(0, splitAt);
  const right = chunk.slice(splitAt);
  return [...splitForEmbedding(left), ...splitForEmbedding(right)];
}

function buildBenchRetrievalPolicy(ctx: BenchContext): MemoryRetrievalPolicy {
  return {
    profile: ctx.config.retrievalProfile ?? 'balanced',
    adaptive: ctx.config.adaptiveRetrieval ?? true,
  };
}

/**
 * Step 12 helper — index reflection-derived trace IDs into the bench's
 * BM25 index so sparse retrieval sees them in ADDITIVE mode.
 *
 * Mirrors the REPLACEMENT-mode inline block (LongMemEvalS.ts session
 * boundary) but factored out for unit-testing and reuse across the
 * per-session `flushReflection` call and the end-of-replay sweep.
 *
 * `BM25Index.addDocument` is idempotent — it calls `removeDocument(id)`
 * internally before inserting — so re-indexing an id is safe but
 * wasteful. The `indexed` Set short-circuits previously-seen ids.
 * Empty or missing traces are silently skipped (BM25Index throws on
 * empty text; we pre-check to keep the helper no-throw).
 *
 * @param ids - Trace IDs to index. Typically `flushReflection.encodedTraceIds`
 *   or the filtered result of `store.listTraces(...)`.
 * @param store - MemoryStore-shaped object exposing `getTrace(id)`.
 * @param hybridBm25 - Per-run BM25Index instance owned by the bench.
 * @param sessionTag - Tag applied to the BM25 document metadata so
 *   retrieval-time session filters match. Pass `'reflection-sweep'`
 *   for the end-of-replay sweep (no specific session).
 * @param indexed - Mutable Set tracking ids already indexed. Mutated
 *   in place; callers should pass a single Set across all invocations
 *   within one replay.
 */
export function indexReflectionTracesIntoBm25(
  ids: readonly string[],
  store: { getTrace?: (id: string) => { id: string; content: string } | undefined },
  hybridBm25: { addDocument: (id: string, text: string, metadata?: Record<string, unknown>) => void },
  sessionTag: string,
  indexed: Set<string>,
): void {
  for (const id of ids) {
    if (indexed.has(id)) continue;
    const trace = store.getTrace?.(id);
    if (!trace || !trace.content) continue;
    try {
      hybridBm25.addDocument(id, trace.content, { tag: sessionTag });
      indexed.add(id);
    } catch {
      // Non-critical: BM25Index throws only on empty id/text, both
      // guarded above. Catch is defensive for future changes.
    }
  }
}

/**
 * Replay the haystack into a cognitive manager. The observer /
 * reflector pipeline requires an LLM invoker which benchmarks run
 * without, so we fall back to direct {@link CognitiveMemoryManager.encode}
 * calls.
 *
 * Replay modes:
 *   - `observe` — one encode per turn (finest granularity, highest
 *     embedding-call count). Best retrieval fidelity but expensive.
 *   - `ingest` — one encode per **turn-pair** (user + following
 *     assistant turn). Reduces embedding calls by ~2× vs observe while
 *     still giving retrieval enough signal to surface the specific
 *     exchange that holds the hero memory. Empirically a ~3-turn
 *     window is the sweet spot — per-session ingest (the previous
 *     behaviour) buried hero memories in 3k-token traces and tanked
 *     retrieval; per-turn-pair keeps traces ~300–600 tokens.
 *
 * `observationsEmitted` tracks how many `encode` calls landed so
 * callers have a cognitive-path activity signal.
 */
function wrapCostTrackedEmbedder(
  inner: IEmbeddingManager,
  ctx: BenchContext,
  caseId: string,
): IEmbeddingManager {
  return {
    initialize: (...args: Parameters<IEmbeddingManager['initialize']>) =>
      inner.initialize(...args),
    generateEmbeddings: async (req) => {
      const resp = await inner.generateEmbeddings(req);
      const inputTokens = resp.usage?.inputTokens ?? 0;
      if (inputTokens > 0) {
        const rawModel = resp.modelId || ctx.config.embedderModel || '';
        const bareModel = rawModel.replace(/^[a-z0-9_-]+:/i, '');
        if (bareModel && MODEL_PRICES[bareModel]) {
          ctx.costTracker.record({
            category: 'embedding',
            model: bareModel,
            tokensIn: inputTokens,
            tokensOut: 0,
            tag: `${caseId}:embed`,
          });
        }
      }
      return resp;
    },
    getEmbeddingModelInfo: (...args: Parameters<IEmbeddingManager['getEmbeddingModelInfo']>) =>
      inner.getEmbeddingModelInfo(...args),
    getEmbeddingDimension: (...args: Parameters<IEmbeddingManager['getEmbeddingDimension']>) =>
      inner.getEmbeddingDimension(...args),
    checkHealth: (...args: Parameters<IEmbeddingManager['checkHealth']>) =>
      inner.checkHealth(...args),
  };
}

export interface ForwardCompatibleBatchIngestOptions {
  neighborWindow?: 0 | 1;
  temporalHeaders?: boolean;
  memMod?: Record<string, unknown>;
}

/**
 * Forward-compatible batched haystack encoder for `@framers/agentos >= 0.27.1` / `0.28.0`.
 * Uses `manager.encodeBatch` (and `chunkConversationExchanges` + `appendTemporalHeader`
 * + `exchange` neighbor metadata when exported) while preserving `traceIdToSessionId`,
 * `traceIdToTurns`, and `hybridBm25` parity with the 0.21.9 sequential path.
 */
export async function executeForwardCompatibleBatchIngest(params: {
  benchCase: BenchCase;
  handle: import('../../cognitive/createCognitiveManager.js').BenchCognitiveHandle;
  hybridBm25?: import('@framers/agentos/memory').HybridRetriever['bm25'];
  graphActivationEnabled?: boolean;
  batchOpts?: ForwardCompatibleBatchIngestOptions;
}): Promise<{
  turnsReplayed: number;
  encodeCalls: number;
  encodeDurationMs: number;
  traceIdToSessionId: Map<string, string>;
  traceIdToTurns: Map<string, number[]>;
  neighborExpansionWired: boolean;
  temporalHeadersWired: boolean;
}> {
  const { benchCase, handle, hybridBm25, graphActivationEnabled, batchOpts } = params;
  const encodeBatchFn = (
    handle.manager as unknown as {
      encodeBatch?: (
        items: Array<Record<string, unknown>>,
        opts?: Record<string, unknown>,
      ) => Promise<Array<{ id: string; content?: string }>>;
    }
  ).encodeBatch;
  if (typeof encodeBatchFn !== 'function') {
    throw new Error('executeForwardCompatibleBatchIngest called on a manager without encodeBatch');
  }

  const memMod = batchOpts?.memMod ?? {};
  const chunkExchangesFn =
    typeof memMod.chunkConversationExchanges === 'function'
      ? (memMod.chunkConversationExchanges as (
          turns: Array<Record<string, unknown>>,
          opts: Record<string, unknown>,
        ) => Array<{
          text: string;
          chunkIndex?: number;
          episodeGroupId?: string;
          turnRange?: [number, number];
          turnIds?: string[];
          speakers?: string[];
          temporalAnnotations?: unknown;
        }>)
      : undefined;
  const supportsTemporal = typeof memMod.resolveRelativeDates === 'function';
  const supportsNeighbor =
    typeof memMod.expandExchangeNeighbors === 'function' ||
    typeof memMod.expandNeighborTraces === 'function';
  const activeTemporalHeaders =
    batchOpts?.temporalHeaders !== undefined
      ? Boolean(batchOpts.temporalHeaders)
      : supportsTemporal;
  const activeNeighborWindow: 0 | 1 =
    batchOpts?.neighborWindow !== undefined
      ? batchOpts.neighborWindow
      : supportsNeighbor
        ? 1
        : 0;

  const neutralMood = { valence: 0, arousal: 0, dominance: 0 };
  const batchItems: Array<Record<string, unknown>> = [];
  const itemMeta: Array<{
    sessionId: string;
    sessionTag: string;
    piece: string;
    turnIndices: number[];
  }> = [];
  const safeNowMs = Date.now();
  let turnsReplayed = 0;

  for (const session of benchCase.haystack) {
    const sessionTag = `${BENCH_SESSION_TAG_PREFIX}${session.sessionId}`;
    const sessionBaseAtMs = parseHistoricalTimestampMs(session.date, safeNowMs);
    turnsReplayed += session.turns.length;

    if (chunkExchangesFn) {
      const idToOrigIdx = new Map<string, number>();
      const nonEmptyTurns: Array<Record<string, unknown>> = [];
      for (let tIdx = 0; tIdx < session.turns.length; tIdx += 1) {
        const t = session.turns[tIdx]!;
        if (!t.content.trim()) continue;
        const tid = `${session.sessionId}:t${tIdx}`;
        idToOrigIdx.set(tid, tIdx);
        nonEmptyTurns.push({
          role: t.role,
          content: t.content,
          id: tid,
        });
      }
      if (nonEmptyTurns.length === 0) continue;

      const exChunks = chunkExchangesFn(nonEmptyTurns, {
        windowSize: 2,
        overlapTurns: 0,
        inferInlineSpeakers: false,
        header: session.date ? `[${session.date}]` : undefined,
        episodeGroupId: session.sessionId,
        ...(activeTemporalHeaders && session.date
          ? {
              anchorDate: session.date,
              appendTemporalHeader: true,
            }
          : {}),
      });

      let sessionPieceIdx = 0;
      for (const ex of exChunks) {
        const rawText = typeof ex.text === 'string' ? ex.text : '';
        if (!rawText.trim()) continue;
        const chunkTurnIndices = (ex.turnIds ?? [])
          .map((id) => idToOrigIdx.get(id))
          .filter((idx): idx is number => typeof idx === 'number');
        const syntheticTurnChunk: ChunkWithTurns = {
          text: rawText,
          turns: chunkTurnIndices.map((idx) => ({
            index: idx,
            start: 0,
            contentStart: 0,
            end: rawText.length,
          })),
        };
        for (const { piece, turns: pieceTurns } of splitChunkWithTurns(
          rawText,
          syntheticTurnChunk,
        )) {
          if (!piece.trim()) continue;
          const pieceAtMs =
            sessionBaseAtMs !== undefined
              ? Math.min(safeNowMs, sessionBaseAtMs + sessionPieceIdx * 1000)
              : undefined;
          const options: Record<string, unknown> = {
            ...(pieceAtMs !== undefined ? { at: pieceAtMs } : {}),
            type: 'episodic',
            scope: 'user',
            scopeId: 'bench',
            tags: [sessionTag],
            ...(graphActivationEnabled ? { entities: extractEntities(piece) } : {}),
            ...(activeNeighborWindow === 1
              ? {
                  exchange: {
                    episodeGroupId: session.sessionId,
                    chunkIndex: sessionPieceIdx,
                    turnRange: ex.turnRange ?? [0, 0],
                    turnIds: ex.turnIds ?? [],
                    participants: ex.speakers ?? [],
                  },
                }
              : {}),
            ...(ex.temporalAnnotations !== undefined
              ? { temporalAnnotations: ex.temporalAnnotations }
              : {}),
          };
          batchItems.push({
            input: piece,
            mood: neutralMood,
            gmiMood: '',
            options,
          });
          itemMeta.push({
            sessionId: session.sessionId,
            sessionTag,
            piece,
            turnIndices: pieceTurns,
          });
          sessionPieceIdx += 1;
        }
      }
    } else {
      const chunks = chunkSessionTurnsWithRefs(session.turns);
      let sessionPieceIdx = 0;
      for (const chunk of chunks) {
        if (!chunk.text.trim()) continue;
        const dated = session.date ? `[${session.date}] ${chunk.text}` : chunk.text;
        for (const { piece, turns: pieceTurns } of splitChunkWithTurns(dated, chunk)) {
          if (!piece.trim()) continue;
          const pieceAtMs =
            sessionBaseAtMs !== undefined
              ? Math.min(safeNowMs, sessionBaseAtMs + sessionPieceIdx * 1000)
              : undefined;
          const options: Record<string, unknown> = {
            ...(pieceAtMs !== undefined ? { at: pieceAtMs } : {}),
            type: 'episodic',
            scope: 'user',
            scopeId: 'bench',
            tags: [sessionTag],
            ...(graphActivationEnabled ? { entities: extractEntities(piece) } : {}),
            ...(activeNeighborWindow === 1
              ? {
                  exchange: {
                    episodeGroupId: session.sessionId,
                    chunkIndex: sessionPieceIdx,
                    turnRange: [pieceTurns[0] ?? 0, pieceTurns[pieceTurns.length - 1] ?? 0],
                    turnIds: pieceTurns.map((idx) => `${session.sessionId}:t${idx}`),
                    participants: ['user', 'assistant'],
                  },
                }
              : {}),
          };
          batchItems.push({
            input: piece,
            mood: neutralMood,
            gmiMood: '',
            options,
          });
          itemMeta.push({
            sessionId: session.sessionId,
            sessionTag,
            piece,
            turnIndices: pieceTurns,
          });
          sessionPieceIdx += 1;
        }
      }
    }
  }

  const traceIdToSessionId = new Map<string, string>();
  const traceIdToTurns = new Map<string, number[]>();
  const t0 = Date.now();
  let encodeCalls = 0;

  if (batchItems.length > 0) {
    const traces = await encodeBatchFn.call(handle.manager, batchItems, {
      batchSize: 64,
      skipGraphCopy: !graphActivationEnabled,
      skipAsyncSupersession: true,
    });
    encodeCalls = traces.length;
    for (let i = 0; i < traces.length; i += 1) {
      const trace = traces[i]!;
      const meta = itemMeta[i];
      if (!meta) continue;
      traceIdToSessionId.set(trace.id, meta.sessionId);
      if (meta.turnIndices.length > 0) {
        traceIdToTurns.set(trace.id, meta.turnIndices);
      }
      if (hybridBm25) {
        hybridBm25.addDocument(trace.id, trace.content ?? meta.piece, {
          tag: meta.sessionTag,
        });
      }
    }
  }

  return {
    turnsReplayed,
    encodeCalls,
    encodeDurationMs: Date.now() - t0,
    traceIdToSessionId,
    traceIdToTurns,
    neighborExpansionWired: activeNeighborWindow === 1,
    temporalHeadersWired: activeTemporalHeaders,
  };
}

async function replayForCognitive(
  c: BenchCase,
  handle: import('../../cognitive/createCognitiveManager.js').BenchCognitiveHandle,
  mode: 'observe' | 'ingest',
  sessionSummarizer?: SessionSummarizer,
  sessionSummaryStore?: import('@framers/agentos/memory').SessionSummaryStore,
  hybridBm25?: import('@framers/agentos/memory').HybridRetriever['bm25'],
  observerReflectorEnabled?: boolean,
  observerReflectorReplaceEnabled?: boolean,
  factGraphIngestEnabled?: boolean,
  graphActivationEnabled?: boolean,
  batchOpts?: ForwardCompatibleBatchIngestOptions,
  summaryScopeId: string = 'bench',
): Promise<{
  sessionsReplayed: number;
  turnsReplayed: number;
  durationMs: number;
  observationsEmitted: number;
  /** Per-call encode wall time (ms). One entry per successful encode. */
  encodeMsSamples: number[];
  /** Max working-memory slot count sampled during replay. */
  peakWorkingMemorySlots: number;
  /**
   * Count of sessions for which a contextual-retrieval summary was
   * generated (cached hits + fresh LLM calls both count). Zero when
   * no {@link SessionSummarizer} is wired. Surfaced so the sweep
   * report can attribute ingest-side LLM cost to context summaries.
   */
  sessionsContextualized: number;
  /**
   * Map of every encoded trace ID to the session ID it came from.
   * Populated inside `timedEncode` from the session-tag argument.
   * Consumed downstream by per-stage retrieval-metric computation
   * (Step 9) to translate trace IDs from `HybridRetriever.diagnostics.stageIds`
   * into the session-ID space used by `CaseResult.goldSessionIds`.
   */
  traceIdToSessionId: Map<string, string>;
  /**
   * Map of every encoded raw trace ID to the indexes, in its session's
   * turns, of the dataset turns it holds: the provenance the
   * delivered-evidence record reads. Traces the replay did not encode from
   * turns (reflections, synthetic facts) are absent.
   */
  traceIdToTurns: Map<string, number[]>;
}> {
  const start = Date.now();
  const neutralMood = { valence: 0, arousal: 0, dominance: 0 };
  let turns = 0;
  let encodeCalls = 0;
  let sessionsContextualized = 0;
  const encodeMsSamples: number[] = [];
  const traceIdToSessionId = new Map<string, string>();
  const traceIdToTurns = new Map<string, number[]>();
  let peakWorkingMemorySlots = 0;
  // Step 12 — reflection IDs already indexed into `hybridBm25`.
  // Consumed only by the end-of-replay sweep (Layer 3) which enumerates
  // `store.listTraces` for `sourceType: 'reflection'` and indexes any
  // not-yet-seen IDs. Initial design also forced per-session
  // `flushReflection`, but that multiplied LLM load ~50× per case and
  // stalled Tier A; removed in favour of sweep-only, which catches the
  // reflection traces produced by (a) observer auto-trigger at its
  // natural 40k-token threshold, (b) the existing end-of-replay Step 7
  // drain, and (c) `ContextWindowManager.onTracesCreated`. Same
  // visibility, zero per-session LLM cost.
  const indexedReflectionIds: Set<string> = new Set();

  // Build the full text of a session once so the summarizer can hash
  // it for cache-key generation. `speaker: content` matches what the
  // per-chunk encode path emits, so the summary embeds on the same
  // text shape the reader later sees.
  const sessionAsText = (session: typeof c.haystack[number]): string =>
    session.turns
      .filter((t) => t.content.trim().length > 0)
      .map((t) => `${t.role}: ${t.content}`)
      .join('\n');

  const sampleSlots = (): void => {
    const slots = handle.manager.getWorkingMemory?.().getSlotCount?.() ?? 0;
    if (slots > peakWorkingMemorySlots) peakWorkingMemorySlots = slots;
  };

  const observeTurnScoped = async (
    role: 'user' | 'assistant' | 'system' | 'tool',
    content: string,
  ): Promise<void> => {
    const observeFn = handle.manager.observe as unknown as (
      r: 'user' | 'assistant' | 'system' | 'tool',
      text: string,
      mood?: typeof neutralMood,
      scope?: { scope: 'user'; scopeId: string },
    ) => Promise<unknown>;
    await observeFn.call(handle.manager, role, content, neutralMood, {
      scope: 'user',
      scopeId: 'bench',
    });
  };

  const timedEncode = async (
    content: string,
    tags: string[],
    turnIndexes?: number[],
    at?: number,
  ): Promise<string> => {
    const t0 = Date.now();
    // Step 13: when graph activation is enabled, extract entities
    // heuristically and pass them so `MemoryStore.store` can upsert
    // entity nodes + co-occurrence edges. Zero cost (pure regex);
    // safe no-op when flag is off.
    const encodeOptions: Parameters<typeof handle.manager.encode>[3] & { at?: number } = {
      ...(typeof at === 'number' ? { at } : {}),
      type: 'episodic',
      scope: 'user',
      scopeId: 'bench',
      tags,
    };
    if (graphActivationEnabled) {
      encodeOptions.entities = extractEntities(content);
    }
    const trace = await handle.manager.encode(content, neutralMood, '', encodeOptions);
    encodeMsSamples.push(Date.now() - t0);
    encodeCalls += 1;
    // Sample working-memory slots every 10 encodes — peak is stable
    // within a window, so finer sampling adds no signal but doubles
    // the observation overhead.
    if (encodeCalls % 10 === 0) sampleSlots();
    // Record the trace → session mapping so Step 9's per-stage metric
    // pass can translate `diagnostics.stageIds` (trace IDs) into the
    // session-ID space `CaseResult.goldSessionIds` uses.
    const sessionTag = tags.find((t) => t.startsWith(BENCH_SESSION_TAG_PREFIX));
    if (sessionTag) {
      traceIdToSessionId.set(
        trace.id,
        sessionTag.slice(BENCH_SESSION_TAG_PREFIX.length),
      );
    }
    if (turnIndexes) traceIdToTurns.set(trace.id, turnIndexes);
    return trace.id;
  };

  if (mode === 'observe') {
    for (const session of c.haystack) {
      const sessionTag = `${BENCH_SESSION_TAG_PREFIX}${session.sessionId}`;
      const sessionBaseAtMs = parseHistoricalTimestampMs(session.date, start);
      let sessionPieceSeq = 0;
      // Optional session-level context summary (Anthropic Sep 2024
      // contextual retrieval, session-granularity variant). One LLM
      // call per unique session; cached on disk so re-runs amortize
      // to ~0. Empty string when summarizer is not configured → the
      // rest of the loop degrades cleanly to pre-contextual behavior.
      let sessionContext = '';
      if (sessionSummarizer) {
        const text = sessionAsText(session);
        if (text.length > 0) {
          sessionContext = await sessionSummarizer.summarize(
            `${c.id}:${session.sessionId}`,
            text,
          );
          if (sessionContext) sessionsContextualized += 1;
          // Step 2: index the summary in the per-run SessionSummaryStore
          // so SessionRetriever's Stage 1 can find it. Cheap: embedding
          // call only, cached via the shared embedder's cache.
          if (sessionSummaryStore && sessionContext) {
            await sessionSummaryStore.indexSession({
              scope: 'user',
              scopeId: summaryScopeId,
              sessionId: session.sessionId,
              summary: sessionContext,
              sessionDate: session.date,
            });
          }
        }
      }
      for (const [turnIndex, turn] of session.turns.entries()) {
        turns += 1;
        if (!turn.content.trim()) continue;
        const own = turnChunk(turn, turnIndex);
        const full = sessionContext ? `[Session context] ${sessionContext}\n${own.text}` : own.text;
        // Step 8: skip raw chunk encoding in REPLACEMENT mode.
        // Reflection-derived traces produced via flushReflection below
        // become the only content in MemoryStore and BM25.
        if (!observerReflectorReplaceEnabled) {
          // Each piece names the turn only when it holds the turn's words, not the summary before them.
          for (const { piece, turns: pieceTurns } of splitChunkWithTurns(full, own)) {
            const pieceAtMs =
              sessionBaseAtMs !== undefined
                ? Math.min(start, sessionBaseAtMs + sessionPieceSeq * 1000)
                : undefined;
            sessionPieceSeq += 1;
            const traceId = await timedEncode(piece, [sessionTag], pieceTurns, pieceAtMs);
            // Step 3: also index into BM25 when hybrid retrieval is active.
            if (hybridBm25) {
              hybridBm25.addDocument(traceId, piece, { tag: sessionTag });
            }
          }
        }
        // Step 7: feed the raw turn into Observer/Reflector pipeline.
        // The pipeline fires internal LLM calls at its own thresholds
        // (30k-token buffer, 50-note compression, 40k-token reflection).
        // Reflection-derived traces get encoded automatically.
        if (observerReflectorEnabled) {
          const role = turn.role as 'user' | 'assistant' | 'system' | 'tool';
          if (role === 'user' || role === 'assistant' || role === 'system' || role === 'tool') {
            try {
              await observeTurnScoped(role, turn.content);
            } catch {
              // Observer errors are non-critical; continue ingest.
            }
          }
        }
      }
      // Step 8: REPLACEMENT mode session boundary. Force reflection over
      // accumulated pending notes; encode reflection-derived traces;
      // index them into BM25 so sparse retrieval sees them too.
      if (observerReflectorReplaceEnabled) {
        try {
          const flush = await handle.manager.flushReflection(
            neutralMood,
            { scope: 'user', scopeId: 'bench' },
          );
          if (hybridBm25 && flush.encodedTraceIds.length > 0) {
            const store = handle.manager.getStore();
            for (const id of flush.encodedTraceIds) {
              const trace = store.getTrace?.(id);
              if (trace && trace.content) {
                hybridBm25.addDocument(id, trace.content, { tag: sessionTag });
              }
            }
          }
        } catch {
          // Flush errors non-critical; next session can still produce reflections.
        }
      }
      // Step 9: fact-graph session boundary. Extract tuples from the
      // session's turns and upsert into the per-case FactStore. The
      // HybridRetriever queries this store at retrieve time. Errors
      // are non-critical (retrieval continues with raw chunks only).
      if (factGraphIngestEnabled && handle.factExtractor && handle.factStore) {
        try {
          const facts = await handle.factExtractor.extract({
            sessionId: session.sessionId,
            date: session.date,
            // Role and content alone: a turn's dataset labels (hasAnswer) never reach the extractor's model.
            turns: session.turns.map(({ role, content }) => ({ role, content })),
          });
          if (facts.length > 0) {
            handle.factStore.upsert('user', 'bench', facts);
          }
        } catch {
          // Fact-graph extraction errors non-critical; retrieval falls
          // back to raw chunks + dense + BM25.
        }
      }
      // Stage E: typed-network session boundary. Extract typed facts
      // (World/Experience/Opinion/Observation) via the 6-step LLM
      // observer and upsert into the per-case TypedNetworkStore.
      // Errors non-critical; retrieval falls back to canonical pool.
      if (handle.typedNetworkObserver && handle.typedNetworkStore) {
        try {
          const sessionText = sessionAsText(session);
          if (sessionText.length > 0) {
            const facts = await handle.typedNetworkObserver.extract(
              sessionText,
              session.sessionId,
            );
            for (const fact of facts) {
              handle.typedNetworkStore.addFact(fact);
            }
          }
        } catch {
          // Typed-network extraction errors non-critical.
        }
      }
    }
  } else {
    const canUseEncodeBatch =
      typeof (handle.manager as unknown as { encodeBatch?: unknown }).encodeBatch ===
        'function' &&
      !observerReflectorReplaceEnabled &&
      !sessionSummarizer;

    if (canUseEncodeBatch) {
      const batched = await executeForwardCompatibleBatchIngest({
        benchCase: c,
        handle,
        hybridBm25,
        graphActivationEnabled,
        batchOpts,
      });
      turns = batched.turnsReplayed;
      encodeCalls = batched.encodeCalls;
      if (batched.encodeCalls > 0) {
        const perItemMs = batched.encodeDurationMs / batched.encodeCalls;
        for (let k = 0; k < batched.encodeCalls; k += 1) {
          encodeMsSamples.push(perItemMs);
        }
      }
      for (const [tid, sid] of batched.traceIdToSessionId.entries()) {
        traceIdToSessionId.set(tid, sid);
      }
      for (const [tid, tIdxs] of batched.traceIdToTurns.entries()) {
        traceIdToTurns.set(tid, tIdxs);
      }

      for (const session of c.haystack) {
        if (observerReflectorEnabled) {
          for (const turn of session.turns) {
            if (!turn.content.trim()) continue;
            const role = turn.role as 'user' | 'assistant' | 'system' | 'tool';
            if (role !== 'user' && role !== 'assistant' && role !== 'system' && role !== 'tool') {
              continue;
            }
            try {
              await observeTurnScoped(role, turn.content);
            } catch {
              // Non-critical.
            }
          }
        }
        if (factGraphIngestEnabled && handle.factExtractor && handle.factStore) {
          try {
            const facts = await handle.factExtractor.extract({
              sessionId: session.sessionId,
              date: session.date,
              turns: session.turns.map(({ role, content }) => ({ role, content })),
            });
            if (facts.length > 0) {
              handle.factStore.upsert('user', 'bench', facts);
            }
          } catch {
            // Non-critical.
          }
        }
        if (handle.typedNetworkObserver && handle.typedNetworkStore) {
          try {
            const sessionText = sessionAsText(session);
            if (sessionText.length > 0) {
              const facts = await handle.typedNetworkObserver.extract(
                sessionText,
                session.sessionId,
              );
              for (const fact of facts) {
                handle.typedNetworkStore.addFact(fact);
              }
            }
          } catch {
            // Non-critical.
          }
        }
      }
    } else {
      for (const session of c.haystack) {
        const sessionTag = `${BENCH_SESSION_TAG_PREFIX}${session.sessionId}`;
        const sessionBaseAtMs = parseHistoricalTimestampMs(session.date, start);
        let sessionPieceSeq = 0;
        // Session-level context summary — same as the observe branch
        // above. Generated once per session; the date goes first, then the
        // summary, then the chunk, so the final chunk shape is:
        //   `[<session date>] [Session context] <summary>\n<chunk text>`
        let sessionContext = '';
        if (sessionSummarizer) {
          const text = sessionAsText(session);
          if (text.length > 0) {
            sessionContext = await sessionSummarizer.summarize(
              `${c.id}:${session.sessionId}`,
              text,
            );
            if (sessionContext) sessionsContextualized += 1;
            // Step 2: index the summary in the per-run SessionSummaryStore
            // so SessionRetriever's Stage 1 can find it. Cheap: embedding
            // call only, cached via the shared embedder's cache.
            if (sessionSummaryStore && sessionContext) {
              await sessionSummaryStore.indexSession({
                scope: 'user',
                scopeId: summaryScopeId,
                sessionId: session.sessionId,
                summary: sessionContext,
                sessionDate: session.date,
              });
            }
          }
        }
        const chunks = chunkSessionTurnsWithRefs(session.turns);
        turns += session.turns.length;
        // Step 8: skip raw chunk encoding in REPLACEMENT mode.
        if (!observerReflectorReplaceEnabled) {
          for (const chunk of chunks) {
            if (!chunk.text.trim()) continue;
            // Prepend order matters: context summary first, then date,
            // then chunk text. The date prefix stays canonical for the
            // reader's temporal-reasoning scratchpad.
            const contextualized = sessionContext
              ? `[Session context] ${sessionContext}\n${chunk.text}`
              : chunk.text;
            const dated = session.date
              ? `[${session.date}] ${contextualized}`
              : contextualized;
            // Each piece names the dataset turns whose lines it overlaps.
            for (const { piece, turns: pieceTurns } of splitChunkWithTurns(dated, chunk)) {
              const pieceAtMs =
                sessionBaseAtMs !== undefined
                  ? Math.min(start, sessionBaseAtMs + sessionPieceSeq * 1000)
                  : undefined;
              sessionPieceSeq += 1;
              const traceId = await timedEncode(piece, [sessionTag], pieceTurns, pieceAtMs);
              // Step 3: also index into BM25 when hybrid retrieval is active.
              if (hybridBm25) {
                hybridBm25.addDocument(traceId, piece, { tag: sessionTag });
              }
            }
          }
        }
        // Step 7: feed original per-turn role+content into Observer.
        // Observer wants the conversational structure, not chunked text.
        if (observerReflectorEnabled) {
          for (const turn of session.turns) {
            if (!turn.content.trim()) continue;
            const role = turn.role as 'user' | 'assistant' | 'system' | 'tool';
            if (role !== 'user' && role !== 'assistant' && role !== 'system' && role !== 'tool') continue;
            try {
              await observeTurnScoped(role, turn.content);
            } catch {
              // Observer errors are non-critical; continue ingest.
            }
          }
        }
        // Step 8: REPLACEMENT mode session boundary. Force reflection over
        // accumulated pending notes; encode reflection-derived traces;
        // index them into BM25 so sparse retrieval sees them too.
        if (observerReflectorReplaceEnabled) {
          try {
            const flush = await handle.manager.flushReflection(
              neutralMood,
              { scope: 'user', scopeId: 'bench' },
            );
            if (hybridBm25 && flush.encodedTraceIds.length > 0) {
              const store = handle.manager.getStore();
              for (const id of flush.encodedTraceIds) {
                const trace = store.getTrace?.(id);
                if (trace && trace.content) {
                  hybridBm25.addDocument(id, trace.content, { tag: sessionTag });
                }
              }
            }
          } catch {
            // Flush errors non-critical; next session can still produce reflections.
          }
        }
        // Step 9: fact-graph session boundary (ingest branch). Mirrors
        // the observe branch — extract tuples, upsert into the per-case
        // FactStore. Errors non-critical; retrieval falls back to raw
        // chunks + dense + BM25.
        if (factGraphIngestEnabled && handle.factExtractor && handle.factStore) {
          try {
            const facts = await handle.factExtractor.extract({
              sessionId: session.sessionId,
              date: session.date,
              // Role and content alone: a turn's dataset labels (hasAnswer) never reach the extractor's model.
              turns: session.turns.map(({ role, content }) => ({ role, content })),
            });
            if (facts.length > 0) {
              handle.factStore.upsert('user', 'bench', facts);
            }
          } catch {
            // Fact-graph extraction errors non-critical.
          }
        }
        // Stage E: typed-network session boundary (ingest branch). Mirrors
        // the observe branch — call the 6-step LLM observer over the
        // session text, addFact each typed fact into the per-case
        // TypedNetworkStore. Errors non-critical; the canonical retrieval
        // pool stays in place as the primary source.
        if (handle.typedNetworkObserver && handle.typedNetworkStore) {
          try {
            const sessionText = sessionAsText(session);
            if (sessionText.length > 0) {
              const facts = await handle.typedNetworkObserver.extract(
                sessionText,
                session.sessionId,
              );
              for (const fact of facts) {
                handle.typedNetworkStore.addFact(fact);
              }
            }
          } catch {
            // Typed-network extraction errors non-critical.
          }
        }
      }
    }
  }

  // Step 7: force-drain any remaining buffered observation notes through
  // compression + reflection at end of replay. Without this flush, partial
  // buffers from the last session don't produce reflection traces.
  if (observerReflectorEnabled) {
    const observer = handle.manager.getObserver?.();
    if (observer) {
      try {
        await observer.extractNotes(neutralMood);
        await observer.compressIfNeeded();
        await observer.reflectIfNeeded();
      } catch {
        // Flush errors are non-critical; proceed to retrieve.
      }
    }
  }

  // Step 12 Layer 3 — end-of-replay reflection-trace sweep. Catches
  // reflection traces encoded via (a) the Step 7 drain above, (b)
  // observer auto-trigger mid-session, (c) `ContextWindowManager.
  // onTracesCreated` callback. All three paths bypass the per-session
  // `flushReflection` blocks, so we enumerate the store at end of
  // replay and index any orphan reflection IDs. Idempotent via
  // `indexedReflectionIds` Set. Only runs in ADDITIVE mode; REPLACEMENT
  // mode's per-session blocks already own the BM25 wiring for it.
  if (
    observerReflectorEnabled &&
    !observerReflectorReplaceEnabled &&
    hybridBm25
  ) {
    const store = handle.manager.getStore();
    const scoped = store.listTraces({
      scope: 'user',
      scopeId: 'bench',
      activeOnly: true,
    });
    const orphanIds: string[] = [];
    for (const trace of scoped) {
      if (trace.provenance.sourceType !== 'reflection') continue;
      if (indexedReflectionIds.has(trace.id)) continue;
      orphanIds.push(trace.id);
    }
    indexReflectionTracesIntoBm25(
      orphanIds,
      store,
      hybridBm25,
      'reflection-sweep',
      indexedReflectionIds,
    );
  }

  // Final sample so the peak covers the end of replay.
  sampleSlots();

  return {
    sessionsReplayed: c.haystack.length,
    turnsReplayed: turns,
    durationMs: Date.now() - start,
    observationsEmitted: encodeCalls,
    encodeMsSamples,
    peakWorkingMemorySlots,
    sessionsContextualized,
    traceIdToSessionId,
    traceIdToTurns,
  };
}

/**
 * Split a session's turns into retrieval-friendly chunks. Groups are
 * {user, assistant} turn-pairs — each pair is a self-contained unit
 * of memory. Lone user turns at the end of a session become their own
 * chunk. System / tool turns are appended to the most recent user or
 * assistant turn so they share retrieval surface area.
 *
 * Empirically this shape gets retrieval to surface specific exchanges
 * instead of whole sessions, which was the core cause of the pilot's
 * 40% accuracy on LongMemEval-S.
 */
export function chunkSessionTurns(
  turns: Array<{ role: 'user' | 'assistant' | 'system' | 'tool'; content: string }>,
): string[] {
  return chunkSessionTurnsWithRefs(turns).map((chunk) => chunk.text);
}

/**
 * A chunk of a session's turns: its text (the {@link chunkSessionTurns}
 * text) and each turn it holds, by the turn's index in the session's turns,
 * the span of its `role: content` line in the text (`end` exclusive), and
 * where its words start after the speaker label (`contentStart`).
 */
export interface ChunkWithTurns {
  text: string;
  turns: Array<{ index: number; start: number; contentStart: number; end: number }>;
}

/** One turn as a chunk of its own: its `role: content` line, the turn at `index`. */
export function turnChunk(
  turn: { role: 'user' | 'assistant' | 'system' | 'tool'; content: string },
  index: number,
): ChunkWithTurns {
  const label = `${turn.role}: `;
  const text = `${label}${turn.content}`;
  return { text, turns: [{ index, start: 0, contentStart: label.length, end: text.length }] };
}

/**
 * {@link chunkSessionTurns} with the dataset turns each chunk holds, so a
 * trace encoded from a chunk, or from a piece of one, can name the turns it
 * came from ({@link splitChunkWithTurns}).
 */
export function chunkSessionTurnsWithRefs(
  turns: Array<{ role: 'user' | 'assistant' | 'system' | 'tool'; content: string }>,
): ChunkWithTurns[] {
  const chunks: ChunkWithTurns[] = [];
  let current: Array<{ index: number; line: string; label: number }> = [];
  let sawUser = false;

  const flush = () => {
    if (current.length === 0) return;
    let at = 0;
    const spans = current.map(({ index, line, label }, i) => {
      const start = at + (i > 0 ? 1 : 0);
      at = start + line.length;
      return { index, start, contentStart: start + label, end: at };
    });
    chunks.push({ text: current.map(({ line }) => line).join('\n'), turns: spans });
    current = [];
    sawUser = false;
  };

  turns.forEach((turn, index) => {
    const line = `${turn.role}: ${turn.content}`;
    const label = turn.role.length + 2;
    if (turn.role === 'user') {
      // Starting a fresh user turn → flush the previous exchange.
      if (sawUser) flush();
      current.push({ index, line, label });
      sawUser = true;
    } else if (turn.role === 'assistant') {
      current.push({ index, line, label });
      // assistant reply closes a user→assistant pair — flush now so
      // the retrieval unit is exactly one exchange.
      flush();
    } else {
      // system / tool — stick to the in-flight chunk.
      current.push({ index, line, label });
    }
  });
  flush();
  return chunks;
}

/** A span's length with each run of whitespace counted as one character and none at either end. */
function foldedLength(text: string): number {
  return text.replace(/\s+/g, ' ').trim().length;
}

/**
 * The embedding-safe pieces of a chunk's encoded text ({@link splitForEmbedding})
 * and the dataset turns each piece holds. `encoded` is the text a replay
 * encodes: the chunk's text after its prefixes (the session date, the
 * session's context summary), so it ends with `chunk.text`. A piece holds a
 * turn when it holds the turn's words (its line after the speaker label)
 * whole, or {@link SPAN_RUN_MIN_CHARS} characters of them, counted with
 * whitespace folded as the text match folds it: the bar the text match holds
 * a stage to. A speaker label, a sliver of a turn's opening, a run of
 * whitespace, or a prefix alone holds none.
 */
export function splitChunkWithTurns(
  encoded: string,
  chunk: ChunkWithTurns,
): Array<{ piece: string; turns: number[] }> {
  if (!encoded.endsWith(chunk.text)) {
    throw new Error('splitChunkWithTurns: the encoded text must end with the chunk text');
  }
  const offset = encoded.length - chunk.text.length;
  let at = 0;
  return splitForEmbedding(encoded).map((piece) => {
    const from = at - offset;
    const to = at + piece.length - offset;
    at += piece.length;
    return {
      piece,
      turns: chunk.turns
        .filter((t) => {
          const words = foldedLength(chunk.text.slice(t.contentStart, t.end));
          const lo = Math.max(from, t.contentStart);
          const hi = Math.min(to, t.end);
          const held = hi > lo ? foldedLength(chunk.text.slice(lo, hi)) : 0;
          return words > 0 && held >= Math.min(words, SPAN_RUN_MIN_CHARS);
        })
        .map((t) => t.index),
    };
  });
}

function buildFullCognitivePrompt(
  c: BenchCase,
  recalled: Array<{ id: string; content: string; retrievalScore?: number }>,
  options?: { noAbstention?: boolean },
): string {
  // v11: strictly dataset-agnostic reader prompt. Retains date-prefix ordering,
  // latest-wins conflict resolution, explicit abstention framing, and grounded
  // personalization without naming any benchmark-specific example phrases or
  // grading-rubric wording.
  const header = [
    'You answer questions from retrieved conversation excerpts. An excerpt that starts with a date in square brackets (written as the conversation records it, for example [<exact session date from excerpt>]) starts with its session date — that is the authoritative source for time ordering, intervals, and relative-time questions.',
    'If facts conflict across excerpts, prefer the excerpt with the most recent session date. Earlier contradicting details are superseded; do not list both.',
    'For time-interval questions, first write a short scratchpad on separate lines:',
    '  Scratch: relevant session date(s) = <the bracketed session date(s)>',
    '  Scratch: interval = <days/weeks/months> between <date A> and <date B or "Question asked on" date>',
    'Then produce a single final line that begins literally with "Answer: " followed by the answer. For non-temporal questions, skip the scratchpad and emit the Answer line directly.',
    'Be specific with names, numbers, and dates, and keep the answer concise (usually one or two sentences).',
    ...(options?.noAbstention
      ? [
          'Every question has an answer supported by the retrieved excerpts below. Commit to a specific answer drawn from the excerpts rather than abstaining. When evidence is partial, synthesize the best-supported inference from the excerpts.',
        ]
      : [
          'When no excerpt contains relevant information, write: "Answer: I don\'t know — the excerpts do not mention <topic>" naming the specific topic asked about.',
          'When the topic appears in the excerpts with partial or indirect evidence, give your best concise answer from those excerpts rather than abstaining.',
        ]),
    'For recommendation or advice questions, ground your suggestions in the user\'s relevant preferences, context, and past details mentioned in the excerpts rather than giving generic advice.',
  ].join(' ');
  const dateHeader = c.questionDate ? `\n\nQuestion asked on: ${c.questionDate}` : '';
  const body =
    recalled.length > 0
      ? recalled
          .map((r, i) => {
            const scoreSuffix =
              r.retrievalScore == null || !Number.isFinite(r.retrievalScore)
                ? ''
                : ` (retrieval score ${r.retrievalScore.toFixed(3)})`;
            return `#${i + 1}${scoreSuffix}\n${r.content}`;
          })
          .join('\n\n')
      : '(no relevant memories surfaced)';
  return `${header}${dateHeader}\n\n--- Retrieved Memory ---\n${body}\n--- End Memory ---`;
}

// ---------------------------------------------------------------------------
// Base-memory path helpers
// ---------------------------------------------------------------------------

function buildBaseMemoryPrompt(
  c: BenchCase,
  recalled: ScoredTrace[],
  options?: { noAbstention?: boolean },
): string {
  const abstentionLine = options?.noAbstention
    ? 'Every question has an answer supported by the excerpts. Never respond "I don\'t know" — commit to your best-effort answer drawn from the closest-matching excerpt.'
    : 'Only say "I don\'t know" when no excerpt is relevant to the question at all.';
  const header = [
    'You answer questions about a user based on retrieved memory excerpts from past conversations.',
    'The excerpts are sorted by retrieval relevance. Extract the single best answer supported by the excerpts — be specific with names, numbers, and dates.',
    abstentionLine,
  ].join(' ');
  const dateHeader = c.questionDate ? `\n\n[Question asked on ${c.questionDate}]` : '';
  const body =
    recalled.length > 0
      ? recalled
          .map((r, i) => `#${i + 1} (score ${r.score.toFixed(3)})\n${r.trace.content}`)
          .join('\n\n')
      : '(no relevant memories surfaced)';
  return `${header}${dateHeader}\n\n--- Retrieved Memory ---\n${body}\n--- End Memory ---`;
}
