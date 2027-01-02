#!/usr/bin/env node
/**
 * @file run-stacked-graphrag-ablation.mjs
 * @license Apache-2.0
 * @description Controlled 4-arm matched-model ablation on LoCoMo (`seed: 20261228`)
 * comparing how Dense Recall, Stacked GraphRAG (Layer 1 ACT-R Entity-Graph Spreading
 * Activation + Layer 2 Per-Scope GraphRAGEngine), Hybrid Recall (BM25 + Dense RRF +
 * Pooled Local MiniLM-L6 ONNX Cross-Encoder + ±1 Neighbor Expansion), and the Unified
 * Hybrid + Stacked GraphRAG pipeline compose inside `@framers/agentos`'s production
 * `CognitiveMemoryManager.assembleForPrompt()` recall pipeline.
 *
 * Four matched arms:
 *   1. `dense_only`                      — `retrieval: 'dense'`, `rerank: 'none'`, graph off
 *   2. `dense_stacked_graphrag`          — `retrieval: 'dense'`, `rerank: 'none'`, `enableGraphActivation: true`, `graphRag: { enabled: true }`
 *   3. `hybrid_local_rerank`             — `retrieval: 'hybrid'`, `rerank: 'local'`, `neighborExpansion: ±1`, graph off
 *   4. `unified_hybrid_stacked_graphrag` — `retrieval: 'hybrid'`, `rerank: 'local'`, `neighborExpansion: ±1`, `enableGraphActivation: true`, `graphRag: { enabled: true }`
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  RUBRIC_VERSION,
  buildChatCompletionParams,
  buildJudgePrompt,
  computeUsd,
  mean,
  parseJudgeReply,
  percentile,
  requireEnv,
  resolvePrice,
  writeRunJson,
} from './_shared/harness.mjs';
import {
  LOCOMO_CATEGORY_SLUGS,
  bootstrapAccuracyCI,
  exactBinomialTwoSidedP,
  parseLocomoConversations,
  selectStratifiedLocomoSlice,
  wilsonInterval95,
} from './_shared/locomo.mjs';
import { computeCohensKappa, createSpendLedger, PINNED_LOCAL_RERANK_PRESET } from './run-gmi-vs-agent-eval.mjs';
import {
  MinimalWorkingMemoryBacking,
  NEUTRAL_MOOD,
  NEUTRAL_TRAITS,
  buildAgentosLocomoBatchItems,
  buildLocomoReaderPrompt,
  collectConversationSpeakers,
  loadAgentosVendorRuntime,
  safeCloseResource,
} from './run-locomo-vendors.mjs';
import { createVendorLoader } from './run-persona-vendors.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..');

export const RECEIPT_SCHEMA_VERSION = 'agentos-bench-receipt/2026-12.5';
export const BENCHMARK_RECEIPT_ID = 'stacked-graphrag-4arm-ablation';

export const ABLATION_ARM_IDS = Object.freeze([
  'dense_only',
  'dense_stacked_graphrag',
  'hybrid_local_rerank',
  'unified_hybrid_stacked_graphrag',
]);

export const ABLATION_ARM_SPECS = Object.freeze({
  dense_only: Object.freeze({
    label: 'Dense Cognitive Only',
    retrieval: 'dense',
    useLocalRerank: false,
    useNeighborExpansion: false,
    enableGraphActivation: false,
    enableGraphRag: false,
  }),
  dense_stacked_graphrag: Object.freeze({
    label: 'Dense + Stacked GraphRAG (Layer 1 + Layer 2)',
    retrieval: 'dense',
    useLocalRerank: false,
    useNeighborExpansion: false,
    enableGraphActivation: true,
    enableGraphRag: true,
  }),
  hybrid_local_rerank: Object.freeze({
    label: 'Hybrid Recall Only (BM25 + Dense + Local ONNX Rerank)',
    retrieval: 'hybrid',
    useLocalRerank: true,
    useNeighborExpansion: true,
    enableGraphActivation: false,
    enableGraphRag: false,
  }),
  unified_hybrid_stacked_graphrag: Object.freeze({
    label: 'Unified Hybrid Recall + Stacked GraphRAG',
    retrieval: 'hybrid',
    useLocalRerank: true,
    useNeighborExpansion: true,
    enableGraphActivation: true,
    enableGraphRag: true,
  }),
});

export const DEFAULT_DATASET_PATH = 'data/locomo/locomo10.json';
export const DEFAULT_READER_MODEL = 'gpt-4o-2024-08-06';
export const DEFAULT_EMBEDDER_MODEL = 'text-embedding-3-small';
export const DEFAULT_STRICT_JUDGE = 'gpt-4o-2024-08-06';
export const DEFAULT_LENIENT_JUDGE = 'gpt-4o-mini-2024-07-18';
export const DEFAULT_PER_CATEGORY = 20;
export const DEFAULT_SEED = 20261228;
export const DEFAULT_TOP_K = 16;
export const DEFAULT_TOKEN_BUDGET = 3200;
export const DEFAULT_MAX_USD = 6.0;
export const DEFAULT_CONCURRENCY = 4;
export const DEFAULT_OUTPUT_PATH = 'results/2027-01/stacked-graphrag-4arm-ablation.json';

const round6 = (n) => Number((Number(n) || 0).toFixed(6));
const pct2 = (n) => Number(((Number(n) || 0) * 100).toFixed(2));

export function parseStackedGraphRagArgs(argv) {
  const args = {
    dataset: DEFAULT_DATASET_PATH,
    reader: DEFAULT_READER_MODEL,
    embedder: DEFAULT_EMBEDDER_MODEL,
    strictJudge: DEFAULT_STRICT_JUDGE,
    lenientJudge: DEFAULT_LENIENT_JUDGE,
    arms: [...ABLATION_ARM_IDS],
    perCategory: DEFAULT_PER_CATEGORY,
    full: false,
    seed: DEFAULT_SEED,
    topK: DEFAULT_TOP_K,
    tokenBudget: DEFAULT_TOKEN_BUDGET,
    concurrency: DEFAULT_CONCURRENCY,
    maxUsd: DEFAULT_MAX_USD,
    agentosGitSha: null,
    output: DEFAULT_OUTPUT_PATH,
    help: false,
  };

  const nextVal = (i, flag) => {
    if (i + 1 >= argv.length) throw new Error(`Flag ${flag} requires a value`);
    return argv[i + 1];
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      args.help = true;
    } else if (arg === '--dataset') {
      args.dataset = nextVal(i, arg).trim();
      i += 1;
    } else if (arg === '--reader') {
      args.reader = nextVal(i, arg).trim();
      i += 1;
    } else if (arg === '--embedder') {
      args.embedder = nextVal(i, arg).trim();
      i += 1;
    } else if (arg === '--strict-judge') {
      args.strictJudge = nextVal(i, arg).trim();
      i += 1;
    } else if (arg === '--lenient-judge') {
      args.lenientJudge = nextVal(i, arg).trim();
      i += 1;
    } else if (arg === '--arms') {
      const list = nextVal(i, arg)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (list.length === 0) throw new Error('--arms cannot be empty');
      for (const id of list) {
        if (!ABLATION_ARM_IDS.includes(id)) {
          throw new Error(`Unknown arm '${id}'. Expected subset of: ${ABLATION_ARM_IDS.join(', ')}`);
        }
      }
      args.arms = [...new Set(list)];
      i += 1;
    } else if (arg === '--per-category') {
      const n = Number(nextVal(i, arg));
      if (!Number.isInteger(n) || n < 1 || n > 500) {
        throw new Error(`--per-category must be an integer in 1..500, got '${argv[i + 1]}'`);
      }
      args.perCategory = n;
      i += 1;
    } else if (arg === '--full') {
      args.full = true;
    } else if (arg === '--seed') {
      const n = Number(nextVal(i, arg));
      if (!Number.isInteger(n)) throw new Error(`--seed must be an integer, got '${argv[i + 1]}'`);
      args.seed = n;
      i += 1;
    } else if (arg === '--top-k') {
      const n = Number(nextVal(i, arg));
      if (!Number.isInteger(n) || n < 1 || n > 100) {
        throw new Error(`--top-k must be an integer in 1..100, got '${argv[i + 1]}'`);
      }
      args.topK = n;
      i += 1;
    } else if (arg === '--token-budget') {
      const n = Number(nextVal(i, arg));
      if (!Number.isInteger(n) || n < 400 || n > 32000) {
        throw new Error(`--token-budget must be an integer in 400..32000, got '${argv[i + 1]}'`);
      }
      args.tokenBudget = n;
      i += 1;
    } else if (arg === '--concurrency') {
      const n = Number(nextVal(i, arg));
      if (!Number.isInteger(n) || n < 1 || n > 16) {
        throw new Error(`--concurrency must be an integer in 1..16, got '${argv[i + 1]}'`);
      }
      args.concurrency = n;
      i += 1;
    } else if (arg === '--max-usd') {
      const n = Number(nextVal(i, arg));
      if (!Number.isFinite(n) || n <= 0) {
        throw new Error(`--max-usd must be a positive number, got '${argv[i + 1]}'`);
      }
      args.maxUsd = n;
      i += 1;
    } else if (arg === '--agentos-git-sha') {
      const sha = nextVal(i, arg).trim();
      if (!/^[0-9a-f]{40}$/.test(sha)) {
        throw new Error(`--agentos-git-sha must be a lowercase 40-char hex SHA, got '${sha}'`);
      }
      args.agentosGitSha = sha;
      i += 1;
    } else if (arg === '--output') {
      args.output = nextVal(i, arg).trim();
      i += 1;
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  return args;
}

async function mapConcurrent(items, limit, worker) {
  const out = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) break;
      out[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return out;
}

function embeddingDimsOf(modelId) {
  return String(modelId).includes('3-large') ? 3072 : 1536;
}

/**
 * Shared SHA-256 embedding memoizer across arms so identical conversation chunks
 * and identical queries pay OpenAI embedding fees once per run while still attributing
 * exact logical embedding token/USD footprints to each arm independently.
 */
export function createSharedCachingEmbedder({ rawEmbedBatchFn, embedModel, spendLedger }) {
  const vectorByHash = new Map();
  let actualApiUsd = 0;
  let actualApiTokens = 0;

  function hashText(text) {
    return createHash('sha256').update(`${embedModel}\0${text}`, 'utf8').digest('hex');
  }

  function makeArmEmbedder(armAccounting) {
    return {
      async generateEmbeddings({ texts }) {
        const list = Array.isArray(texts) ? texts.map((t) => String(t ?? '')) : [String(texts ?? '')];
        if (list.length === 0) return { embeddings: [], modelId: embedModel };

        const missing = [];
        const missingHashes = new Set();
        for (const text of list) {
          const h = hashText(text);
          if (!vectorByHash.has(h) && !missingHashes.has(h)) {
            missingHashes.add(h);
            missing.push({ text, hash: h });
          }
        }

        if (missing.length > 0) {
          const BATCH = 96;
          for (let offset = 0; offset < missing.length; offset += BATCH) {
            const slice = missing.slice(offset, offset + BATCH);
            const estTokens = slice.reduce(
              (acc, s) => acc + Math.max(1, Math.ceil(s.text.length / 3)),
              0,
            );
            const release = spendLedger.reserve(
              computeUsd(embedModel, estTokens, 0),
              'embed-batch',
            );
            let res;
            let tok = 0;
            let usd = 0;
            try {
              res = await rawEmbedBatchFn(slice.map((x) => x.text));
              tok = Number(res.tokensIn) || 0;
              usd = computeUsd(embedModel, tok, 0);
            } finally {
              release();
            }
            const vectors = res.embeddings;
            actualApiTokens += tok;
            actualApiUsd += usd;
            spendLedger.addRuntime(usd, 'embed-batch');
            const perCharTok =
              tok > 0
                ? tok / Math.max(1, slice.reduce((acc, s) => acc + Math.max(1, s.text.length), 0))
                : 0.25;
            for (let j = 0; j < slice.length; j += 1) {
              vectorByHash.set(slice[j].hash, {
                vector: vectors[j],
                estTokens: Math.max(1, Math.round(Math.max(1, slice[j].text.length) * perCharTok)),
              });
            }
          }
        }

        let logicalTokens = 0;
        const embeddings = list.map((text) => {
          const entry = vectorByHash.get(hashText(text));
          logicalTokens += entry?.estTokens ?? Math.max(1, Math.ceil(text.length / 4));
          return entry.vector;
        });

        armAccounting.logicalEmbeddingTokensIn += logicalTokens;
        armAccounting.logicalEmbeddingUsd += computeUsd(embedModel, logicalTokens, 0);
        armAccounting.embeddingCalls += 1;

        return {
          embeddings,
          modelId: embedModel,
          providerId: 'openai',
          usage: { inputTokens: logicalTokens, totalTokens: logicalTokens },
        };
      },
      async checkHealth() {
        return { isHealthy: true };
      },
    };
  }

  return {
    makeArmEmbedder,
    snapshotActualSpend() {
      return {
        actualEmbeddingTokensIn: actualApiTokens,
        actualEmbeddingUsd: round6(actualApiUsd),
        cachedUniqueTexts: vectorByHash.size,
      };
    },
  };
}

export function summarizeAblationArm({ armId, spec, cases, ingestStats }) {
  const summarizeJudge = (judgeKey, judgeModel) => {
    const indicators = cases.map((c) => (c[judgeKey]?.passed ? 1 : 0));
    const n = indicators.length;
    const passed = indicators.reduce((a, b) => a + b, 0);
    const acc = n > 0 ? passed / n : 0;
    const wilson = wilsonInterval95(passed, n);
    const boot = bootstrapAccuracyCI(indicators, { resamples: 10000, seed: 42 });

    const byCategory = {};
    for (const slug of LOCOMO_CATEGORY_SLUGS) {
      const catCases = cases.filter((c) => c.type === slug);
      const catInd = catCases.map((c) => (c[judgeKey]?.passed ? 1 : 0));
      const catN = catInd.length;
      const catPassed = catInd.reduce((a, b) => a + b, 0);
      const catAcc = catN > 0 ? catPassed / catN : 0;
      const catW = wilsonInterval95(catPassed, catN);
      byCategory[slug] = {
        total: catN,
        passed: catPassed,
        accuracyPct: pct2(catAcc),
        wilson95Pct: [pct2(catW.lower), pct2(catW.upper)],
      };
    }

    return {
      judgeModel,
      total: n,
      passed,
      accuracyPct: pct2(acc),
      wilson95Pct: [pct2(wilson.lower), pct2(wilson.upper)],
      bootstrap95Pct: [pct2(boot.ciLo), pct2(boot.ciHi)],
      byCategory,
    };
  };

  const dualIndicators = cases.map((c) => (c.strict?.passed && c.lenient?.passed ? 1 : 0));
  const dualPassed = dualIndicators.reduce((a, b) => a + b, 0);
  const n = cases.length;
  const dualW = wilsonInterval95(dualPassed, n);

  const recallMsList = cases.map((c) => c.retrieveLatencyMs).sort((a, b) => a - b);
  const queryMsList = cases.map((c) => c.queryLatencyMs).sort((a, b) => a - b);
  const graphLegMsList = cases
    .map((c) => c.recallLegs?.find((l) => l.leg === 'graph_rag')?.ms)
    .filter((v) => typeof v === 'number')
    .sort((a, b) => a - b);

  const readerUsd = cases.reduce((acc, c) => acc + (c.readerUsd ?? 0), 0);
  const logicalTotalUsd = readerUsd + ingestStats.logicalEmbeddingUsd;

  return {
    armId,
    label: spec.label,
    configuration: { ...spec },
    strictJudge: summarizeJudge('strict', cases[0]?.strict?.judgeModel ?? DEFAULT_STRICT_JUDGE),
    lenientJudge: summarizeJudge('lenient', cases[0]?.lenient?.judgeModel ?? DEFAULT_LENIENT_JUDGE),
    strictDualConsensus: {
      total: n,
      passed: dualPassed,
      accuracyPct: pct2(n > 0 ? dualPassed / n : 0),
      wilson95Pct: [pct2(dualW.lower), pct2(dualW.upper)],
    },
    interJudgeCohensKappa: computeCohensKappa(
      cases.map((c) => (c.strict?.passed ? 'pass' : 'fail')),
      cases.map((c) => (c.lenient?.passed ? 'pass' : 'fail')),
    ),
    latency: {
      totalIngestMs: round6(ingestStats.totalIngestMs),
      meanRetrieveMs: round6(mean(recallMsList)),
      p50RetrieveMs: round6(percentile(recallMsList, 50)),
      p95RetrieveMs: round6(percentile(recallMsList, 95)),
      meanGraphRagLegMs: graphLegMsList.length > 0 ? round6(mean(graphLegMsList)) : null,
      p50GraphRagLegMs: graphLegMsList.length > 0 ? round6(percentile(graphLegMsList, 50)) : null,
      meanQueryEndToEndMs: round6(mean(queryMsList)),
      p50QueryEndToEndMs: round6(percentile(queryMsList, 50)),
      p95QueryEndToEndMs: round6(percentile(queryMsList, 95)),
    },
    cost: {
      logicalEmbeddingTokensIn: ingestStats.logicalEmbeddingTokensIn,
      logicalEmbeddingUsd: round6(ingestStats.logicalEmbeddingUsd),
      readerUsd: round6(readerUsd),
      logicalTotalUsd: round6(logicalTotalUsd),
      meanUsdPerQuestion: n > 0 ? round6(logicalTotalUsd / n) : 0,
    },
  };
}

export async function runStackedGraphRagAblation(argv = [], overrides = {}) {
  const args = parseStackedGraphRagArgs(argv);
  if (args.help) return { help: true, args };

  for (const modelId of [args.reader, args.embedder, args.strictJudge, args.lenientJudge]) {
    if (!resolvePrice(modelId)) {
      throw new Error(`Unpriced model '${modelId}'; register pricing in vendors/_shared/harness.mjs`);
    }
  }

  const spendLedger = createSpendLedger(args.maxUsd);
  const startedAt = new Date().toISOString();
  const runId = `stacked-graphrag-4arm--${startedAt.replace(/[:.]/g, '-')}`;

  const datasetAbs = path.resolve(REPO_ROOT, args.dataset);
  if (!overrides.conversations && !existsSync(datasetAbs)) {
    throw new Error(`LoCoMo dataset not found at ${datasetAbs}`);
  }
  const parsedDataset = overrides.conversations
    ? { conversations: overrides.conversations }
    : parseLocomoConversations(JSON.parse(await fs.readFile(datasetAbs, 'utf8')));
  const conversations = parsedDataset.conversations;
  const selectedCases = selectStratifiedLocomoSlice(conversations, {
    perCategory: args.perCategory,
    seed: args.seed,
    full: args.full,
  });

  const casesByConv = new Map();
  for (const qa of selectedCases) {
    const arr = casesByConv.get(qa.conversationId) ?? [];
    arr.push(qa);
    casesByConv.set(qa.conversationId, arr);
  }

  let agentosRuntime = overrides.agentosRuntime ?? null;
  let openaiClient = overrides.openaiClient ?? null;
  let installedVersion = overrides.agentosVersion ?? '0.0.0';

  if (!agentosRuntime) {
    const loader = createVendorLoader(REPO_ROOT, 'agentos');
    agentosRuntime = await loadAgentosVendorRuntime(loader, REPO_ROOT);
    const memMod = await loader.importModule('@framers/agentos/memory').catch(() => ({}));
    if (typeof memMod.extractEntities === 'function' && !agentosRuntime.extractEntities) {
      agentosRuntime = { ...agentosRuntime, extractEntities: memMod.extractEntities };
    }
    const pkgRaw = await fs.readFile(
      path.join(REPO_ROOT, 'vendors/agentos/node_modules/@framers/agentos/package.json'),
      'utf8',
    );
    installedVersion = JSON.parse(pkgRaw).version ?? '0.0.0';
    const OpenAIMod = await loader.importModule('openai');
    const OpenAICtor = OpenAIMod.default ?? OpenAIMod.OpenAI ?? OpenAIMod;
    const apiKey = requireEnv('OPENAI_API_KEY', 'Stacked GraphRAG 4-arm ablation');
    openaiClient = new OpenAICtor({ apiKey });
  }

  const rawEmbedBatchFn =
    overrides.rawEmbedBatchFn ??
    (async (texts) => {
      const res = await openaiClient.embeddings.create({
        model: args.embedder,
        input: texts,
      });
      return {
        embeddings: res.data.map((d) => d.embedding),
        tokensIn: Number(res?.usage?.prompt_tokens ?? res?.usage?.total_tokens ?? 0) || 0,
      };
    });

  const chatCallFn =
    overrides.chatCallFn ??
    (async ({ model, system, user, maxTokens = 400 }) => {
      const params = buildChatCompletionParams({
        model,
        ...(system ? { system } : {}),
        user,
        maxTokens,
        temperature: 0,
      });
      const res = await openaiClient.chat.completions.create(params);
      return {
        text: res?.choices?.[0]?.message?.content ?? '',
        tokensIn: Number(res?.usage?.prompt_tokens ?? 0) || 0,
        tokensOut: Number(res?.usage?.completion_tokens ?? 0) || 0,
      };
    });

  const sharedEmbedderPool = createSharedCachingEmbedder({
    rawEmbedBatchFn,
    embedModel: args.embedder,
    spendLedger,
  });

  const resultsByArm = new Map();
  const ingestStatsByArm = new Map();

  for (const armId of args.arms) {
    const spec = ABLATION_ARM_SPECS[armId];
    const armAccounting = {
      totalIngestMs: 0,
      logicalEmbeddingTokensIn: 0,
      logicalEmbeddingUsd: 0,
      embeddingCalls: 0,
    };
    const armEmbedder = sharedEmbedderPool.makeArmEmbedder(armAccounting);
    const armCasesOut = [];

    for (let convIdx = 0; convIdx < conversations.length; convIdx += 1) {
      const conv = conversations[convIdx];
      const convQuestions = casesByConv.get(conv.conversationId) ?? [];
      if (convQuestions.length === 0) continue;

      spendLedger.assertWithinCap(`${armId}:${conv.conversationId}:ingest`);

      let storeHandle;
      if (overrides.createArmStore) {
        storeHandle = await overrides.createArmStore({
          armId,
          spec,
          conv,
          args,
          armEmbedder,
          armAccounting,
        });
      } else {
        const {
          Brain,
          SqlKnowledgeGraph,
          InMemoryVectorStore,
          CognitiveMemoryManager,
          FACTUAL_SCORING_WEIGHTS,
          chunkConversationExchanges,
          DEFAULT_LOCAL_RERANK_SETTING,
        } = agentosRuntime;

        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), `agentos-graphrag-${armId}-`));
        const brainPath = path.join(tmpDir, `${randomUUID()}.sqlite`);
        let brain = null;
        let manager = null;

        try {
          brain = await Brain.openSqlite(brainPath);
          const knowledgeGraph = new SqlKnowledgeGraph(brain);
          await knowledgeGraph.initialize();

          const vectorStore = new InMemoryVectorStore();
          await vectorStore.initialize({
            id: `vec-${armId}-${convIdx}`,
            type: 'in_memory',
            defaultEmbeddingDimension: embeddingDimsOf(args.embedder),
            similarityMetric: 'cosine',
          });

          const workingMemory = new MinimalWorkingMemoryBacking();
          await workingMemory.initialize(`bench-${armId}`);

          const baseLocal = DEFAULT_LOCAL_RERANK_SETTING ?? PINNED_LOCAL_RERANK_PRESET;
          const rerankOpt = spec.useLocalRerank
            ? {
                kind: 'local',
                model: baseLocal.model,
                revision: baseLocal.revision,
                maxCandidates: 32,
                timeoutMs: 15_000,
                workerPoolSize: 2,
                intraOpNumThreads: 1,
              }
            : 'none';

          manager = new CognitiveMemoryManager();
          await manager.initialize({
            workingMemory,
            knowledgeGraph,
            vectorStore,
            embeddingManager: armEmbedder,
            agentId: `bench-${armId}`,
            traits: NEUTRAL_TRAITS,
            moodProvider: () => NEUTRAL_MOOD,
            featureDetectionStrategy: 'keyword',
            brain,
            consolidation: { enabled: false },
            enableGraphActivation: spec.enableGraphActivation,
            ...(spec.enableGraphRag
              ? {
                  graphRag: {
                    enabled: true,
                    topK: 10,
                    weight: 0.25,
                    minRelevance: 0.25,
                    includeContext: true,
                    queryTimeoutMs: 15_000,
                  },
                }
              : {}),
            recall: {
              capture: 'metadata',
              retrieval: spec.retrieval,
              maxTraces: args.topK,
              budget: { totalTokens: args.tokenBudget },
              rerank: rerankOpt,
              ...(spec.useNeighborExpansion
                ? {
                    neighborExpansion: {
                      window: 1,
                      maxSeedHits: 4,
                      maxNeighborSlots: 4,
                    },
                  }
                : {}),
            },
          });

          const knownSpeakers = collectConversationSpeakers(conv.sessions);
          const { items, retrievalAnchorMs } = buildAgentosLocomoBatchItems(conv.sessions, {
            chunkConversationExchanges,
            knownSpeakers,
            neighborWindow: spec.useNeighborExpansion ? 1 : 0,
            temporalHeaders: true,
          });

          const extractEntitiesFn = agentosRuntime.extractEntities;
          const scopedItems = items.map((it) => ({
            ...it,
            options: {
              ...(it.options ?? {}),
              scope: 'user',
              scopeId: 'bench',
              ...(spec.enableGraphActivation && typeof extractEntitiesFn === 'function'
                ? { entities: extractEntitiesFn(it.input) }
                : {}),
            },
          }));

          const tIngest0 = performance.now();
          if (scopedItems.length > 0) {
            await manager.encodeBatch(scopedItems, {
              batchSize: 64,
              skipGraphCopy: !spec.enableGraphActivation && !spec.enableGraphRag,
              skipAsyncSupersession: true,
            });
          }
          armAccounting.totalIngestMs += performance.now() - tIngest0;

          storeHandle = {
            async retrieveBlock(question) {
              const assembled = await manager.assembleForPrompt(
                question,
                args.tokenBudget,
                NEUTRAL_MOOD,
                {
                  scopes: [{ scope: 'user', scopeId: 'bench' }],
                  topK: args.topK,
                  neutralMood: true,
                  scoringWeights: FACTUAL_SCORING_WEIGHTS,
                  at: retrievalAnchorMs,
                  orderOutput: 'chronological',
                },
              );
              return {
                contextText: String(assembled?.contextText ?? '').trim(),
                capture: assembled?.capture ?? null,
              };
            },
            async close() {
              await safeCloseResource(manager, 'shutdown');
              await safeCloseResource(brain, 'close');
              await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
            },
          };
        } catch (err) {
          await safeCloseResource(manager, 'shutdown');
          await safeCloseResource(brain, 'close');
          await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
          throw err;
        }
      }

      try {
        const convRows = await mapConcurrent(convQuestions, args.concurrency, async (qaCase) => {
          spendLedger.assertWithinCap(`${armId}:${qaCase.id}:retrieve`);
          const tRet0 = performance.now();
          const recalled = await storeHandle.retrieveBlock(qaCase.question);
          const retrieveLatencyMs = Number((performance.now() - tRet0).toFixed(2));

          const excerpts = recalled.contextText
            ? [{ content: recalled.contextText, score: 1 }]
            : [];
          const systemPrompt = buildLocomoReaderPrompt({
            questionDate: '',
            excerpts,
          });

          const estReaderIn = Math.max(64, Math.ceil((systemPrompt.length + qaCase.question.length) / 3));
          const releaseReader = spendLedger.reserve(
            computeUsd(args.reader, estReaderIn, 400),
            `${armId}:${qaCase.id}:reader`,
          );
          const tRead0 = performance.now();
          let readerRes;
          try {
            readerRes = await chatCallFn({
              model: args.reader,
              system: systemPrompt,
              user: qaCase.question,
              maxTokens: 400,
            });
          } finally {
            releaseReader();
          }
          const readerLatencyMs = Number((performance.now() - tRead0).toFixed(2));
          const readerUsd = computeUsd(args.reader, readerRes.tokensIn, readerRes.tokensOut);
          spendLedger.addRuntime(readerUsd, `${armId}:${qaCase.id}:reader`);

          const judgePrompt = buildJudgePrompt(
            qaCase.rubricType,
            qaCase.question,
            qaCase.expected,
            readerRes.text,
            qaCase.abstention,
          );

          const estJudgeIn = Math.max(64, Math.ceil(judgePrompt.length / 3));
          const releaseJudge = spendLedger.reserve(
            computeUsd(args.strictJudge, estJudgeIn, 120) +
              computeUsd(args.lenientJudge, estJudgeIn, 120),
            `${armId}:${qaCase.id}:judge`,
          );
          let strictRaw;
          let lenientRaw;
          try {
            [strictRaw, lenientRaw] = await Promise.all([
              chatCallFn({ model: args.strictJudge, user: judgePrompt, maxTokens: 120 }),
              chatCallFn({ model: args.lenientJudge, user: judgePrompt, maxTokens: 120 }),
            ]);
          } finally {
            releaseJudge();
          }
          const strictUsd = computeUsd(args.strictJudge, strictRaw.tokensIn, strictRaw.tokensOut);
          const lenientUsd = computeUsd(args.lenientJudge, lenientRaw.tokensIn, lenientRaw.tokensOut);
          spendLedger.addJudge(strictUsd + lenientUsd, `${armId}:${qaCase.id}:judge`);

          const strictParsed = parseJudgeReply(strictRaw.text);
          const lenientParsed = parseJudgeReply(lenientRaw.text);

          return {
            caseId: qaCase.id,
            conversationId: qaCase.conversationId,
            type: qaCase.type,
            rubricType: qaCase.rubricType,
            question: qaCase.question,
            expected: qaCase.expected,
            reply: readerRes.text,
            retrieveLatencyMs,
            readerLatencyMs,
            queryLatencyMs: Number((retrieveLatencyMs + readerLatencyMs).toFixed(2)),
            readerUsd: round6(readerUsd),
            recallLegs: recalled.capture?.legs ?? null,
            recallTimings: recalled.capture?.timings ?? null,
            strict: {
              judgeModel: args.strictJudge,
              passed: Boolean(strictParsed.correct),
              explanation: String(strictRaw.text ?? '').trim(),
              usd: round6(strictUsd),
            },
            lenient: {
              judgeModel: args.lenientJudge,
              passed: Boolean(lenientParsed.correct),
              explanation: String(lenientRaw.text ?? '').trim(),
              usd: round6(lenientUsd),
            },
          };
        });

        armCasesOut.push(...convRows);
      } finally {
        await storeHandle.close();
      }
    }

    resultsByArm.set(armId, armCasesOut);
    ingestStatsByArm.set(armId, armAccounting);
  }

  const armsSummary = {};
  for (const armId of args.arms) {
    armsSummary[armId] = summarizeAblationArm({
      armId,
      spec: ABLATION_ARM_SPECS[armId],
      cases: resultsByArm.get(armId) ?? [],
      ingestStats: ingestStatsByArm.get(armId),
    });
  }

  const computePairMcNemar = (armAId, armBId) => {
    const aList = resultsByArm.get(armAId);
    const bList = resultsByArm.get(armBId);
    if (!aList || !bList || aList.length !== bList.length) return null;
    const bById = new Map(bList.map((c) => [c.caseId, c]));
    let aOnly = 0;
    let bOnly = 0;
    let both = 0;
    let neither = 0;
    for (const a of aList) {
      const b = bById.get(a.caseId);
      if (!b) continue;
      const ap = Boolean(a.strict?.passed);
      const bp = Boolean(b.strict?.passed);
      if (ap && bp) both += 1;
      else if (ap && !bp) aOnly += 1;
      else if (!ap && bp) bOnly += 1;
      else neither += 1;
    }
    return {
      armA: armAId,
      armB: armBId,
      bothPass: both,
      armAOnlyPass: aOnly,
      armBOnlyPass: bOnly,
      neitherPass: neither,
      mcnemarExactTwoSidedP: round6(exactBinomialTwoSidedP(aOnly, bOnly)),
    };
  };

  const completedAt = new Date().toISOString();
  const ledgerSnap = spendLedger.snapshot();

  const receipt = {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    benchmarkId: BENCHMARK_RECEIPT_ID,
    rubricVersion: RUBRIC_VERSION,
    runId,
    startedAt,
    completedAt,
    runtimeEnvironment: {
      agentosVersion: installedVersion,
      ...(args.agentosGitSha ? { agentosGitSha: args.agentosGitSha } : {}),
      nodeVersion: process.version,
    },
    evaluationProtocol: {
      dataset: 'LoCoMo (Maharana et al., ACL 2024)',
      seed: args.seed,
      perCategory: args.full ? 'full' : args.perCategory,
      totalQuestionsPerArm: selectedCases.length,
      matchedReader: args.reader,
      matchedEmbedder: args.embedder,
      strictJudge: args.strictJudge,
      lenientJudge: args.lenientJudge,
      topK: args.topK,
      tokenBudget: args.tokenBudget,
      localCrossEncoder: PINNED_LOCAL_RERANK_PRESET.model,
      localCrossEncoderRevision: PINNED_LOCAL_RERANK_PRESET.revision,
    },
    spendSummary: {
      runtimeUsd: round6(ledgerSnap.runtimeUsd),
      judgeUsd: round6(ledgerSnap.judgeUsd),
      totalUsd: round6(ledgerSnap.totalUsd),
      maxUsdCap: ledgerSnap.maxUsd,
      sharedEmbeddingCache: sharedEmbedderPool.snapshotActualSpend(),
    },
    arms: armsSummary,
    pairedComparisons: {
      hybridVsDenseGraphRag: computePairMcNemar('hybrid_local_rerank', 'dense_stacked_graphrag'),
      unifiedVsHybridOnly: computePairMcNemar('unified_hybrid_stacked_graphrag', 'hybrid_local_rerank'),
      unifiedVsDenseOnly: computePairMcNemar('unified_hybrid_stacked_graphrag', 'dense_only'),
    },
    casesByArm: Object.fromEntries([...resultsByArm.entries()]),
  };

  if (args.output) {
    await writeRunJson(args.output, receipt);
  }
  return receipt;
}

const isDirectCli =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectCli) {
  runStackedGraphRagAblation(process.argv.slice(2))
    .then((res) => {
      if (res?.help) {
        process.stdout.write(
          'Usage: node vendors/run-stacked-graphrag-ablation.mjs [--per-category 20] [--reader gpt-4o-2024-08-06] [--output results/2027-01/stacked-graphrag-4arm-ablation.json]\n',
        );
        return;
      }
      process.stderr.write(
        `[stacked-graphrag-4arm] Completed ${res.evaluationProtocol.totalQuestionsPerArm} questions across ${Object.keys(res.arms).length} arms ($${res.spendSummary.totalUsd.toFixed(4)} / $${res.spendSummary.maxUsdCap.toFixed(2)} cap).\n`,
      );
    })
    .catch((err) => {
      process.stderr.write(`[stacked-graphrag-4arm] ERROR: ${err?.stack || err?.message || err}\n`);
      process.exitCode = 1;
    });
}
