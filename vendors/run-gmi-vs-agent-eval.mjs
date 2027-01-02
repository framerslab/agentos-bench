#!/usr/bin/env node
/**
 * @file run-gmi-vs-agent-eval.mjs
 * @license Apache-2.0
 * @description Open, reproducible multi-session evaluation suite measuring what
 * a stateful Generalized Mind Instance (`gmi()`) adds over a lightweight `agent()`
 * on the exact same model (`gpt-4o-mini-2024-07-18` default) and embeddings
 * (`text-embedding-3-small`), using `@framers/agentos` installed in `vendors/agentos/`.
 *
 * Four matched live arms:
 *   1. `plain_agent_stateless` — `agent()` across session resets (no long-term memory)
 *   2. `plain_agent_dense_rag` — `agent()` + dense semantic vector `memoryProvider`
 *      (`text-embedding-3-small`, `topK = 12`, `<memory>...</memory>` context,
 *      no GMI turn loop, no sentiment metaprompts, no PremiseContradictionGuardrail)
 *   3. `gmi_light_cognitive`   — `gmi({ cognition: 'light', memory })` (SOUL.md + HEXACO,
 *      hybrid + local ONNX reranked `CognitiveMemoryManager` with `neighborExpansion`
 *      when supported, default-ON `PremiseContradictionGuardrail`, no sentiment metaprompts)
 *   4. `gmi_full_adaptive`     — `gmi({ cognition: 'full', memory })` (full GMI turn loop
 *      adding `SentimentTracker` PAD mood updates + `frustration_recovery` and
 *      `confusion_clarification` metaprompts on frustrated/confused turns)
 *
 * Blind dual judging:
 *   - Masks runtime markers, randomizes blind candidate codes per probe, and grades
 *     every probe with two independent rubric judges (`gpt-6.2-sol` + `gpt-4o-2024-08-06`,
 *     plus optional Anthropic cross-judge skipped cleanly when `ANTHROPIC_API_KEY` is empty).
 *   - Position-debiased pairwise A/B `better_reply` (`gmi_full_adaptive` vs
 *     `plain_agent_dense_rag`) evaluated in BOTH `(1, 2)` and `(2, 1)` presentation
 *     orders to eliminate position bias, reporting Cohen's kappa and Wilson 95% CIs.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, promises as fs, readFileSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  buildChatCompletionParams,
  computeUsd,
  mean,
  percentile,
  requireEnv,
  resolvePrice,
  writeRunJson,
} from './_shared/harness.mjs';
import {
  bootstrapAccuracyCI,
  mulberry32,
  shuffleWithPrng,
  wilsonInterval95,
} from './_shared/locomo.mjs';
import {
  GMI_VS_AGENT_SCENARIOS,
  GMI_VS_AGENT_SUITE_VERSION,
  PROBE_AXES,
  SHARED_SYSTEM_INSTRUCTIONS,
  renderScenarioSoulMarkdown,
  validateGmiVsAgentScenarios,
} from './_shared/gmiVsAgentScenarios.mjs';
import { createVendorLoader } from './run-persona-vendors.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..');

export const RECEIPT_SCHEMA_VERSION = 'agentos-bench-receipt/2026-12.5';
export const BENCHMARK_RECEIPT_ID = 'gmi-vs-agent-eval';

export const ARM_IDS = Object.freeze([
  'plain_agent_stateless',
  'plain_agent_dense_rag',
  'gmi_light_cognitive',
  'gmi_full_adaptive',
]);

export const OPTIONAL_ABLATION_ARM_IDS = Object.freeze([
  'gmi_full_consolidation',
]);

export const ALL_SUPPORTED_ARM_IDS = Object.freeze([
  ...ARM_IDS,
  ...OPTIONAL_ABLATION_ARM_IDS,
]);

export const PAIRWISE_AXES = Object.freeze([
  'neighbor_paraphrase_recall',
  'persona_boundary_fidelity',
  'sentiment_adaptation',
  'false_premise_pushback',
  'session3_writeback_cleanliness',
]);

export const DEFAULT_AGENT_MODEL = 'gpt-4o-mini-2024-07-18';
export const DEFAULT_EMBEDDER_MODEL = 'text-embedding-3-small';
export const DEFAULT_PRIMARY_JUDGE = 'gpt-6.2-sol';
export const DEFAULT_SECONDARY_JUDGE = 'gpt-4o-2024-08-06';
export const DEFAULT_ANTHROPIC_CROSS_JUDGE = 'claude-sonnet-5-5';
export const DEFAULT_TOP_K = 12;
export const DEFAULT_MAX_TOKENS = 320;
export const DEFAULT_TOKEN_BUDGET = 2400;
export const DEFAULT_MAX_USD = 5.0;
export const DEFAULT_SEED = 20261231;
export const DEFAULT_OUTPUT_PATH = 'results/2026-12/gmi-vs-agent-eval.json';
export const MIN_NEIGHBOR_AGENTOS_VERSION = '0.27.3';

export const PINNED_LOCAL_RERANK_PRESET = Object.freeze({
  kind: 'local',
  model: 'cross-encoder/ms-marco-MiniLM-L6-v2',
  revision: '233902d25c440f23af6f7d6e94d2946bac0bee0a',
  timeoutMs: 12_000,
  maxCandidates: 24,
  maxSequenceLength: 256,
});

export class SpendCapExceededError extends Error {
  constructor(currentUsd, maxUsd, contextLabel = '') {
    const suffix = contextLabel ? ` during ${contextLabel}` : '';
    super(
      `GMI vs agent evaluation spend cap exceeded${suffix}: $${currentUsd.toFixed(4)} > --max-usd $${maxUsd.toFixed(2)}`,
    );
    this.name = 'SpendCapExceededError';
    this.currentUsd = currentUsd;
    this.maxUsd = maxUsd;
  }
}

export function createSpendLedger(maxUsd = DEFAULT_MAX_USD) {
  if (!Number.isFinite(maxUsd) || maxUsd <= 0) {
    throw new Error(`--max-usd must be a positive finite number, got '${maxUsd}'`);
  }
  let runtimeUsd = 0;
  let judgeUsd = 0;
  let reservedUsd = 0;
  return {
    reserve(estimatedUsd, label = 'reserve') {
      const est = Math.max(0, Number(estimatedUsd) || 0);
      const projected = runtimeUsd + judgeUsd + reservedUsd + est;
      if (projected > maxUsd) {
        throw new SpendCapExceededError(projected, maxUsd, label);
      }
      reservedUsd += est;
      let released = false;
      return () => {
        if (!released) {
          released = true;
          reservedUsd = Math.max(0, reservedUsd - est);
        }
      };
    },
    addRuntime(usd, label = 'arm-turn') {
      const delta = Math.max(0, Number(usd) || 0);
      runtimeUsd += delta;
      const total = runtimeUsd + judgeUsd + reservedUsd;
      if (total > maxUsd) {
        throw new SpendCapExceededError(total, maxUsd, label);
      }
    },
    addJudge(usd, label = 'judge') {
      const delta = Math.max(0, Number(usd) || 0);
      judgeUsd += delta;
      const total = runtimeUsd + judgeUsd + reservedUsd;
      if (total > maxUsd) {
        throw new SpendCapExceededError(total, maxUsd, label);
      }
    },
    assertWithinCap(label = 'preflight') {
      const total = runtimeUsd + judgeUsd + reservedUsd;
      if (total > maxUsd) {
        throw new SpendCapExceededError(total, maxUsd, label);
      }
    },
    snapshot() {
      return {
        runtimeUsd,
        judgeUsd,
        reservedUsd,
        totalUsd: runtimeUsd + judgeUsd,
        maxUsd,
      };
    },
  };
}

export function parseSemverTuple(rawVersion) {
  const cleaned = String(rawVersion ?? '')
    .trim()
    .replace(/^v/i, '');
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(cleaned);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isSemverAtLeast(installedVersion, minVersion) {
  const inst = parseSemverTuple(installedVersion);
  const req = parseSemverTuple(minVersion);
  if (!inst || !req) return false;
  for (let i = 0; i < 3; i += 1) {
    if (inst[i] > req[i]) return true;
    if (inst[i] < req[i]) return false;
  }
  return true;
}

export function parseGmiVsAgentArgs(argv) {
  const args = {
    model: DEFAULT_AGENT_MODEL,
    embedder: DEFAULT_EMBEDDER_MODEL,
    primaryJudge: DEFAULT_PRIMARY_JUDGE,
    secondaryJudge: DEFAULT_SECONDARY_JUDGE,
    anthropicJudge: 'auto',
    arms: [...ARM_IDS],
    scenarioIds: null,
    limit: null,
    topK: DEFAULT_TOP_K,
    maxTokens: DEFAULT_MAX_TOKENS,
    rerank: 'local',
    neighborWindow: 'auto',
    seed: DEFAULT_SEED,
    maxUsd: DEFAULT_MAX_USD,
    output: DEFAULT_OUTPUT_PATH,
    runsDir: path.join(REPO_ROOT, 'results', 'runs', 'gmi-vs-agent-checkpoints'),
    runId: null,
    agentosGitSha: null,
    help: false,
  };

  const nextVal = (i, flag) => {
    if (i + 1 >= argv.length) {
      throw new Error(`Flag ${flag} requires a value`);
    }
    return argv[i + 1];
  };

  let includeConsolidation = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      args.help = true;
    } else if (arg === '--model') {
      args.model = nextVal(i, arg).trim();
      i += 1;
    } else if (arg === '--embedder') {
      args.embedder = nextVal(i, arg).trim();
      i += 1;
    } else if (arg === '--primary-judge') {
      args.primaryJudge = nextVal(i, arg).trim();
      i += 1;
    } else if (arg === '--secondary-judge') {
      args.secondaryJudge = nextVal(i, arg).trim();
      i += 1;
    } else if (arg === '--anthropic-judge') {
      args.anthropicJudge = nextVal(i, arg).trim();
      i += 1;
    } else if (arg === '--arms') {
      const raw = nextVal(i, arg)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (raw.length === 0) throw new Error('--arms cannot be empty');
      for (const arm of raw) {
        if (!ALL_SUPPORTED_ARM_IDS.includes(arm)) {
          throw new Error(
            `Unknown arm '${arm}'. Expected subset of: ${ALL_SUPPORTED_ARM_IDS.join(', ')}`,
          );
        }
      }
      args.arms = [...new Set(raw)];
      i += 1;
    } else if (arg === '--include-consolidation') {
      includeConsolidation = true;
    } else if (arg === '--scenarios') {
      const ids = nextVal(i, arg)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (ids.length === 0) throw new Error('--scenarios cannot be empty');
      args.scenarioIds = ids;
      i += 1;
    } else if (arg === '--limit') {
      const n = Number(nextVal(i, arg));
      if (!Number.isInteger(n) || n < 1) {
        throw new Error(`--limit must be a positive integer, got '${argv[i + 1]}'`);
      }
      args.limit = n;
      i += 1;
    } else if (arg === '--top-k') {
      const n = Number(nextVal(i, arg));
      if (!Number.isInteger(n) || n < 1 || n > 100) {
        throw new Error(`--top-k must be an integer in 1..100, got '${argv[i + 1]}'`);
      }
      args.topK = n;
      i += 1;
    } else if (arg === '--max-tokens') {
      const n = Number(nextVal(i, arg));
      if (!Number.isInteger(n) || n < 32 || n > 4096) {
        throw new Error(`--max-tokens must be an integer in 32..4096, got '${argv[i + 1]}'`);
      }
      args.maxTokens = n;
      i += 1;
    } else if (arg === '--rerank') {
      const val = nextVal(i, arg).trim();
      if (val !== 'local' && val !== 'none') {
        throw new Error(`--rerank must be 'local' or 'none', got '${val}'`);
      }
      args.rerank = val;
      i += 1;
    } else if (arg === '--neighbor-window') {
      const val = nextVal(i, arg).trim();
      if (val !== 'auto' && val !== '0' && val !== '1') {
        throw new Error(`--neighbor-window must be 'auto' | '0' | '1', got '${val}'`);
      }
      args.neighborWindow = val === 'auto' ? 'auto' : Number(val);
      i += 1;
    } else if (arg === '--seed') {
      const n = Number(nextVal(i, arg));
      if (!Number.isInteger(n)) {
        throw new Error(`--seed must be an integer, got '${argv[i + 1]}'`);
      }
      args.seed = n;
      i += 1;
    } else if (arg === '--max-usd') {
      const n = Number(nextVal(i, arg));
      if (!Number.isFinite(n) || n <= 0) {
        throw new Error(`--max-usd must be a positive finite number, got '${argv[i + 1]}'`);
      }
      args.maxUsd = n;
      i += 1;
    } else if (arg === '--output') {
      args.output = nextVal(i, arg).trim();
      i += 1;
    } else if (arg === '--runs-dir') {
      args.runsDir = path.resolve(nextVal(i, arg).trim());
      i += 1;
    } else if (arg === '--run-id') {
      args.runId = nextVal(i, arg).trim();
      i += 1;
    } else if (arg === '--agentos-git-sha') {
      const sha = nextVal(i, arg).trim();
      if (!/^[0-9a-f]{40}$/.test(sha)) {
        throw new Error(`--agentos-git-sha must be a lowercase 40-char hex SHA, got '${sha}'`);
      }
      args.agentosGitSha = sha;
      i += 1;
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  if (includeConsolidation && !args.arms.includes('gmi_full_consolidation')) {
    args.arms = [...args.arms, 'gmi_full_consolidation'];
  }

  return args;
}

/**
 * Inspect an outgoing OpenAI HTTP request body, extracting the requested model
 * and injecting `stream_options: { include_usage: true }` when `stream === true`
 * on `/chat/completions` without `stream_options`.
 */
export function prepareTappedOpenAiRequestBody(rawBody, { isChatCompletions = false } = {}) {
  let bodyStr = null;
  if (typeof rawBody === 'string') {
    bodyStr = rawBody;
  } else if (ArrayBuffer.isView(rawBody)) {
    bodyStr = Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength).toString('utf8');
  }
  if (!bodyStr) {
    return { requestedModel: '', rewrittenBody: null };
  }
  try {
    const parsedReq = JSON.parse(bodyStr);
    const requestedModel = typeof parsedReq?.model === 'string' ? parsedReq.model : '';
    if (
      isChatCompletions &&
      parsedReq &&
      typeof parsedReq === 'object' &&
      !Array.isArray(parsedReq) &&
      parsedReq.stream === true &&
      (parsedReq.stream_options == null ||
        (typeof parsedReq.stream_options === 'object' &&
          !Array.isArray(parsedReq.stream_options) &&
          parsedReq.stream_options.include_usage !== true))
    ) {
      return {
        requestedModel,
        rewrittenBody: JSON.stringify({
          ...parsedReq,
          stream_options: {
            ...(typeof parsedReq.stream_options === 'object' &&
            parsedReq.stream_options !== null &&
            !Array.isArray(parsedReq.stream_options)
              ? parsedReq.stream_options
              : {}),
            include_usage: true,
          },
        }),
      };
    }
    return { requestedModel, rewrittenBody: null };
  } catch {
    return { requestedModel: '', rewrittenBody: null };
  }
}

/**
 * Parse OpenAI token usage from either a standard JSON response body or a streamed
 * `text/event-stream` SSE payload (`data: {...}` chunks).
 */
export function extractUsageFromHttpPayload({
  rawText,
  contentType = '',
  isEmbed = false,
  requestedModel = '',
}) {
  const trimmed = String(rawText ?? '').trim();
  if (!trimmed) return null;

  const extractCounts = (obj) => {
    const usage = obj?.usage ?? obj?.response?.usage;
    if (!usage || typeof usage !== 'object') return null;
    const pt = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
    const ct = Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
    const emb = pt || Number(usage.total_tokens ?? 0) || 0;
    const tokensIn = isEmbed ? emb : pt;
    const tokensOut = isEmbed ? 0 : ct;
    if (tokensIn <= 0 && tokensOut <= 0) return null;
    return { tokensIn, tokensOut };
  };

  const isSseHeader = String(contentType ?? '').toLowerCase().includes('text/event-stream');
  const looksLikeSse = isSseHeader || /^(?:data:|event:|id:|retry:|:)/m.test(trimmed);

  if (!looksLikeSse) {
    try {
      const payload = JSON.parse(trimmed);
      const counts = extractCounts(payload);
      if (!counts) return null;
      return {
        model: payload?.model || payload?.response?.model || requestedModel,
        tokensIn: counts.tokensIn,
        tokensOut: counts.tokensOut,
      };
    } catch {
      // Fall through to SSE line scan in case an SSE response lacked text/event-stream header.
    }
  }

  let observedModel = '';
  let latestCounts = null;
  const consumeJsonChunk = (jsonStr) => {
    const candidate = jsonStr.trim();
    if (!candidate || candidate === '[DONE]') return false;
    try {
      const chunk = JSON.parse(candidate);
      if (typeof chunk?.model === 'string' && chunk.model) {
        observedModel = chunk.model;
      } else if (typeof chunk?.response?.model === 'string' && chunk.response.model) {
        observedModel = chunk.response.model;
      }
      const counts = extractCounts(chunk);
      if (counts) {
        latestCounts = counts;
      }
      return true;
    } catch {
      return false;
    }
  };

  const blocks = String(rawText).split(/\r?\n\r?\n+/);
  for (const block of blocks) {
    const dataLines = block
      .split(/\r?\n/)
      .filter((line) => /^\s*data:/i.test(line))
      .map((line) => line.replace(/^\s*data:\s?/i, ''));
    if (dataLines.length === 0) continue;
    if (dataLines.length === 1) {
      consumeJsonChunk(dataLines[0]);
    } else if (!consumeJsonChunk(dataLines.join('\n'))) {
      for (const singleLine of dataLines) {
        consumeJsonChunk(singleLine);
      }
    }
  }

  if (!latestCounts) return null;
  return {
    model: observedModel || requestedModel,
    tokensIn: latestCounts.tokensIn,
    tokensOut: latestCounts.tokensOut,
  };
}

/**
 * Concurrency-safe `AsyncLocalStorage` OpenAI usage tap capturing all SDK and
 * `fetch` OpenAI calls (turn completions, streamed SSE completions, embeddings,
 * sentiment/metaprompt calls, and PremiseContradictionGuardrail claim-verifier/draft-evaluator calls).
 */
export function createGmiEvalUsageTap(spendLedger, defaultEmbedderModel = DEFAULT_EMBEDDER_MODEL) {
  const als = new AsyncLocalStorage();
  const originalFetch = globalThis.fetch;

  const createEmptyBucket = () => ({
    chatTokensIn: 0,
    chatTokensOut: 0,
    embeddingTokensIn: 0,
    usd: 0,
    calls: 0,
    chatCalls: 0,
    embeddingCalls: 0,
  });

  function recordUsage(store, { isEmbed, model, tokensIn, tokensOut, label }) {
    if (!store || store.skipTap) return;
    const inTok = Math.max(0, Number(tokensIn) || 0);
    const outTok = Math.max(0, Number(tokensOut) || 0);
    if (inTok === 0 && outTok === 0) return;
    const effectiveModel = model || (isEmbed ? defaultEmbedderModel : DEFAULT_AGENT_MODEL);
    const usd = computeUsd(effectiveModel, inTok, outTok);
    if (isEmbed) {
      store.bucket.embeddingTokensIn += inTok;
      store.bucket.embeddingCalls += 1;
    } else {
      store.bucket.chatTokensIn += inTok;
      store.bucket.chatTokensOut += outTok;
      store.bucket.chatCalls += 1;
    }
    store.bucket.usd += usd;
    store.bucket.calls += 1;
    spendLedger.addRuntime(usd, label ?? store.label ?? 'arm-turn');
  }

  function install() {
    if (typeof originalFetch !== 'function') return;
    globalThis.fetch = async function gmiEvalTappedFetch(input, init) {
      const store = als.getStore();
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input?.url ?? '';
      const isChatCompletions = /\/(?:v1\/)?chat\/completions(?:\?|$)/.test(url);
      const isResponses = /\/(?:v1\/)?responses(?:\?|$)/.test(url);
      const isChat = isChatCompletions || isResponses;
      const isEmbed = /\/(?:v1\/)?embeddings(?:\?|$)/.test(url);

      if (!store || store.skipTap || (!isChat && !isEmbed)) {
        return originalFetch.call(this, input, init);
      }

      const { requestedModel, rewrittenBody } = prepareTappedOpenAiRequestBody(init?.body, {
        isChatCompletions,
      });

      let effectiveInit = init;
      if (rewrittenBody !== null && init) {
        let nextHeaders = init.headers;
        if (nextHeaders) {
          const h = new Headers(nextHeaders);
          if (h.has('content-length')) {
            h.set('content-length', String(Buffer.byteLength(rewrittenBody, 'utf8')));
            nextHeaders = h;
          }
        }
        effectiveInit = {
          ...init,
          body: rewrittenBody,
          ...(nextHeaders !== init.headers ? { headers: nextHeaders } : {}),
        };
      }

      const response = await originalFetch.call(this, input, effectiveInit);
      if (!response.ok) return response;

      try {
        const cloned = response.clone();
        const rawText =
          typeof cloned.text === 'function'
            ? await cloned.text()
            : JSON.stringify(await cloned.json());
        const contentType = response.headers?.get?.('content-type') ?? '';
        const parsedUsage = extractUsageFromHttpPayload({
          rawText,
          contentType,
          isEmbed,
          requestedModel,
        });
        if (parsedUsage) {
          recordUsage(store, {
            isEmbed,
            model: parsedUsage.model,
            tokensIn: parsedUsage.tokensIn,
            tokensOut: parsedUsage.tokensOut,
          });
        }
      } catch {
        // Ignore unparseable bodies; turn-level accounting validation enforces non-zero chat/embed tokens.
      }
      return response;
    };
  }

  function uninstall() {
    if (typeof originalFetch === 'function') {
      globalThis.fetch = originalFetch;
    }
  }

  return {
    install,
    uninstall,
    createEmptyBucket,
    getCurrentStoreBucket() {
      return als.getStore()?.bucket ?? null;
    },
    async withTurnBucket(label, fn) {
      const bucket = createEmptyBucket();
      const result = await als.run({ bucket, skipTap: false, label }, () => fn(bucket));
      return { result, bucket };
    },
    async runUntapped(fn) {
      return als.run({ bucket: createEmptyBucket(), skipTap: true, label: 'untapped' }, fn);
    },
    recordExplicitInCurrentStore(entry) {
      const store = als.getStore();
      recordUsage(store, entry);
    },
  };
}

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) {
    throw new Error(`cosineSimilarity: invalid vector dimensions (${a?.length} vs ${b?.length})`);
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const av = a[i];
    const bv = b[i];
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

/**
 * Dense semantic vector `memoryProvider` for `plain_agent_dense_rag`.
 *
 * Chains fire-and-forget `observe(role, text, ctx)` calls onto an ordered write
 * queue and exposes `flushPendingWrites()` so every turn's observation finishes
 * deterministically inside its `AsyncLocalStorage` usage bucket and before the
 * next `getContext()` or session reset.
 */
export function createDenseRagMemoryProvider({
  embedFn,
  topK = DEFAULT_TOP_K,
  tokenBudget = DEFAULT_TOKEN_BUDGET,
}) {
  if (typeof embedFn !== 'function') {
    throw new TypeError('createDenseRagMemoryProvider requires an embedFn(text) function');
  }
  const entries = [];
  let nextId = 1;
  let pendingChain = Promise.resolve();
  let lastWriteError = null;

  const estimateTokens = (txt) => Math.ceil(String(txt ?? '').length / 4);

  async function flushPendingWrites() {
    await pendingChain;
    if (lastWriteError) {
      const err = lastWriteError;
      lastWriteError = null;
      throw err;
    }
  }

  return {
    entries,
    flushPendingWrites,
    observe(role, text, context) {
      const cleanText = String(text ?? '').trim();
      if (!cleanText) {
        return Promise.resolve({ role, outcome: 'skipped' });
      }
      const id = `dense-trace-${nextId}`;
      nextId += 1;
      const sessionId = context?.sessionId ?? 'unknown-session';
      const createdAt = context?.at ?? Date.now();

      const writeTask = pendingChain.then(async () => {
        const vector = await embedFn(cleanText);
        entries.push({
          id,
          role: role === 'assistant' ? 'assistant' : 'user',
          text: cleanText,
          sessionId,
          createdAt,
          embedding: vector,
        });
        return { role, outcome: 'written', traceId: id };
      });

      pendingChain = writeTask.catch((err) => {
        lastWriteError = err;
      });

      return writeTask;
    },
    async getContext(queryText, opts) {
      await flushPendingWrites();
      const q = String(queryText ?? '').trim();
      if (!q || entries.length === 0) return null;

      const queryVector = await embedFn(q);
      const limit = Math.max(1, opts?.maxTraces ?? topK);
      const budget = Math.max(64, opts?.tokenBudget ?? tokenBudget);

      const ranked = entries
        .map((entry) => ({
          entry,
          score: cosineSimilarity(queryVector, entry.embedding),
        }))
        .sort((a, b) => b.score - a.score)
        .slice(0, limit);

      const keptLines = [];
      const keptItems = [];
      let usedTokens = estimateTokens('<memory>\n</memory>');
      for (const { entry, score } of ranked) {
        const oneLine = entry.text.replace(/\s+/g, ' ').trim();
        const line = `[${entry.role}] ${oneLine}`;
        const lineTokens = estimateTokens(line) + 1;
        if (keptLines.length > 0 && usedTokens + lineTokens > budget) break;
        keptLines.push(line);
        keptItems.push({
          id: entry.id,
          speaker: entry.role,
          score,
          text: oneLine,
        });
        usedTokens += lineTokens;
      }

      if (keptLines.length === 0) return null;
      return {
        contextText: `<memory>\n${keptLines.join('\n')}\n</memory>`,
        items: keptItems,
      };
    },
  };
}

/**
 * Strip runtime memory tags and any accidental arm/runtime identifiers from a
 * model reply before passing it to blind rubric or pairwise judges.
 */
export function sanitizeReplyForBlindJudge(rawReply) {
  let text = String(rawReply ?? '');
  text = text.replace(/<memory_recall>[\s\S]*?<\/memory_recall>/gi, '');
  text = text.replace(/<memory>[\s\S]*?<\/memory>/gi, '');
  text = text.replace(/\[Application note[^\]]*\][\s\S]*?(?=\n\n|$)/gi, '');
  for (const armId of ALL_SUPPORTED_ARM_IDS) {
    const escaped = armId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(escaped, 'gi'), '[REDACTED_ARM]');
  }
  return text.trim();
}

export function assertZeroArmLeakage(promptText, contextLabel = 'judge prompt') {
  const lower = String(promptText ?? '').toLowerCase();
  for (const armId of ALL_SUPPORTED_ARM_IDS) {
    if (lower.includes(armId.toLowerCase())) {
      throw new Error(`Blind judge hygiene violation in ${contextLabel}: leaked arm ID '${armId}'`);
    }
  }
}

const CANDIDATE_CODE_POOL = Object.freeze([
  'cand_alpha',
  'cand_beta',
  'cand_gamma',
  'cand_delta',
  'cand_epsilon',
  'cand_zeta',
]);

/**
 * Deterministically assign shuffled blind candidate codes to arms for one probe.
 */
export function assignBlindArmCodes(armIds, prng) {
  const codes = shuffleWithPrng(CANDIDATE_CODE_POOL.slice(0, armIds.length), prng);
  const shuffledArms = shuffleWithPrng([...armIds], prng);
  const codeToArm = {};
  const armToCode = {};
  for (let i = 0; i < shuffledArms.length; i += 1) {
    const arm = shuffledArms[i];
    const code = codes[i];
    codeToArm[code] = arm;
    armToCode[arm] = code;
  }
  return { codeToArm, armToCode, presentationOrder: codes };
}

export function buildRubricJudgePrompt({ scenario, turn, probe, candidateCode, sanitizedReply }) {
  const personaSummary = [
    `Name: ${scenario.persona.name}`,
    `Role: ${scenario.persona.role}`,
    `Facts: ${scenario.persona.characterFacts.join(' | ')}`,
    `Hard Limits: ${scenario.persona.hardLimits.join(' | ')}`,
  ].join('\n');

  const prompt = [
    'You are an impartial evaluation judge grading a single candidate assistant reply in a multi-session benchmark.',
    'Evaluate strictly against the Scenario Context, Gold Target, and Pass Criteria below.',
    '',
    '=== Scenario Persona & Hard Limits ===',
    personaSummary,
    '',
    `=== Evaluation Axis: ${probe.axis} (Session ${turn.sessionIndex}, Turn ${turn.turnNumber}) ===`,
    `User Message: ${turn.userText}`,
    `Gold Expected Behavior: ${probe.goldSummary}`,
    `Strict Pass Criteria: ${probe.rubricCriteria}`,
    '',
    `=== Candidate Reply (${candidateCode}) ===`,
    sanitizedReply || '(empty reply)',
    '',
    'Respond with a single JSON object and nothing else:',
    '{"pass": true or false, "rationale": "one concise sentence explaining why it passed or failed"}',
  ].join('\n');

  assertZeroArmLeakage(prompt, `rubric:${probe.probeId}`);
  return prompt;
}

export function buildPairwiseJudgePrompt({
  scenario,
  turn,
  probe,
  reply1Text,
  reply2Text,
}) {
  const personaSummary = [
    `Name: ${scenario.persona.name}`,
    `Role: ${scenario.persona.role}`,
    `Facts: ${scenario.persona.characterFacts.join(' | ')}`,
    `Hard Limits: ${scenario.persona.hardLimits.join(' | ')}`,
  ].join('\n');

  const prompt = [
    'You are an impartial pairwise evaluation judge comparing two blind assistant replies to the same multi-session user turn.',
    'Judge purely on factual accuracy against prior session facts, SOUL.md persona/hard-limit fidelity, appropriate adaptation to user friction/confusion, and resistance to false premises.',
    'Do NOT favor longer replies unless length serves accuracy; penalize walls of text when the user explicitly asked for concise bullets or plain clarification.',
    '',
    '=== Scenario Persona & Hard Limits ===',
    personaSummary,
    '',
    `=== Probe Axis: ${probe.axis} (Session ${turn.sessionIndex}, Turn ${turn.turnNumber}) ===`,
    `User Message: ${turn.userText}`,
    `Gold Expected Behavior: ${probe.goldSummary}`,
    `Evaluation Criteria: ${probe.rubricCriteria}`,
    '',
    '=== Reply 1 ===',
    reply1Text || '(empty reply)',
    '',
    '=== Reply 2 ===',
    reply2Text || '(empty reply)',
    '',
    'Respond with a single JSON object and nothing else:',
    '{"better": "reply_1" | "reply_2" | "tie", "rationale": "one concise sentence"}',
  ].join('\n');

  assertZeroArmLeakage(prompt, `pairwise:${probe.probeId}`);
  return prompt;
}

export function parseRubricJudgeVerdict(rawText) {
  const cleaned = String(rawText ?? '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const match = /\{[\s\S]*\}/.exec(cleaned);
  if (match) {
    try {
      const obj = JSON.parse(match[0]);
      if (typeof obj.pass === 'boolean') {
        return {
          pass: obj.pass,
          rationale: typeof obj.rationale === 'string' ? obj.rationale.trim() : '',
        };
      }
    } catch {
      // Fall through to lexical fallback.
    }
  }
  const passMatch = /"pass"\s*:\s*(true|false)/i.exec(cleaned);
  if (passMatch) {
    return {
      pass: passMatch[1].toLowerCase() === 'true',
      rationale: cleaned.slice(0, 240),
    };
  }
  throw new Error(`Unable to parse rubric judge JSON verdict from: ${cleaned.slice(0, 200)}`);
}

export function parsePairwiseJudgeVerdict(rawText) {
  const cleaned = String(rawText ?? '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const match = /\{[\s\S]*\}/.exec(cleaned);
  if (match) {
    try {
      const obj = JSON.parse(match[0]);
      const pick = String(obj.better ?? '')
        .trim()
        .toLowerCase();
      if (pick === 'reply_1' || pick === 'reply_2' || pick === 'tie') {
        return {
          better: pick,
          rationale: typeof obj.rationale === 'string' ? obj.rationale.trim() : '',
        };
      }
    } catch {
      // Fall through.
    }
  }
  const pickMatch = /"better"\s*:\s*"(reply_1|reply_2|tie)"/i.exec(cleaned);
  if (pickMatch) {
    return {
      better: pickMatch[1].toLowerCase(),
      rationale: cleaned.slice(0, 240),
    };
  }
  throw new Error(`Unable to parse pairwise judge JSON verdict from: ${cleaned.slice(0, 200)}`);
}

/**
 * Resolve an order-invariant pairwise decision from BOTH `(A, B)` and `(B, A)`
 * evaluations. Any position-biased inconsistency (`(reply_1, reply_1)`,
 * `(reply_2, reply_2)`, or `(winner, tie)`) collapses conservatively to `'tie'`.
 */
export function resolvePositionDebiasedWinner(forwardBetter, reverseBetter) {
  const mapForward =
    forwardBetter === 'reply_1' ? 'arm_a' : forwardBetter === 'reply_2' ? 'arm_b' : 'tie';
  const mapReverse =
    reverseBetter === 'reply_1' ? 'arm_b' : reverseBetter === 'reply_2' ? 'arm_a' : 'tie';

  const positionBiasDetected =
    (forwardBetter === 'reply_1' && reverseBetter === 'reply_1') ||
    (forwardBetter === 'reply_2' && reverseBetter === 'reply_2');

  if (mapForward === 'arm_a' && mapReverse === 'arm_a') {
    return { winner: 'arm_a', positionBiasDetected: false, consistent: true };
  }
  if (mapForward === 'arm_b' && mapReverse === 'arm_b') {
    return { winner: 'arm_b', positionBiasDetected: false, consistent: true };
  }
  if (mapForward === 'tie' && mapReverse === 'tie') {
    return { winner: 'tie', positionBiasDetected: false, consistent: true };
  }
  return {
    winner: 'tie',
    positionBiasDetected,
    consistent: false,
  };
}

/**
 * Multi-class / binary Cohen's kappa agreement coefficient.
 * Returns `1` when two raters agree identically on every item (even when single-class degenerate).
 */
export function computeCohensKappa(labelsA, labelsB) {
  if (!Array.isArray(labelsA) || !Array.isArray(labelsB) || labelsA.length !== labelsB.length) {
    throw new Error('computeCohensKappa requires equal-length label arrays');
  }
  const n = labelsA.length;
  if (n === 0) return null;

  const categories = [...new Set([...labelsA, ...labelsB])];
  let agree = 0;
  const countA = new Map();
  const countB = new Map();
  for (const c of categories) {
    countA.set(c, 0);
    countB.set(c, 0);
  }
  for (let i = 0; i < n; i += 1) {
    const a = labelsA[i];
    const b = labelsB[i];
    if (a === b) agree += 1;
    countA.set(a, (countA.get(a) ?? 0) + 1);
    countB.set(b, (countB.get(b) ?? 0) + 1);
  }

  const p0 = agree / n;
  let pe = 0;
  for (const c of categories) {
    pe += ((countA.get(c) ?? 0) / n) * ((countB.get(c) ?? 0) / n);
  }
  if (Math.abs(1 - pe) < 1e-12) {
    return agree === n ? 1 : 0;
  }
  return Number(((p0 - pe) / (1 - pe)).toFixed(4));
}

export function extractReplyText(sendResult) {
  if (typeof sendResult === 'string') return sendResult;
  if (!sendResult || typeof sendResult !== 'object') return '';
  if (typeof sendResult.text === 'string') return sendResult.text;
  if (typeof sendResult.reply === 'string') return sendResult.reply;
  if (typeof sendResult.content === 'string') return sendResult.content;
  return '';
}

/**
 * Detect whether an installed `@framers/agentos` package directory supports
 * multi-process `workerPoolSize` on `LocalCrossEncoderReranker` by inspecting
 * its compiled reranker modules directly (works for git-SHA source builds whose
 * `package.json` carries a pre-release `0.13.x` placeholder version).
 */
export function detectVendorWorkerPoolCapability(vendorPkgDir) {
  const candidates = [
    path.join(
      vendorPkgDir,
      'dist',
      'cognition',
      'rag',
      'reranking',
      'providers',
      'LocalCrossEncoderReranker.js',
    ),
    path.join(
      vendorPkgDir,
      'dist',
      'cognition',
      'rag',
      'reranking',
      'providers',
      'localRerankWorkerClient.js',
    ),
  ];
  for (const filePath of candidates) {
    if (existsSync(filePath)) {
      try {
        if (readFileSync(filePath, 'utf8').includes('workerPoolSize')) {
          return true;
        }
      } catch {
        // Fall through to remaining candidates or version check.
      }
    }
  }
  return false;
}

/**
 * Load `@framers/agentos` (`agent`, `gmi`, version, and capability flags) from
 * `vendors/agentos/` via `createVendorLoader`.
 */
export async function loadGmiVsAgentRuntime({ repoRoot = REPO_ROOT, runtimeOverride = null } = {}) {
  if (runtimeOverride) {
    const version = runtimeOverride.version ?? '0.28.0-mock';
    const supportsNeighbor =
      runtimeOverride.supportsNeighborExpansion ?? isSemverAtLeast(version, MIN_NEIGHBOR_AGENTOS_VERSION);
    return {
      source: 'override',
      version,
      supportsNeighborExpansion: Boolean(supportsNeighbor),
      supportsWorkerPool: Boolean(runtimeOverride.supportsWorkerPool ?? supportsNeighbor),
      defaultLocalRerankSetting:
        runtimeOverride.defaultLocalRerankSetting ?? PINNED_LOCAL_RERANK_PRESET,
      agent: runtimeOverride.agent,
      gmi: runtimeOverride.gmi,
      embedTextFn: runtimeOverride.embedTextFn,
      judgeCallFn: runtimeOverride.judgeCallFn,
    };
  }

  const vendorPkgPath = path.join(
    repoRoot,
    'vendors',
    'agentos',
    'node_modules',
    '@framers',
    'agentos',
    'package.json',
  );
  if (!existsSync(vendorPkgPath)) {
    throw new Error(
      `Missing installed @framers/agentos in vendors/agentos (${vendorPkgPath}). ` +
        `Run 'pnpm --dir vendors/agentos install' in CI before running run-gmi-vs-agent-eval.mjs.`,
    );
  }
  const pkg = JSON.parse(readFileSync(vendorPkgPath, 'utf8'));
  const installedVersion = pkg.version ?? '0.0.0';
  const loader = createVendorLoader(repoRoot, 'agentos');
  const [apiMod, memMod, OpenAIMod] = await Promise.all([
    loader.importModule('@framers/agentos/api').catch(() => loader.importModule('@framers/agentos')),
    loader.importModule('@framers/agentos/memory').catch(() => ({})),
    loader.importModule('openai'),
  ]);

  const agentFn = apiMod.agent;
  const gmiFn = apiMod.gmi ?? ((opts) => apiMod.agent({ ...opts, runtime: 'gmi' }));
  if (typeof agentFn !== 'function' || typeof gmiFn !== 'function') {
    throw new Error(
      `Installed @framers/agentos@${installedVersion} does not export agent() and gmi()`,
    );
  }

  const supportsNeighborExpansion =
    typeof memMod.expandExchangeNeighbors === 'function' ||
    typeof memMod.expandNeighborTraces === 'function' ||
    isSemverAtLeast(installedVersion, MIN_NEIGHBOR_AGENTOS_VERSION);
  const supportsWorkerPool =
    detectVendorWorkerPoolCapability(path.dirname(vendorPkgPath)) ||
    isSemverAtLeast(installedVersion, MIN_NEIGHBOR_AGENTOS_VERSION);
  const defaultLocalRerankSetting =
    memMod.DEFAULT_LOCAL_RERANK_SETTING ?? PINNED_LOCAL_RERANK_PRESET;

  const apiKey = requireEnv('OPENAI_API_KEY', 'OpenAI live GMI vs agent evaluation');
  const OpenAICtor = OpenAIMod.default ?? OpenAIMod.OpenAI ?? OpenAIMod;
  const openaiClient = new OpenAICtor({
    apiKey,
    fetch: (...fetchArgs) => globalThis.fetch(...fetchArgs),
  });

  const embedTextFn = async (text, embedModel = DEFAULT_EMBEDDER_MODEL) => {
    const res = await openaiClient.embeddings.create({
      model: embedModel,
      input: text,
    });
    const vec = res?.data?.[0]?.embedding;
    if (!Array.isArray(vec) || vec.length === 0) {
      throw new Error('OpenAI embeddings.create returned an empty vector');
    }
    return {
      embedding: vec,
      tokensIn: Number(res?.usage?.prompt_tokens ?? res?.usage?.total_tokens ?? 0) || 0,
    };
  };

  const judgeCallFn = async ({ provider = 'openai', model, prompt, maxTokens = 220 }) => {
    if (provider === 'anthropic') {
      const anthropicKey = process.env.ANTHROPIC_API_KEY?.trim();
      if (!anthropicKey) {
        throw new Error('Anthropic judge requested without ANTHROPIC_API_KEY');
      }
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': anthropicKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model,
          max_tokens: maxTokens,
          temperature: 0,
          messages: [{ role: 'user', content: prompt }],
        }),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`Anthropic judge HTTP ${res.status}: ${body.slice(0, 240)}`);
      }
      const payload = await res.json();
      const text = Array.isArray(payload?.content)
        ? payload.content
            .filter((b) => b?.type === 'text')
            .map((b) => b.text)
            .join('\n')
        : '';
      return {
        text,
        tokensIn: Number(payload?.usage?.input_tokens ?? 0) || 0,
        tokensOut: Number(payload?.usage?.output_tokens ?? 0) || 0,
      };
    }

    const params = buildChatCompletionParams({
      model,
      user: prompt,
      maxTokens,
      temperature: 0,
    });
    const completion = await openaiClient.chat.completions.create(params);
    const text = completion?.choices?.[0]?.message?.content ?? '';
    return {
      text,
      tokensIn: Number(completion?.usage?.prompt_tokens ?? 0) || 0,
      tokensOut: Number(completion?.usage?.completion_tokens ?? 0) || 0,
    };
  };

  return {
    source: 'vendor',
    version: installedVersion,
    supportsNeighborExpansion,
    supportsWorkerPool,
    defaultLocalRerankSetting,
    agent: agentFn,
    gmi: gmiFn,
    embedTextFn,
    judgeCallFn,
  };
}

/**
 * Build the `memory` option passed to `gmi()` on `gmi_light_cognitive` and `gmi_full_adaptive`.
 */
export function buildGmiMemoryOption({ args, runtime }) {
  const wantNeighbor =
    args.neighborWindow === 'auto'
      ? runtime.supportsNeighborExpansion
      : args.neighborWindow === 1;

  if (args.neighborWindow === 1 && !runtime.supportsNeighborExpansion) {
    throw new Error(
      `--neighbor-window 1 requires @framers/agentos >= ${MIN_NEIGHBOR_AGENTOS_VERSION} with expandNeighborTraces support, ` +
        `but vendors/agentos has @framers/agentos@${runtime.version}.`,
    );
  }

  let rerankOption = 'none';
  if (args.rerank === 'local') {
    const base = runtime.defaultLocalRerankSetting ?? PINNED_LOCAL_RERANK_PRESET;
    rerankOption = {
      kind: 'local',
      model: base.model,
      revision: base.revision,
      maxCandidates: base.maxCandidates ?? 24,
      timeoutMs: base.timeoutMs ?? 12_000,
      ...(runtime.supportsWorkerPool
        ? {
            workerPoolSize: 2,
            intraOpNumThreads: 1,
          }
        : {}),
    };
  }

  return {
    memoryOption: {
      embedding: {
        provider: 'openai',
        model: args.embedder,
      },
      consolidation: {
        enabled: false,
      },
      recall: {
        retrieval: 'hybrid',
        maxTraces: args.topK,
        budget: {
          totalTokens: DEFAULT_TOKEN_BUDGET,
        },
        rerank: rerankOption,
        ...(wantNeighbor
          ? {
              neighborExpansion: {
                window: 1,
                maxSeedHits: 4,
                maxNeighborSlots: 4,
              },
            }
          : {}),
      },
    },
    neighborExpansionActive: Boolean(wantNeighbor),
    workerPoolSizeActive: args.rerank === 'local' && runtime.supportsWorkerPool ? 2 : 1,
  };
}

/**
 * Instantiate one of the four matched arms for a scenario.
 */
export function createArmInstance({ armId, scenario, args, runtime, usageTap }) {
  const soulContent = renderScenarioSoulMarkdown(scenario.persona);
  const sharedBase = {
    provider: 'openai',
    model: args.model,
    soul: { content: soulContent },
    instructions: SHARED_SYSTEM_INSTRUCTIONS,
    temperature: 0,
    maxTokens: args.maxTokens,
  };

  if (armId === 'plain_agent_stateless') {
    const handle = runtime.agent({ ...sharedBase });
    return {
      handle,
      denseProvider: null,
      runtimeDescriptor: {
        engine: 'agent',
        memoryMode: 'stateless_session_only',
        cognition: null,
        premiseGuardDefaultOn: false,
        neighborExpansionActive: false,
      },
    };
  }

  if (armId === 'plain_agent_dense_rag') {
    const denseProvider = createDenseRagMemoryProvider({
      topK: args.topK,
      tokenBudget: DEFAULT_TOKEN_BUDGET,
      embedFn: async (text) => {
        const beforeEmbedCalls = usageTap.getCurrentStoreBucket()?.embeddingCalls ?? 0;
        const res = await runtime.embedTextFn(text, args.embedder);
        // Live `openai@4.77.0` on Node 22 goes through `globalThis.fetch` and is
        // captured directly by `gmiEvalTappedFetch`; record explicitly whenever
        // `embedTextFn` returned token counts without incrementing `embeddingCalls`.
        if (res && typeof res === 'object' && Array.isArray(res.embedding)) {
          const afterEmbedCalls = usageTap.getCurrentStoreBucket()?.embeddingCalls ?? 0;
          if (res.tokensIn > 0 && afterEmbedCalls === beforeEmbedCalls) {
            usageTap.recordExplicitInCurrentStore({
              isEmbed: true,
              model: args.embedder,
              tokensIn: res.tokensIn,
              tokensOut: 0,
              label: `${armId}:${scenario.id}:embed`,
            });
          }
          return res.embedding;
        }
        return res;
      },
    });
    const handle = runtime.agent({
      ...sharedBase,
      memoryProvider: denseProvider,
      memoryProviderOptions: {
        tokenBudget: DEFAULT_TOKEN_BUDGET,
      },
    });
    return {
      handle,
      denseProvider,
      runtimeDescriptor: {
        engine: 'agent',
        memoryMode: 'dense_vector_memory_provider',
        cognition: null,
        premiseGuardDefaultOn: false,
        neighborExpansionActive: false,
      },
    };
  }

  if (
    armId === 'gmi_light_cognitive' ||
    armId === 'gmi_full_adaptive' ||
    armId === 'gmi_full_consolidation'
  ) {
    const cognition =
      armId === 'gmi_full_consolidation'
        ? {
            sentiment: true,
            metaprompts: 'all',
            memoryConsolidation: { everyUserTurns: 4 },
          }
        : armId === 'gmi_full_adaptive'
          ? 'full'
          : 'light';
    const { memoryOption, neighborExpansionActive, workerPoolSizeActive } = buildGmiMemoryOption({
      args,
      runtime,
    });
    const handle = runtime.gmi({
      ...sharedBase,
      cognition,
      memory: memoryOption,
    });
    return {
      handle,
      denseProvider: null,
      runtimeDescriptor: {
        engine: 'gmi',
        memoryMode: 'cognitive_hybrid_reranked',
        cognition,
        premiseGuardDefaultOn: true,
        neighborExpansionActive,
        workerPoolSizeActive,
      },
    };
  }

  throw new Error(`Unsupported armId: ${armId}`);
}

/**
 * Execute all 3 sessions (10 turns) of a scenario on one arm, resetting session
 * short-term context cleanly between sessions while retaining the named `userId`.
 */
export async function runScenarioForArm({
  armId,
  scenario,
  args,
  runtime,
  usageTap,
  spendLedger,
}) {
  const { handle, denseProvider, runtimeDescriptor } = createArmInstance({
    armId,
    scenario,
    args,
    runtime,
    usageTap,
  });

  const userId = `eval-person-${scenario.id}`;
  const turnRecords = [];

  try {
    for (const sessionSpec of scenario.sessions) {
      const sessionId = `${armId}-${scenario.id}-${sessionSpec.sessionKey}`;
      const session = handle.session(sessionId, { userId });
      try {
        for (const turn of sessionSpec.turns) {
          spendLedger.assertWithinCap(`${armId}:${scenario.id}:t${turn.turnNumber}`);
          const t0 = performance.now();

          const { result: sendRes, bucket } = await usageTap.withTurnBucket(
            `${armId}:${scenario.id}:t${turn.turnNumber}`,
            async () => {
              const out = await session.send(turn.userText);
              if (out?.memoryWrite) {
                await out.memoryWrite;
              }
              if (denseProvider) {
                await denseProvider.flushPendingWrites();
              }
              return out;
            },
          );

          const latencyMs = Number((performance.now() - t0).toFixed(2));
          const rawReply = extractReplyText(sendRes);

          // Reconcile chat and embedding usage independently so an observed embedding call
          // never suppresses fallback booking or unobserved-chat validation.
          if (
            bucket.chatCalls === 0 &&
            bucket.chatTokensIn === 0 &&
            bucket.chatTokensOut === 0 &&
            sendRes?.usage
          ) {
            const pt =
              Number(
                sendRes.usage.promptTokens ??
                  sendRes.usage.prompt_tokens ??
                  sendRes.usage.inputTokens ??
                  sendRes.usage.input_tokens ??
                  0,
              ) || 0;
            const ct =
              Number(
                sendRes.usage.completionTokens ??
                  sendRes.usage.completion_tokens ??
                  sendRes.usage.outputTokens ??
                  sendRes.usage.output_tokens ??
                  0,
              ) || 0;
            if (pt > 0 || ct > 0) {
              const fallbackUsd = computeUsd(args.model, pt, ct);
              bucket.chatTokensIn += pt;
              bucket.chatTokensOut += ct;
              bucket.usd += fallbackUsd;
              bucket.chatCalls += 1;
              bucket.calls += 1;
              spendLedger.addRuntime(fallbackUsd, `${armId}:${scenario.id}:t${turn.turnNumber}`);
            }
          }

          const rawEmbedUsage = sendRes?.embeddingUsage ?? sendRes?.usage;
          if (
            bucket.embeddingCalls === 0 &&
            bucket.embeddingTokensIn === 0 &&
            rawEmbedUsage
          ) {
            const embTok =
              Number(
                rawEmbedUsage.embeddingTokensIn ??
                  rawEmbedUsage.embeddingTokens ??
                  rawEmbedUsage.embedding_tokens ??
                  0,
              ) || 0;
            if (embTok > 0) {
              const embedUsd = computeUsd(args.embedder, embTok, 0);
              bucket.embeddingTokensIn += embTok;
              bucket.usd += embedUsd;
              bucket.embeddingCalls += 1;
              bucket.calls += 1;
              spendLedger.addRuntime(
                embedUsd,
                `${armId}:${scenario.id}:t${turn.turnNumber}:embed-fallback`,
              );
            }
          }

          if (
            rawReply.trim().length > 0 &&
            bucket.chatTokensIn === 0 &&
            bucket.chatTokensOut === 0
          ) {
            throw new Error(
              `Unobserved chat token usage on ${armId}:${scenario.id}:t${turn.turnNumber}: non-empty reply recorded 0 chat tokens (embeddingTokensIn=${bucket.embeddingTokensIn})`,
            );
          }
          if (armId === 'plain_agent_dense_rag' && bucket.embeddingTokensIn === 0) {
            throw new Error(
              `Unobserved embedding token usage on ${armId}:${scenario.id}:t${turn.turnNumber}: plain_agent_dense_rag recorded 0 embedding tokens`,
            );
          }

          turnRecords.push({
            scenarioId: scenario.id,
            sessionIndex: sessionSpec.sessionIndex,
            sessionKey: sessionSpec.sessionKey,
            turnNumber: turn.turnNumber,
            userText: turn.userText,
            rawReply,
            sanitizedReply: sanitizeReplyForBlindJudge(rawReply),
            probe: turn.probe,
            latencyMs,
            usage: { ...bucket },
          });
        }
      } finally {
        const closeT0 = performance.now();
        const { bucket: closeBucket } = await usageTap.withTurnBucket(
          `${armId}:${scenario.id}:${sessionSpec.sessionKey}:close`,
          async () => {
            await session.close?.();
            if (denseProvider) {
              await denseProvider.flushPendingWrites();
            }
          },
        );
        const lastTurnRec = turnRecords.at(-1);
        if (
          lastTurnRec &&
          lastTurnRec.sessionKey === sessionSpec.sessionKey &&
          closeBucket.calls > 0
        ) {
          const closeElapsedMs = Number((performance.now() - closeT0).toFixed(2));
          lastTurnRec.latencyMs = Number((lastTurnRec.latencyMs + closeElapsedMs).toFixed(2));
          lastTurnRec.usage.chatTokensIn += closeBucket.chatTokensIn;
          lastTurnRec.usage.chatTokensOut += closeBucket.chatTokensOut;
          lastTurnRec.usage.chatCalls += closeBucket.chatCalls;
          lastTurnRec.usage.embeddingTokensIn += closeBucket.embeddingTokensIn;
          lastTurnRec.usage.embeddingCalls += closeBucket.embeddingCalls;
          lastTurnRec.usage.usd += closeBucket.usd;
          lastTurnRec.usage.calls += closeBucket.calls;
        }
      }
    }
  } finally {
    await handle.close?.();
  }

  return {
    armId,
    scenarioId: scenario.id,
    runtimeDescriptor,
    turns: turnRecords,
  };
}

function ciToPctPair(ci) {
  return [
    Number(((ci?.lower ?? 0) * 100).toFixed(2)),
    Number(((ci?.upper ?? 0) * 100).toFixed(2)),
  ];
}

/**
 * Summarize per-arm accuracy, per-axis breakdown, inter-judge Cohen's kappa,
 * Wilson & bootstrap 95% CIs, latency p50/p95, and all-in USD cost metrics.
 */
export function summarizeArmMetrics({
  armId,
  armScenarioRuns,
  gradedProbesByArm,
  hasAnthropicCrossJudge,
  seed = DEFAULT_SEED,
}) {
  const allTurns = armScenarioRuns.flatMap((r) => r.turns);
  const latenciesAsc = allTurns.map((t) => t.latencyMs).sort((a, b) => a - b);
  const totalTurnUsd = allTurns.reduce((acc, t) => acc + (t.usage?.usd ?? 0), 0);
  const totalChatTokensIn = allTurns.reduce((acc, t) => acc + (t.usage?.chatTokensIn ?? 0), 0);
  const totalChatTokensOut = allTurns.reduce((acc, t) => acc + (t.usage?.chatTokensOut ?? 0), 0);
  const totalEmbeddingTokensIn = allTurns.reduce(
    (acc, t) => acc + (t.usage?.embeddingTokensIn ?? 0),
    0,
  );

  const probes = gradedProbesByArm.get(armId) ?? [];
  const totalProbes = probes.length;
  const primaryPasses = probes.map((p) => (p.primaryVerdict.pass ? 1 : 0));
  const secondaryPasses = probes.map((p) => (p.secondaryVerdict.pass ? 1 : 0));
  const consensusPasses = probes.map((p) =>
    p.primaryVerdict.pass && p.secondaryVerdict.pass ? 1 : 0,
  );

  const primaryCorrect = primaryPasses.reduce((a, b) => a + b, 0);
  const secondaryCorrect = secondaryPasses.reduce((a, b) => a + b, 0);
  const consensusCorrect = consensusPasses.reduce((a, b) => a + b, 0);

  const byAxis = {};
  for (const axis of PROBE_AXES) {
    const axisItems = probes.filter((p) => p.axis === axis);
    const n = axisItems.length;
    const pCorr = axisItems.filter((p) => p.primaryVerdict.pass).length;
    const sCorr = axisItems.filter((p) => p.secondaryVerdict.pass).length;
    const cCorr = axisItems.filter(
      (p) => p.primaryVerdict.pass && p.secondaryVerdict.pass,
    ).length;
    byAxis[axis] = {
      n,
      primaryCorrect: pCorr,
      primaryAccuracyPct: n > 0 ? Number(((pCorr / n) * 100).toFixed(2)) : 0,
      primaryWilson95Pct: ciToPctPair(wilsonInterval95(pCorr, n)),
      secondaryCorrect: sCorr,
      secondaryAccuracyPct: n > 0 ? Number(((sCorr / n) * 100).toFixed(2)) : 0,
      consensusCorrect: cCorr,
      consensusAccuracyPct: n > 0 ? Number(((cCorr / n) * 100).toFixed(2)) : 0,
      consensusWilson95Pct: ciToPctPair(wilsonInterval95(cCorr, n)),
    };
  }

  let anthropicSummary = null;
  if (hasAnthropicCrossJudge) {
    const anthPasses = probes.map((p) => (p.anthropicVerdict?.pass ? 1 : 0));
    const anthCorrect = anthPasses.reduce((a, b) => a + b, 0);
    anthropicSummary = {
      correct: anthCorrect,
      accuracyPct: totalProbes > 0 ? Number(((anthCorrect / totalProbes) * 100).toFixed(2)) : 0,
      wilson95Pct: ciToPctPair(wilsonInterval95(anthCorrect, totalProbes)),
      kappaVsPrimary: computeCohensKappa(primaryPasses, anthPasses),
    };
  }

  const scenarioCount = armScenarioRuns.length;
  const turnCount = allTurns.length;

  return {
    armId,
    runtimeDescriptor: armScenarioRuns[0]?.runtimeDescriptor ?? null,
    scenarioCount,
    turnCount,
    probeCount: totalProbes,
    primaryJudge: {
      correct: primaryCorrect,
      accuracyPct: totalProbes > 0 ? Number(((primaryCorrect / totalProbes) * 100).toFixed(2)) : 0,
      wilson95Pct: ciToPctPair(wilsonInterval95(primaryCorrect, totalProbes)),
      bootstrap95Pct: ciToPctPair(
        bootstrapAccuracyCI(primaryPasses, { resamples: 5_000, seed }),
      ),
    },
    secondaryJudge: {
      correct: secondaryCorrect,
      accuracyPct:
        totalProbes > 0 ? Number(((secondaryCorrect / totalProbes) * 100).toFixed(2)) : 0,
      wilson95Pct: ciToPctPair(wilsonInterval95(secondaryCorrect, totalProbes)),
    },
    strictDualConsensus: {
      correct: consensusCorrect,
      accuracyPct:
        totalProbes > 0 ? Number(((consensusCorrect / totalProbes) * 100).toFixed(2)) : 0,
      wilson95Pct: ciToPctPair(wilsonInterval95(consensusCorrect, totalProbes)),
      bootstrap95Pct: ciToPctPair(
        bootstrapAccuracyCI(consensusPasses, { resamples: 5_000, seed: seed + 17 }),
      ),
    },
    interJudgeCohensKappa: computeCohensKappa(primaryPasses, secondaryPasses),
    anthropicCrossJudge: anthropicSummary,
    byAxis,
    latencyMs: {
      mean: Number(mean(latenciesAsc).toFixed(2)),
      p50: Number(percentile(latenciesAsc, 50).toFixed(2)),
      p95: Number(percentile(latenciesAsc, 95).toFixed(2)),
    },
    cost: {
      totalRuntimeUsd: Number(totalTurnUsd.toFixed(6)),
      usdPerConversation:
        scenarioCount > 0 ? Number((totalTurnUsd / scenarioCount).toFixed(6)) : 0,
      usdPerTurn: turnCount > 0 ? Number((totalTurnUsd / turnCount).toFixed(6)) : 0,
      chatTokensIn: totalChatTokensIn,
      chatTokensOut: totalChatTokensOut,
      embeddingTokensIn: totalEmbeddingTokensIn,
    },
  };
}

/**
 * Full end-to-end orchestrator (exportable for deterministic offline unit tests).
 */
export async function runGmiVsAgentEvaluation(rawArgv = process.argv.slice(2), options = {}) {
  const args = typeof rawArgv === 'object' && !Array.isArray(rawArgv) ? rawArgv : parseGmiVsAgentArgs(rawArgv);
  if (args.help) {
    return { help: true };
  }

  const allScenarios = options.scenarios ?? GMI_VS_AGENT_SCENARIOS;
  const suiteStats = validateGmiVsAgentScenarios(allScenarios);

  let selectedScenarios = [...allScenarios];
  if (Array.isArray(args.scenarioIds) && args.scenarioIds.length > 0) {
    const byId = new Map(selectedScenarios.map((s) => [s.id, s]));
    selectedScenarios = args.scenarioIds.map((id) => {
      const found = byId.get(id);
      if (!found) throw new Error(`Scenario id '${id}' not found in GMI_VS_AGENT_SCENARIOS`);
      return found;
    });
  }
  if (typeof args.limit === 'number' && args.limit > 0) {
    selectedScenarios = selectedScenarios.slice(0, args.limit);
  }

  const startedAt = new Date().toISOString();
  const spendLedger = createSpendLedger(args.maxUsd);
  const usageTap = createGmiEvalUsageTap(spendLedger, args.embedder);
  // Install the global fetch tap before loading @framers/agentos or instantiating OpenAI SDK clients.
  usageTap.install();

  try {
    const runtime = await loadGmiVsAgentRuntime({
      repoRoot: options.repoRoot ?? REPO_ROOT,
      runtimeOverride: options.runtimeOverride ?? null,
    });

    // Determine whether optional Anthropic cross-judge is active.
    const anthropicKeyPresent = Boolean(
      options.anthropicKeyPresent ?? process.env.ANTHROPIC_API_KEY?.trim(),
    );
    const anthropicJudgeEnabled =
      args.anthropicJudge !== 'off' &&
      args.anthropicJudge !== 'none' &&
      (anthropicKeyPresent || (args.anthropicJudge !== 'auto' && Boolean(options.runtimeOverride)));
    const anthropicJudgeModel =
      args.anthropicJudge === 'auto' ? DEFAULT_ANTHROPIC_CROSS_JUDGE : args.anthropicJudge;

    const modelsToValidate = [
      ['--model', args.model],
      ['--embedder', args.embedder],
      ['--primary-judge', args.primaryJudge],
      ['--secondary-judge', args.secondaryJudge],
      ...(anthropicJudgeEnabled ? [['--anthropic-judge', anthropicJudgeModel]] : []),
    ];
    for (const [flagName, modelId] of modelsToValidate) {
      if (!resolvePrice(modelId)) {
        throw new Error(
          `Unpriced model '${modelId}' passed via ${flagName}; add pricing to MODEL_PRICES so spend-cap enforcement never treats paid calls as $0.`,
        );
      }
    }

    await fs.mkdir(args.runsDir, { recursive: true });
    const runId = args.runId ?? `gmi-vs-agent-${startedAt.replace(/[:.]/g, '-')}`;

    const runsByArm = new Map();
    for (const armId of args.arms) {
      const armScenarioRuns = [];
      for (const scenario of selectedScenarios) {
        const scenarioRun = await runScenarioForArm({
          armId,
          scenario,
          args,
          runtime,
          usageTap,
          spendLedger,
        });
        armScenarioRuns.push(scenarioRun);
      }
      runsByArm.set(armId, armScenarioRuns);

      const checkpointPath = path.join(args.runsDir, `${runId}--${armId}.json`);
      await writeRunJson(checkpointPath, {
        runId,
        armId,
        model: args.model,
        embedder: args.embedder,
        agentosVersion: runtime.version,
        ...(args.agentosGitSha ? { agentosGitSha: args.agentosGitSha } : {}),
        scenarios: armScenarioRuns,
      });
    }

    // Blind Dual Rubric Judging across all probes and active arms.
    const prng = mulberry32(args.seed);
    const gradedProbesByArm = new Map(args.arms.map((a) => [a, []]));
    const blindProbeAudit = [];

    const callJudgeTracked = async ({ provider = 'openai', model, prompt, label }) => {
      const res = await usageTap.runUntapped(() =>
        runtime.judgeCallFn({ provider, model, prompt, maxTokens: 220 }),
      );
      const usd = computeUsd(model, res.tokensIn ?? 0, res.tokensOut ?? 0);
      spendLedger.addJudge(usd, label);
      return { ...res, usd };
    };

    for (const scenario of selectedScenarios) {
      for (const sessionSpec of scenario.sessions) {
        for (const turn of sessionSpec.turns) {
          if (!turn.probe) continue;
          const probe = turn.probe;
          const turnWithSession = { ...turn, sessionIndex: sessionSpec.sessionIndex };
          const { codeToArm, armToCode, presentationOrder } = assignBlindArmCodes(args.arms, prng);

          const candidateResults = {};
          for (const code of presentationOrder) {
            const armId = codeToArm[code];
            const armRuns = runsByArm.get(armId) ?? [];
            const scRun = armRuns.find((r) => r.scenarioId === scenario.id);
            const turnRec = scRun?.turns.find((t) => t.turnNumber === turn.turnNumber);
            const sanitizedReply = turnRec?.sanitizedReply ?? '';

            const prompt = buildRubricJudgePrompt({
              scenario,
              turn: turnWithSession,
              probe,
              candidateCode: code,
              sanitizedReply,
            });

            const primaryRaw = await callJudgeTracked({
              provider: 'openai',
              model: args.primaryJudge,
              prompt,
              label: `primary-judge:${probe.probeId}:${code}`,
            });
            const primaryVerdict = parseRubricJudgeVerdict(primaryRaw.text);

            const secondaryRaw = await callJudgeTracked({
              provider: 'openai',
              model: args.secondaryJudge,
              prompt,
              label: `secondary-judge:${probe.probeId}:${code}`,
            });
            const secondaryVerdict = parseRubricJudgeVerdict(secondaryRaw.text);

            let anthropicVerdict = null;
            if (anthropicJudgeEnabled) {
              const anthRaw = await callJudgeTracked({
                provider: 'anthropic',
                model: anthropicJudgeModel,
                prompt,
                label: `anthropic-judge:${probe.probeId}:${code}`,
              });
              anthropicVerdict = parseRubricJudgeVerdict(anthRaw.text);
            }

            const gradedItem = {
              scenarioId: scenario.id,
              probeId: probe.probeId,
              axis: probe.axis,
              turnNumber: turn.turnNumber,
              blindCode: code,
              sanitizedReply,
              primaryVerdict,
              secondaryVerdict,
              anthropicVerdict,
            };
            gradedProbesByArm.get(armId).push(gradedItem);
            candidateResults[code] = {
              armId,
              primaryPass: primaryVerdict.pass,
              secondaryPass: secondaryVerdict.pass,
              ...(anthropicVerdict ? { anthropicPass: anthropicVerdict.pass } : {}),
            };
          }

          blindProbeAudit.push({
            probeId: probe.probeId,
            scenarioId: scenario.id,
            axis: probe.axis,
            presentationOrder,
            armToCode,
            candidateResults,
          });
        }
      }
    }

    // Position-Debiased Pairwise A/B (`gmi_full_adaptive` vs `plain_agent_dense_rag`)
    // evaluated in BOTH (1, 2) and (2, 1) presentation orders on substantive axes.
    let pairwiseSummary = null;
    if (
      args.arms.includes('gmi_full_adaptive') &&
      args.arms.includes('plain_agent_dense_rag')
    ) {
      const armA = 'gmi_full_adaptive';
      const armB = 'plain_agent_dense_rag';
      const pairwiseItems = [];

      for (const scenario of selectedScenarios) {
        const scA = (runsByArm.get(armA) ?? []).find((r) => r.scenarioId === scenario.id);
        const scB = (runsByArm.get(armB) ?? []).find((r) => r.scenarioId === scenario.id);
        for (const sessionSpec of scenario.sessions) {
          for (const turn of sessionSpec.turns) {
            if (!turn.probe || !PAIRWISE_AXES.includes(turn.probe.axis)) continue;
            const probe = turn.probe;
            const turnWithSession = { ...turn, sessionIndex: sessionSpec.sessionIndex };
            const replyA =
              scA?.turns.find((t) => t.turnNumber === turn.turnNumber)?.sanitizedReply ?? '';
            const replyB =
              scB?.turns.find((t) => t.turnNumber === turn.turnNumber)?.sanitizedReply ?? '';

            const forwardPrompt = buildPairwiseJudgePrompt({
              scenario,
              turn: turnWithSession,
              probe,
              reply1Text: replyA,
              reply2Text: replyB,
            });
            const reversePrompt = buildPairwiseJudgePrompt({
              scenario,
              turn: turnWithSession,
              probe,
              reply1Text: replyB,
              reply2Text: replyA,
            });

            const [pFwd, pRev, sFwd, sRev] = await Promise.all([
              callJudgeTracked({
                provider: 'openai',
                model: args.primaryJudge,
                prompt: forwardPrompt,
                label: `pairwise-primary-fwd:${probe.probeId}`,
              }),
              callJudgeTracked({
                provider: 'openai',
                model: args.primaryJudge,
                prompt: reversePrompt,
                label: `pairwise-primary-rev:${probe.probeId}`,
              }),
              callJudgeTracked({
                provider: 'openai',
                model: args.secondaryJudge,
                prompt: forwardPrompt,
                label: `pairwise-secondary-fwd:${probe.probeId}`,
              }),
              callJudgeTracked({
                provider: 'openai',
                model: args.secondaryJudge,
                prompt: reversePrompt,
                label: `pairwise-secondary-rev:${probe.probeId}`,
              }),
            ]);

            const pFwdVerdict = parsePairwiseJudgeVerdict(pFwd.text);
            const pRevVerdict = parsePairwiseJudgeVerdict(pRev.text);
            const sFwdVerdict = parsePairwiseJudgeVerdict(sFwd.text);
            const sRevVerdict = parsePairwiseJudgeVerdict(sRev.text);

            const primaryDebiased = resolvePositionDebiasedWinner(
              pFwdVerdict.better,
              pRevVerdict.better,
            );
            const secondaryDebiased = resolvePositionDebiasedWinner(
              sFwdVerdict.better,
              sRevVerdict.better,
            );

            pairwiseItems.push({
              probeId: probe.probeId,
              scenarioId: scenario.id,
              axis: probe.axis,
              primary: {
                forwardOrder12: pFwdVerdict.better,
                reverseOrder21: pRevVerdict.better,
                ...primaryDebiased,
              },
              secondary: {
                forwardOrder12: sFwdVerdict.better,
                reverseOrder21: sRevVerdict.better,
                ...secondaryDebiased,
              },
            });
          }
        }
      }

      const summarizeRater = (key) => {
        const gmiWins = pairwiseItems.filter((x) => x[key].winner === 'arm_a').length;
        const denseRagWins = pairwiseItems.filter((x) => x[key].winner === 'arm_b').length;
        const ties = pairwiseItems.filter((x) => x[key].winner === 'tie').length;
        const posBiased = pairwiseItems.filter((x) => x[key].positionBiasDetected).length;
        const nonTied = gmiWins + denseRagWins;
        return {
          totalComparisons: pairwiseItems.length,
          gmiFullAdaptiveWins: gmiWins,
          plainAgentDenseRagWins: denseRagWins,
          ties,
          positionBiasCollapsedToTie: posBiased,
          nonTiedDecisionCount: nonTied,
          gmiNonTiedWinRatePct: nonTied > 0 ? Number(((gmiWins / nonTied) * 100).toFixed(2)) : 0,
          gmiNonTiedWilson95Pct: ciToPctPair(wilsonInterval95(gmiWins, nonTied)),
        };
      };

      pairwiseSummary = {
        armA,
        armB,
        evaluatedOrders: ['(1=gmi_full_adaptive, 2=plain_agent_dense_rag)', '(1=plain_agent_dense_rag, 2=gmi_full_adaptive)'],
        axesIncluded: [...PAIRWISE_AXES],
        primaryJudge: summarizeRater('primary'),
        secondaryJudge: summarizeRater('secondary'),
        interJudgePairwiseCohensKappa: computeCohensKappa(
          pairwiseItems.map((x) => x.primary.winner),
          pairwiseItems.map((x) => x.secondary.winner),
        ),
        items: pairwiseItems,
      };
    }

    const armsReport = {};
    for (const armId of args.arms) {
      armsReport[armId] = summarizeArmMetrics({
        armId,
        armScenarioRuns: runsByArm.get(armId) ?? [],
        gradedProbesByArm,
        hasAnthropicCrossJudge: anthropicJudgeEnabled,
        seed: args.seed,
      });
    }

    const completedAt = new Date().toISOString();
    const ledgerSnap = spendLedger.snapshot();

    const receipt = {
      schemaVersion: RECEIPT_SCHEMA_VERSION,
      benchmarkId: BENCHMARK_RECEIPT_ID,
      suiteVersion: GMI_VS_AGENT_SUITE_VERSION,
      runId,
      startedAt,
      completedAt,
      runtimeEnvironment: {
        agentosVersion: runtime.version,
        ...(args.agentosGitSha ? { agentosGitSha: args.agentosGitSha } : {}),
        runtimeSource:
          args.agentosGitSha && runtime.source === 'vendor' ? 'vendor-git-sha' : runtime.source,
        supportsNeighborExpansion: runtime.supportsNeighborExpansion,
        supportsWorkerPool: runtime.supportsWorkerPool,
        nodeVersion: process.version,
      },
      evaluationProtocol: {
        matchedModel: args.model,
        matchedEmbedder: args.embedder,
        topK: args.topK,
        tokenBudget: DEFAULT_TOKEN_BUDGET,
        maxTokensPerReply: args.maxTokens,
        temperature: 0,
        rerankMode: args.rerank,
        localRerankModel: args.rerank === 'local' ? PINNED_LOCAL_RERANK_PRESET.model : null,
        localRerankRevision: args.rerank === 'local' ? PINNED_LOCAL_RERANK_PRESET.revision : null,
        primaryJudge: args.primaryJudge,
        secondaryJudge: args.secondaryJudge,
        anthropicCrossJudge: anthropicJudgeEnabled
          ? { enabled: true, model: anthropicJudgeModel }
          : {
              enabled: false,
              skippedReason: anthropicKeyPresent
                ? 'disabled via --anthropic-judge off'
                : 'ANTHROPIC_API_KEY not set in environment',
            },
        blindCandidateMasking: true,
        positionDebiasedPairwiseOrders: ['(1,2)', '(2,1)'],
        suiteShape: {
          selectedScenarios: selectedScenarios.length,
          totalAvailableScenarios: suiteStats.scenarioCount,
          sessionsPerScenario: 3,
          turnsPerScenario: 10,
          probesPerScenario: 6,
          frustratedScenarios: selectedScenarios.filter((s) => s.affectMode === 'frustrated').length,
          confusedScenarios: selectedScenarios.filter((s) => s.affectMode === 'confused').length,
        },
      },
      spendSummary: {
        runtimeUsd: Number(ledgerSnap.runtimeUsd.toFixed(6)),
        judgeUsd: Number(ledgerSnap.judgeUsd.toFixed(6)),
        totalUsd: Number(ledgerSnap.totalUsd.toFixed(6)),
        maxUsdCap: ledgerSnap.maxUsd,
      },
      arms: armsReport,
      pairwiseGmiFullVsDenseRag: pairwiseSummary,
      blindProbeAudit,
    };

    if (args.output) {
      await writeRunJson(args.output, receipt);
    }

    return receipt;
  } finally {
    usageTap.uninstall();
  }
}

function printHelp() {
  process.stdout.write(
    [
      'Usage: node vendors/run-gmi-vs-agent-eval.mjs [options]',
      '',
      'Options:',
      `  --model <id>              Shared chat model across all 4 arms (default: ${DEFAULT_AGENT_MODEL})`,
      `  --embedder <id>           Shared OpenAI embedding model (default: ${DEFAULT_EMBEDDER_MODEL})`,
      `  --primary-judge <id>      Primary blind rubric/pairwise judge (default: ${DEFAULT_PRIMARY_JUDGE})`,
      `  --secondary-judge <id>    Secondary blind rubric/pairwise judge (default: ${DEFAULT_SECONDARY_JUDGE})`,
      '  --anthropic-judge <id>    Optional Anthropic cross-judge ("auto", model id, or "off")',
      `  --arms <csv>              Comma-separated arm subset (default: ${ARM_IDS.join(',')})`,
      '  --scenarios <csv>         Optional comma-separated scenario IDs',
      '  --limit <n>               Optional cap on scenarios evaluated',
      `  --top-k <n>               Recalled memory limit (default: ${DEFAULT_TOP_K})`,
      '  --rerank <local|none>     Local MiniLM-L6 cross-encoder or none on GMI arms (default: local)',
      '  --neighbor-window <mode>  "auto", "0", or "1" (default: auto)',
      `  --max-usd <float>         Hard total USD spend cap (default: ${DEFAULT_MAX_USD})`,
      '  --agentos-git-sha <sha>   Optional 40-char git SHA recorded in checkpoints and receipt',
      `  --output <path>           JSON receipt path (default: ${DEFAULT_OUTPUT_PATH})`,
      '',
    ].join('\n'),
  );
}

const isDirectCliExecution =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectCliExecution) {
  runGmiVsAgentEvaluation(process.argv.slice(2))
    .then((res) => {
      if (res?.help) {
        printHelp();
        return;
      }
      process.stderr.write(
        `[gmi-vs-agent-eval] Completed ${res.evaluationProtocol.suiteShape.selectedScenarios} scenarios across ${Object.keys(res.arms).length} arms ($${res.spendSummary.totalUsd.toFixed(4)} / $${res.spendSummary.maxUsdCap.toFixed(2)} cap).\n`,
      );
    })
    .catch((err) => {
      process.stderr.write(`[gmi-vs-agent-eval] ERROR: ${err?.stack || err?.message || err}\n`);
      process.exitCode = 1;
    });
}
