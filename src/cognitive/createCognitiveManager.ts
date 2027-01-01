/**
 * @file createCognitiveManager.ts
 * @description Factory that wires a real {@link CognitiveMemoryManager}
 * with minimal dependencies suitable for benchmark runs.
 *
 * Dependencies:
 *   - `Brain` (in-temp-file) — durable backing for the knowledge
 *     graph and memory graph. The benchmark writes one brain file per
 *     case under `ctx.scratchDir`, then deletes it.
 *   - `SqlKnowledgeGraph(brain)` — real IKnowledgeGraph (not a mock).
 *   - `InMemoryVectorStore` — fast, dependency-free vector store for
 *     hot-path retrieval. Ephemeral by design — the benchmark does not
 *     need cross-run persistence for the vector index.
 *   - `MinimalWorkingMemoryBacking` — in-process IWorkingMemory stub.
 *   - `CharHashEmbedder` — deterministic lexical embedder. Callers can
 *     inject a real embedder via options to publish real numbers.
 *
 * The returned object exposes `manager`, plus `close()` for teardown
 * (closes the brain and deletes the underlying SQLite file).
 *
 * @module agentos-bench/cognitive/createCognitiveManager
 */

import { promises as fs } from 'node:fs';
import { DEFAULT_SMALL_MODEL } from '../core/defaultModels.js';
import {
  CognitiveMemoryManager,
  Brain,
  SqlKnowledgeGraph,
  FactExtractor,
  FactStore,
} from '@framers/agentos';
import type { HexacoTraits, PADState } from '@framers/agentos';
import type { IEmbeddingManager } from '@framers/agentos/core/embeddings/IEmbeddingManager';
import { InMemoryVectorStore } from '@framers/agentos/cognition/rag';
import {
  RerankerService,
  CohereReranker,
  type CohereRerankerModel,
} from '@framers/agentos/cognition/rag/reranking';
import { CharHashEmbedder, CHAR_HASH_DIM } from './charHashEmbedder.js';
import { SetupFaultError } from '../core/setupFault.js';
import { MinimalWorkingMemoryBacking } from '../micro/support/MinimalWorkingMemoryBacking.js';
import {
  TypedNetworkObserver,
  TypedNetworkStore,
  TypedSpreadingActivation,
  type ITypedExtractionLLM,
} from '@framers/agentos/memory';

/** Neutral HEXACO traits — every dimension at 0.5. */
export const NEUTRAL_TRAITS: HexacoTraits = {
  honesty: 0.5,
  emotionality: 0.5,
  extraversion: 0.5,
  agreeableness: 0.5,
  conscientiousness: 0.5,
  openness: 0.5,
} as HexacoTraits;

/** Neutral PAD mood — no emotional bias. */
export const NEUTRAL_MOOD: PADState = { valence: 0, arousal: 0, dominance: 0 };

/**
 * Options for {@link createCognitiveManager}.
 */
export interface CreateCognitiveManagerOptions {
  /**
   * Absolute path where the brain SQLite file will be created. The
   * caller is responsible for ensuring the parent directory exists.
   */
  brainPath: string;
  /** Agent identifier. Default: `'bench-agent'`. */
  agentId?: string;
  /** HEXACO traits. Default: {@link NEUTRAL_TRAITS}. */
  traits?: HexacoTraits;
  /** Static mood provider. Default: always {@link NEUTRAL_MOOD}. */
  mood?: PADState;
  /**
   * Optional real embedder — inject an OpenAI / Ollama-backed
   * implementation for publishable benchmark numbers. Scored benchmark runs
   * require a real embedder unless {@link allowCharHashFallback} is set.
   */
  embedder?: IEmbeddingManager;
  /**
   * Explicit offline unit-test / `--dry-run` opt-in permitting fallback to
   * the 128-dim deterministic {@link CharHashEmbedder} stub when `embedder`
   * is omitted. Disabled by default so scored runs never silently degrade.
   */
  allowCharHashFallback?: boolean;
  /**
   * Optional name of a cognitive mechanism to disable for this run.
   * Passed through as `cognitiveMechanisms.<name>.enabled = false`
   * on the resulting manager. Used for per-mechanism ablation studies.
   */
  disableMechanism?:
    | 'reconsolidation'
    | 'retrievalInducedForgetting'
    | 'involuntaryRecall'
    | 'metacognitiveFOK'
    | 'temporalGist'
    | 'schemaEncoding'
    | 'sourceConfidenceDecay'
    | 'emotionRegulation';

  /**
   * Optional neural reranker configuration (`'cohere'` remote API or
   * `'$0'` `'local'` pooled MiniLM-L6 ONNX cross-encoder).
   *
   * Leave undefined to disable neural reranking (bench default).
   */
  reranker?:
    | {
        /** Remote Cohere rerank API. */
        provider: 'cohere';
        /** Cohere API key. Typically `process.env.COHERE_API_KEY`. */
        apiKey: string;
        /** Cohere rerank model ID. Default: `'rerank-v3.5'`. */
        model?: CohereRerankerModel;
      }
    | {
        /** In-process / worker-pooled local MiniLM-L6 ONNX cross-encoder ($0 API cost). */
        provider: 'local';
        /** Hugging Face model ID. Default: `'cross-encoder/ms-marco-MiniLM-L-6-v2'`. */
        model?: string;
        /** When true, skip constructing legacy RerankerService because HybridRetriever.createTiered owns RecallReranker. */
        managedByTieredHybrid?: boolean;
      };

  /**
   * Optional LLM invoker (Step 4). When set, triggers auto-construction
   * of a {@link MemoryHydeRetriever} inside
   * `CognitiveMemoryManager.initialize()`. Wired to
   * `featureDetectionLlmInvoker` so it does not activate the
   * observer/reflector side effects.
   *
   * Leave undefined to keep HyDE disabled (bench default). When set,
   * callers must also pass `options.hyde: true` on the
   * `manager.retrieve` call (or use a `HybridRetriever` with
   * `hydeRetriever` set) for the HyDE path to actually execute.
   */
  hydeLlmInvoker?: (systemPrompt: string, userPrompt: string) => Promise<string>;

  /**
   * Step-7 (Tier 2): LLM invoker for Observer/Reflector pipeline. When
   * set, `manager.initialize` receives `observer: { llmInvoker }` and
   * `reflector: { llmInvoker }` so the three-tier pipeline activates.
   * Typically wraps a cheap reader (gpt-6-luna) with cost tracking.
   *
   * Leave undefined to keep the Observer/Reflector pipeline dormant
   * (bench default pre-Step-7).
   */
  observerReflectorLlmInvoker?: (systemPrompt: string, userPrompt: string) => Promise<string>;

  /**
   * Step-9 (Tier 3): LLM invoker for Mem0-style fact-graph ingest.
   * When set, the returned handle carries a fresh {@link FactStore}
   * plus a {@link FactExtractor} wired with this invoker. The adapter
   * calls `factExtractor.extract(session)` at session-ingest time,
   * upserts the resulting facts into `factStore`, and threads the
   * store into `HybridRetriever` so synthetic fact-graph traces are
   * prepended to the merged pool before rerank.
   *
   * Typically wraps a cheap reader (gpt-6-luna). Leave undefined to
   * keep the fact-graph path dormant (bench default pre-Step-9).
   */
  factExtractorLlmInvoker?: (systemPrompt: string, userPrompt: string) => Promise<string>;

  /**
   * Step-13: enable graph activation. Propagates to
   * `MemoryStoreConfig.enableGraphActivation`. When true, the underlying
   * `MemoryStore` upserts entity nodes + `related_to:co_occurs` relations
   * at encode, and seeds Anderson spreading activation from query
   * entities at retrieve. Activates the sixth composite-scoring signal
   * (weight 0.10, previously a silent zero).
   *
   * Default: false. Bench sets this when `--graph-activation` is passed.
   */
  enableGraphActivation?: boolean;

  /**
   * Stage E: Hindsight 4-network typed observer variant. When set, the
   * factory instantiates a {@link TypedNetworkObserver} +
   * {@link TypedNetworkStore} on the returned handle so the bench
   * adapter can extract typed facts at ingest and run typed spreading
   * activation + 4-way RRF at retrieval. Variant choice drives which
   * features the adapter wires up:
   * - `minimal`: 4-bank routing only (no spreading, no fusion).
   * - `full`: 4-bank + spreading activation + 4-way RRF.
   * - `production`: full + LLM-driven causal-edge extraction.
   *
   * Leave undefined to skip typed-network instantiation (bench default).
   * Activated by the `--typed-network <variant>` CLI flag.
   */
  typedNetwork?: {
    variant: 'minimal' | 'full' | 'production';
    /** LLM invoker for the 6-step extraction prompt. Typically gpt-6-luna. */
    llmInvoker: (systemPrompt: string, userPrompt: string) => Promise<string>;
  };
}

/**
 * Handle to a fully-wired cognitive memory stack. Call `close()` to
 * release the SQLite file.
 */
export interface BenchCognitiveHandle {
  /** The manager ready for `encode` / `observe` / `retrieve`. */
  manager: CognitiveMemoryManager;
  /** Brain instance — exposed so callers can read low-level state. */
  brain: Brain;
  /**
   * Close the manager and delete the underlying SQLite brain file.
   * Idempotent — safe to call multiple times.
   */
  close: () => Promise<void>;
  /**
   * Step-9: per-case {@link FactStore}. Populated when
   * {@link CreateCognitiveManagerOptions.factExtractorLlmInvoker} is
   * set. Adapters upsert into this store at session-ingest time and
   * pass it through to `HybridRetriever`.
   */
  factStore?: FactStore;
  /**
   * Step-9: per-case {@link FactExtractor}. Populated alongside
   * {@link factStore} when the LLM invoker is provided.
   */
  factExtractor?: FactExtractor;

  /**
   * Stage E: per-case {@link TypedNetworkStore}. Populated when
   * {@link CreateCognitiveManagerOptions.typedNetwork} is set. The
   * adapter inserts typed facts at session-ingest time and queries it
   * at retrieve via spreading activation + 4-way RRF.
   */
  typedNetworkStore?: TypedNetworkStore;

  /**
   * Stage E: per-case {@link TypedNetworkObserver}. Wired with the
   * configured LLM invoker. The adapter calls
   * `observer.extract(sessionText, sessionId)` per session at ingest.
   */
  typedNetworkObserver?: TypedNetworkObserver;

  /**
   * Stage E: per-case {@link TypedSpreadingActivation}. Pre-constructed
   * with default decay (0.5) and the typed-edge multipliers from
   * Hindsight §2.4.1. The adapter calls `spreading.spread(store, seedIds, options)`
   * at retrieval time.
   */
  typedNetworkSpreadingActivation?: TypedSpreadingActivation;

  /**
   * Stage E: variant in use ('minimal' | 'full' | 'production'). The
   * adapter uses this to gate which retrieval features run (minimal
   * does just bank routing; full adds spreading + 4-way RRF;
   * production adds LLM causal-edge extraction).
   */
  typedNetworkVariant?: 'minimal' | 'full' | 'production';
}

export const DEFAULT_LOCAL_CROSS_ENCODER_MODEL = 'cross-encoder/ms-marco-MiniLM-L-6-v2';

const sharedLocalRerankerServices = new Map<string, Promise<RerankerService>>();
const sharedRecallRerankers = new Map<string, Promise<unknown>>();

/**
 * Lazily construct a process-shared `RerankerService` backed by
 * `LocalCrossEncoderReranker` (works on `@framers/agentos@0.21.9+` with zero API keys).
 */
export async function getOrCreateSharedLocalRerankerService(
  modelId: string = DEFAULT_LOCAL_CROSS_ENCODER_MODEL,
): Promise<RerankerService> {
  const existing = sharedLocalRerankerServices.get(modelId);
  if (existing) return existing;

  const pending = (async () => {
    const rerankMod = (await import(
      '@framers/agentos/cognition/rag/reranking'
    )) as unknown as Record<string, unknown>;
    const LocalCtor = rerankMod.LocalCrossEncoderReranker as
      | (new (cfg: { providerId: string; defaultModelId: string }) => unknown)
      | undefined;
    if (typeof LocalCtor !== 'function') {
      throw new Error(
        'Installed @framers/agentos does not export LocalCrossEncoderReranker from @framers/agentos/cognition/rag/reranking',
      );
    }
    const svc = new RerankerService({
      config: {
        providers: [
          {
            providerId: 'local',
            defaultModelId: modelId,
          },
        ],
        defaultProviderId: 'local',
      },
    });
    const providerInstance = new LocalCtor({
      providerId: 'local',
      defaultModelId: modelId,
    });
    svc.registerProvider(
      providerInstance as unknown as Parameters<RerankerService['registerProvider']>[0],
    );
    return svc;
  })();

  pending.catch(() => {
    if (sharedLocalRerankerServices.get(modelId) === pending) {
      sharedLocalRerankerServices.delete(modelId);
    }
  });
  sharedLocalRerankerServices.set(modelId, pending);
  return pending;
}

/**
 * Lazily construct a process-shared worker-pooled `RecallReranker` when
 * `@framers/agentos >= 0.27.1` / `0.28.0` is installed; returns `null` on `0.21.9`
 * so callers fall back cleanly to `getOrCreateSharedLocalRerankerService`.
 */
export async function getOrCreateSharedRecallReranker(options?: {
  model?: string;
  maxCandidates?: number;
  timeoutMs?: number;
  concurrency?: number;
  memModuleOverride?: Record<string, unknown>;
}): Promise<{
  reranker: unknown;
  workerPoolSize: number;
  intraOpNumThreads: number;
} | null> {
  const memMod =
    options?.memModuleOverride ??
    ((await import('@framers/agentos/memory')) as unknown as Record<string, unknown>);
  const RecallRerankerCtor = memMod.RecallReranker as
    | (new (setting: Record<string, unknown>) => {
        start?: () => void;
        ready?: () => Promise<void>;
        close?: () => Promise<void>;
      })
    | undefined;
  const baseSetting = memMod.DEFAULT_LOCAL_RERANK_SETTING as
    | Record<string, unknown>
    | undefined;
  if (typeof RecallRerankerCtor !== 'function' || !baseSetting) {
    return null;
  }

  // Activate 2x1 ONNX worker pool automatically when 0.27.7+ symbols are present.
  const supports028Pool =
    typeof memMod.expandExchangeNeighbors === 'function' ||
    typeof memMod.expandNeighborTraces === 'function' ||
    typeof memMod.resolveRelativeDates === 'function';
  const workerPoolSize = supports028Pool ? 2 : 1;
  const intraOpNumThreads = 1;
  const maxCandidates = options?.maxCandidates ?? 30;
  const timeoutMs = options?.timeoutMs ?? 20_000;
  const requestedModel =
    typeof options?.model === 'string' && options.model.trim().length > 0
      ? options.model.trim()
      : undefined;
  const defaultBaseModel = String(baseSetting.model ?? 'local');
  const effectiveModel = requestedModel ?? defaultBaseModel;
  const cacheKey = options?.memModuleOverride
    ? ''
    : `${effectiveModel}:pool${workerPoolSize}:mc${maxCandidates}`;

  if (cacheKey && sharedRecallRerankers.has(cacheKey)) {
    const cached = await sharedRecallRerankers.get(cacheKey)!;
    return { reranker: cached, workerPoolSize, intraOpNumThreads };
  }

  const buildPromise = (async () => {
    const setting: Record<string, unknown> = {
      ...baseSetting,
      ...(requestedModel && requestedModel !== defaultBaseModel
        ? { model: requestedModel, revision: undefined }
        : {}),
      maxCandidates,
      timeoutMs,
      maxQueuedPasses: Math.max(8, (options?.concurrency ?? 4) * 2, workerPoolSize * 2),
      ...(supports028Pool ? { workerPoolSize, intraOpNumThreads } : {}),
    };
    const instance = new RecallRerankerCtor(setting);
    instance.start?.();
    if (typeof instance.ready === 'function') {
      await instance.ready();
    }
    return instance;
  })();

  if (cacheKey) {
    buildPromise.catch(() => {
      if (sharedRecallRerankers.get(cacheKey) === buildPromise) {
        sharedRecallRerankers.delete(cacheKey);
      }
    });
    sharedRecallRerankers.set(cacheKey, buildPromise);
  }

  const reranker = await buildPromise;
  return { reranker, workerPoolSize, intraOpNumThreads };
}

/**
 * Dispose any process-shared local rerankers (useful in tests or CLI shutdown).
 */
export async function disposeSharedLocalRerankers(): Promise<void> {
  const entries = [...sharedRecallRerankers.values()];
  sharedRecallRerankers.clear();
  sharedLocalRerankerServices.clear();
  await Promise.all(
    entries.map(async (p) => {
      const r = (await p.catch(() => null)) as { close?: () => Promise<void> } | null;
      await r?.close?.().catch(() => undefined);
    }),
  );
}

/**
 * Construct a {@link CognitiveMemoryManager} with real SQLite storage,
 * an in-memory vector store, and a char-hash (or injected) embedder.
 */
export async function createCognitiveManager(
  opts: CreateCognitiveManagerOptions,
): Promise<BenchCognitiveHandle> {
  if (!opts.embedder && opts.allowCharHashFallback !== true) {
    throw new SetupFaultError(
      'createCognitiveManager requires a real embedder for scored benchmark runs (pass --embedder-model or opts.embedder; set allowCharHashFallback: true only in offline unit tests or --dry-run).',
    );
  }
  const brain = await Brain.openSqlite(opts.brainPath);

  const knowledgeGraph = new SqlKnowledgeGraph(brain);
  await knowledgeGraph.initialize();

  const embeddingManager = opts.embedder ?? new CharHashEmbedder();
  const resolvedDimRaw = await Promise.resolve(
    embeddingManager.getEmbeddingDimension?.(),
  ).catch(() => undefined);
  const defaultEmbeddingDimension =
    typeof resolvedDimRaw === 'number' && Number.isInteger(resolvedDimRaw) && resolvedDimRaw > 0
      ? resolvedDimRaw
      : CHAR_HASH_DIM;

  const vectorStore = new InMemoryVectorStore();
  await vectorStore.initialize({
    id: 'bench-vector',
    type: 'in_memory',
    defaultEmbeddingDimension,
    similarityMetric: 'cosine',
  } as import('@framers/agentos/core/vector-store/IVectorStore').VectorStoreProviderConfig);

  const workingMemory = new MinimalWorkingMemoryBacking();
  await workingMemory.initialize(opts.agentId ?? 'bench-agent');

  const mood = opts.mood ?? NEUTRAL_MOOD;

  const cognitiveMechanisms = opts.disableMechanism
    ? ({ [opts.disableMechanism]: { enabled: false } } as
        import('@framers/agentos').CognitiveMemoryConfig['cognitiveMechanisms'])
    : undefined;

  // Wire an optional neural reranker ('cohere' or '$0' 'local' cross-encoder).
  let rerankerService: RerankerService | undefined;
  if (opts.reranker?.provider === 'cohere' && opts.reranker.apiKey) {
    rerankerService = new RerankerService({
      config: {
        providers: [
          {
            providerId: 'cohere',
            apiKey: opts.reranker.apiKey,
            defaultModelId: opts.reranker.model ?? 'rerank-v3.5',
          },
        ],
        defaultProviderId: 'cohere',
      },
    });
    rerankerService.registerProvider(
      new CohereReranker({
        providerId: 'cohere',
        apiKey: opts.reranker.apiKey,
        defaultModelId: opts.reranker.model ?? 'rerank-v3.5',
      }),
    );
  } else if (opts.reranker?.provider === 'local' && !opts.reranker.managedByTieredHybrid) {
    rerankerService = await getOrCreateSharedLocalRerankerService(
      opts.reranker.model ?? DEFAULT_LOCAL_CROSS_ENCODER_MODEL,
    );
  }

  // Stage E: build the typed-network LLM adapter once (used by both the
  // manager-config path below and the side-channel return-value exposures
  // for any consumer that wants direct access).
  const typedNetworkLLM: ITypedExtractionLLM | undefined = opts.typedNetwork
    ? {
        invoke: async ({ system, user }) =>
          opts.typedNetwork!.llmInvoker(system, user),
      }
    : undefined;
  // Map the bench's broader variant set (minimal | full | production) onto
  // the manager-config's narrower set (minimal | full). 'production' falls
  // back to 'full' inside the manager; the production-only causal-extraction
  // path still runs in the bench adapter via the side-channel.
  const managerVariant: 'minimal' | 'full' | undefined = opts.typedNetwork
    ? opts.typedNetwork.variant === 'minimal'
      ? 'minimal'
      : 'full'
    : undefined;

  const manager = new CognitiveMemoryManager();
  await manager.initialize({
    workingMemory,
    knowledgeGraph,
    vectorStore,
    embeddingManager,
    agentId: opts.agentId ?? 'bench-agent',
    traits: opts.traits ?? NEUTRAL_TRAITS,
    moodProvider: () => mood,
    featureDetectionStrategy: 'keyword',
    brain,
    cognitiveMechanisms,
    rerankerService,
    featureDetectionLlmInvoker: opts.hydeLlmInvoker,
    observer: opts.observerReflectorLlmInvoker
      ? { llmInvoker: opts.observerReflectorLlmInvoker }
      : undefined,
    reflector: opts.observerReflectorLlmInvoker
      ? { llmInvoker: opts.observerReflectorLlmInvoker }
      : undefined,
    // Consolidation loop would spawn timers we don't want in a
    // short-lived per-case run. Disable it for benchmark cases.
    consolidation: { enabled: false } as unknown as import('@framers/agentos').CognitiveMemoryConfig['consolidation'],
    // Step 13: opt-in to graph activation wire-up.
    enableGraphActivation: opts.enableGraphActivation ?? false,
    // Stage E: wire typed-network into the manager when --typed-network is set.
    // The manager owns retrieve() lifecycle (delegates to TypedNetworkRetriever).
    // extractAtEncode is intentionally LEFT OFF (default false): the bench
    // adapter (LongMemEvalS) drives extraction at session boundaries, and
    // setting extractAtEncode=true would double-extract on every encode call,
    // burning N+1 LLM roundtrips per session for no benefit.
    typedNetwork:
      typedNetworkLLM && managerVariant
        ? { variant: managerVariant, observerLLM: typedNetworkLLM }
        : undefined,
  });

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      await brain.close?.();
    } catch {
      /* already closed */
    }
    await fs.rm(opts.brainPath, { force: true }).catch(() => {});
  };

  // Step-9: wire fact-graph ingest when the invoker is provided.
  // Per-case FactStore is ephemeral — lives as long as the handle.
  const factStore = opts.factExtractorLlmInvoker ? new FactStore() : undefined;
  const factExtractor = opts.factExtractorLlmInvoker
    ? new FactExtractor({
        llmInvoker: opts.factExtractorLlmInvoker,
        cacheFingerprint: `fact-graph-ingest:${DEFAULT_SMALL_MODEL}:v1`,
      })
    : undefined;

  // Stage E: expose the manager's typed-network components via the return
  // value for any consumer that wants direct access (e.g. a bench adapter
  // running the production-variant causal-extraction path or inspecting
  // intermediate state). The manager owns the lifecycle for the
  // minimal/full variants; the side-channel returns the same instances so
  // there's no state divergence.
  const typedNetworkStore = manager.getTypedNetworkStore() ?? undefined;
  const typedNetworkObserver = manager.getTypedNetworkObserver() ?? undefined;
  const typedNetworkSpreadingActivation =
    manager.getTypedSpreadingActivation() ?? undefined;
  const typedNetworkVariant = opts.typedNetwork?.variant;

  return {
    manager,
    brain,
    close,
    factStore,
    factExtractor,
    typedNetworkStore,
    typedNetworkObserver,
    typedNetworkSpreadingActivation,
    typedNetworkVariant,
  };
}
