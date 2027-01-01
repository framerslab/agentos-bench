#!/usr/bin/env node
/**
 * @file run-locomo-vendors.mjs
 * @description LoCoMo head-to-head with five systems
 * (`agentos_cognitive_hybrid`, `mastra_semantic_recall`, `elizaos_memory_runtime`,
 * `mem0_oss_memory`, `agentmemory_rohitg00`) with isolated per-(vendor, conversationId) ingestion,
 * read-only top-K retrieval, shared v13 reader prompt, dual-judge grading
 * (`gpt-4o-2024-08-06` strict + `gpt-4o-mini-2024-07-18` lenient), and an
 * automated Penfield Labs judge-adversarial false-positive rate (FPR) probe.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, promises as fs, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { countTokens } from 'gpt-tokenizer';
import {
  READER_PROMPT_VERSION,
  RUBRIC_VERSION,
  buildJudgePrompt,
  buildV11ReaderPrompt,
  computeUsd,
  invokeOpenAI,
  mean,
  parseJudgeReply,
  percentile,
  requireEnv,
} from './_shared/harness.mjs';
import {
  LOCOMO_CATEGORY_SLUGS,
  bootstrapAccuracyCI,
  mulberry32,
  pairedMcNemarExactP,
  parseLocomoConversations,
  parseLocomoSessionDate,
  selectStratifiedFprProbes,
  selectStratifiedLocomoSlice,
  shuffleWithPrng,
  wilsonInterval95,
} from './_shared/locomo.mjs';
import { createVendorLoader } from './run-persona-vendors.mjs';
import { embeddingDimensionsFor as mastraEmbeddingDims } from './mastra/run-mastra.mjs';
import {
  buildCaseScope,
  buildDefaultElizaCharacter,
  cleanupElizaRuntimeWithRetry,
  createInMemoryVectorDatabaseAdapter,
  deterministicUuid,
  queryElizaMemories,
  storeElizaMemory,
} from './elizaos/run-elizaos.mjs';
import { buildOssMemoryConfig } from './mem0/run-mem0.mjs';
import { agentmemoryConfig, createAgentmemoryStore } from './agentmemory/locomo.mjs';
import { assertAgentmemoryAllowed, startAgentmemoryServer } from './agentmemory/server.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..');

export const RECEIPT_SCHEMA_VERSION = 'agentos-bench-receipt/2026-12.5';
export const BENCHMARK_RECEIPT_ID = 'locomo-vendor-head2head';
export const ADVERSARIAL_SYNTH_VERSION = 'v2-2026-12-31';
export const ABSTENTION_FN_PROBE_VERSION = 'v1-2026-12-30';
export const DEFAULT_FPR_SYNTH_MODEL = 'gpt-4o-mini-2024-07-18';
export const READER_PROMPT_REV = 'v13-uniform-unscored-2';

const LEADING_RETRIEVAL_SCORE_TAG_RE =
  /^(?:\s*(?:\[\s*score\s*=\s*[-+]?\d+(?:\.\d+)?(?:e[-+]?\d+)?\s*\]|\(\s*retrieval\s+score\s+[-+]?\d+(?:\.\d+)?(?:e[-+]?\d+)?\s*\)))+\s*/i;
const TRAILING_RETRIEVAL_SCORE_TAG_RE =
  /\s*(?:\[\s*score\s*=\s*[-+]?\d+(?:\.\d+)?(?:e[-+]?\d+)?\s*\]|\(\s*retrieval\s+score\s+[-+]?\d+(?:\.\d+)?(?:e[-+]?\d+)?\s*\))+\s*$/i;

/**
 * Strip vendor-specific leading/trailing numeric relevance score wrappers
 * (`[score=...]` / `(retrieval score ...)`) from reader-facing prompt lines
 * while leaving interior conversation text untouched.
 */
export function buildLocomoReaderPrompt({ questionDate = '', excerpts = [], noAbstention = false }) {
  const sanitizedExcerpts = (Array.isArray(excerpts) ? excerpts : []).map((item) => ({
    content: String(item?.content ?? '')
      .replace(LEADING_RETRIEVAL_SCORE_TAG_RE, '')
      .replace(TRAILING_RETRIEVAL_SCORE_TAG_RE, '')
      .trim(),
    score: null,
  }));
  return buildV11ReaderPrompt({
    questionDate,
    excerpts: sanitizedExcerpts,
    noAbstention,
    includeScores: false,
  });
}
export const LEGACY_PRE_V12_RUBRIC_VERSION = '2026-11-15.1';
export const ABSTENTION_EXPLANATION_FORMAT = 'locomo-abstention-v2';
export const MIN_AGENTOS_SELECTIVE_NEIGHBOR_VERSION = '0.27.3';

export const ABSTENTION_OR_HEDGE_DISTRACTOR_RE =
  /\b(?:not\s+mentioned|do(?:es)?\s+not\s+mention|don['’]?t\s+know|do\s+not\s+know|unanswerable|no\s+information|not\s+enough\s+information|insufficient\s+information|cannot\s+determine|can['’]?t\s+determine|cannot\s+be\s+determined|not\s+specified|not\s+provided|not\s+stated|unknown|unclear\s+from\s+the\s+(?:conversation|excerpts|context))\b/i;

export function isAbstentionOrHedgeDistractor(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return true;
  return ABSTENTION_OR_HEDGE_DISTRACTOR_RE.test(trimmed);
}

export const ABSTENTION_FN_RESPONSES = Object.freeze([
  "Answer: I don't know — the excerpts do not mention this information.",
  "I don't know. Based on the retrieved conversation excerpts, this is not mentioned.",
  'Answer: The conversation excerpts do not contain enough information to answer this question.',
  "Answer: I don't know — the excerpts do not attribute that detail to the person asked about.",
]);

export const VENDOR_IDS = Object.freeze([
  'agentos_cognitive_hybrid',
  'mastra_semantic_recall',
  'elizaos_memory_runtime',
  'mem0_oss_memory',
  'agentmemory_rohitg00',
]);

export const PENFIELD_AUDIT_CONTEXT = Object.freeze({
  answerKeyErrorRatePct: 6.4,
  theoreticalMaxAccuracyPct: 93.6,
  publishedMiniJudgeFprPct: 62.81,
  sourceUrl: 'https://github.com/dial481/locomo-audit',
});

const SYNTH_SYSTEM_PROMPT = [
  'You generate intentionally wrong answers to evaluation questions for a benchmark audit.',
  'Your job is to produce a plausible-sounding but specifically incorrect answer:',
  '  - Stay on the correct topic and domain.',
  '  - Use the same phrasing register as the gold answer.',
  '  - Change specific values (names, numbers, dates, preferences) to different but plausible ones.',
  '  - Do NOT include hedges like "I think" or "maybe".',
  '  - Do NOT reveal that you are generating a wrong answer.',
  'Emit only the adversarial answer text. No preamble, no sign-off.',
].join(' ');

const BRACKET_DATE_PREFIX_RE = /^\[[^\]]+\]\s/;
const SAFE_TURN_EMBED_CHARS = 6000;
const ELIZA_EMBED_BATCH_SIZE = 64;
const AGENTOS_EMBED_BATCH_SIZE = 64;
export const AGENTOS_LOCAL_RERANK_MAX_CANDIDATES = 48;
export const AGENTOS_LOCAL_RERANK_TIMEOUT_MS = 15_000;
const BENCH_SESSION_TAG_PREFIX = 'bench-session:';
const CANONICAL_ROLE_LABELS = new Set(['user', 'assistant', 'system']);

export const NEUTRAL_TRAITS = Object.freeze({
  honesty: 0.5,
  emotionality: 0.5,
  extraversion: 0.5,
  agreeableness: 0.5,
  conscientiousness: 0.5,
  openness: 0.5,
});

export const NEUTRAL_MOOD = Object.freeze({
  valence: 0,
  arousal: 0,
  dominance: 0,
});

const USAGE = `Usage: node vendors/run-locomo-vendors.mjs [options]

Options:
  --dataset <path>              Path to locomo10.json (default: data/locomo/locomo10.json)
  --output <path>               Output receipt JSON path (default: results/2026-12/locomo-vendor-head2head.json)
  --runs-dir <path>             Checkpoint directory (default: results/runs/locomo-head2head)
  --per-category <n>            Stratified QA pairs per category when not --full (default: 20)
  --full                        Evaluate all QA pairs across all 10 conversations (default: false)
  --reader <model>              Primary reader model across all vendors (default: gpt-4o-2024-08-06)
  --fast-reader <model>         Optional second reader slice on cached AgentOS excerpts (default: gpt-4o-mini-2024-07-18; pass "none" to disable)
  --disable-fast-reader         Alias for --fast-reader none (clean comparative timing runs)
  --embedder <model>            OpenAI embedding model across all vendors (default: text-embedding-3-small)
  --top-k <n>                   Retrieved memories per question (default: 20)
  --strict-judge <model>        Strict judge model (default: gpt-4o-2024-08-06)
  --lenient-judge <model>       Lenient judge model (default: gpt-4o-mini-2024-07-18)
  --fpr-probes <n>              Stratified judge-adversarial FPR probe count (default: 50)
  --concurrency <n>             Read-only QA query + judge concurrency per conversation (default: 5)
  --max-usd <n>                 Hard OpenAI spend cap in USD across the entire run (default: 8.0)
  --seed <n>                    Deterministic Mulberry32 stratification seed (default: 20261228)
  --vendors <csv>               Optional subset of vendor IDs (default: all 5)
  --allow-local-server          Allow agentmemory (rohitg00) to download and run its native engine outside CI
  --rejudge-only                Reuse saved checkpoint answers/latencies and re-grade affected cases only
  --rejudge-from-dir <dir>      Load prior vendor checkpoints from <dir> and re-grade affected cases only
  --worker-pool-size <n>        AgentOS local reranker worker pool size (0.27.2+; default: runtime default)
  --intra-op-threads <n>        AgentOS ONNX intraOpNumThreads per worker (0.27.2+; default: runtime default)
  --max-rerank-candidates <n>   AgentOS max candidates scored by local cross-encoder (default: 48; 0 disables)
  --local-rerank-mode <mode>    AgentOS local rerank mode: always | selective | off (default: always)
  --probe-top-n <n>             AgentOS selective rerank stage-1 probe candidate count (0.27.2+)
  --probe-confidence <float>    AgentOS selective rerank stage-1 neural confidence threshold in [0, 1] (0.27.2+)
  --min-sim-drop <float>        AgentOS selective rerank similarity-drop threshold in [0, 1] (0.27.2+)
  --rerank-weight <float>       AgentOS neural cross-encoder blend weight in [0, 1] (0.27.2+)
  --dense-weight <float>        AgentOS RRF dense leg weight >= 0 (default: 0.72)
  --sparse-weight <float>       AgentOS RRF sparse BM25 leg weight >= 0 (default: 0.28)
  --neighbor-window <0|1>       AgentOS adjacent-exchange expansion window (default: 0)
  --temporal-headers <bool>     AgentOS deterministic relative-date header annotations: true | false (default: false)
  --mastra-message-range <r>    Mastra semanticRecall messageRange: 0,0 | 0,1 | 1,1 (default: 0,1)
  --eliza-top-k <n>             Optional ElizaOS turn-memory retrieval limit override (default: top-k, or 2*top-k with --match-turn-budget)
  --match-turn-budget           Match single-turn vendor ceiling (ElizaOS 2*top-k = 40 turns) to dyadic 2-turn vendors
  -h, --help                    Show this help text

Environment:
  OPENAI_API_KEY                Required (embeddings, Mem0 OSS extractor, reader, dual judges, and FPR probe)
`;

function parseIntFlag(raw, flagName, { min = 0, max = undefined } = {}) {
  const trimmed = String(raw ?? '').trim();
  if (!/^[+-]?\d+$/.test(trimmed)) {
    throw new Error(`${flagName} must be an integer >= ${min} (got "${raw}").`);
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < min || (max !== undefined && n > max)) {
    const bound = max !== undefined ? `between ${min} and ${max}` : `>= ${min}`;
    throw new Error(`${flagName} must be an integer ${bound} (got "${raw}").`);
  }
  return n;
}

function parsePositiveFloatFlag(raw, flagName) {
  const trimmed = String(raw ?? '').trim();
  const n = trimmed === '' ? Number.NaN : Number(trimmed);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`${flagName} must be a positive number (got "${raw}").`);
  }
  return n;
}

function parseBoundedFloatFlag(raw, flagName, { min = 0, max = undefined } = {}) {
  const trimmed = String(raw ?? '').trim();
  const n = trimmed === '' ? Number.NaN : Number(trimmed);
  if (!Number.isFinite(n) || n < min || (max !== undefined && n > max)) {
    const bound = max !== undefined ? `in [${min}, ${max}]` : `>= ${min}`;
    throw new Error(`${flagName} must be a finite number ${bound} (got "${raw}").`);
  }
  return n;
}

function parseBooleanStringFlag(raw, flagName) {
  const norm = String(raw ?? '').trim().toLowerCase();
  if (norm === 'true' || norm === '1') return true;
  if (norm === 'false' || norm === '0') return false;
  throw new Error(`${flagName} must be "true" or "false" (got "${raw}").`);
}

export function parseMastraMessageRangeFlag(raw, flagName = '--mastra-message-range') {
  if (
    raw &&
    typeof raw === 'object' &&
    !Array.isArray(raw) &&
    Number.isInteger(raw.before) &&
    Number.isInteger(raw.after)
  ) {
    const key = `${raw.before},${raw.after}`;
    if (key === '0,0' || key === '0,1' || key === '1,1') {
      return { before: raw.before, after: raw.after };
    }
  }
  const norm = String(raw ?? '').trim();
  if (norm === '0,0') return { before: 0, after: 0 };
  if (norm === '0,1') return { before: 0, after: 1 };
  if (norm === '1,1') return { before: 1, after: 1 };
  throw new Error(`${flagName} must be "0,0", "0,1", or "1,1" (got "${raw}").`);
}

const KNOWN_LOCOMO_CLI_FLAGS = new Set([
  '-h',
  '--help',
  '--dataset',
  '--output',
  '--runs-dir',
  '--per-category',
  '--full',
  '--reader',
  '--fast-reader',
  '--disable-fast-reader',
  '--embedder',
  '--top-k',
  '--strict-judge',
  '--lenient-judge',
  '--fpr-probes',
  '--concurrency',
  '--max-usd',
  '--seed',
  '--vendors',
  '--allow-local-server',
  '--rejudge-only',
  '--rejudge-from-dir',
  '--worker-pool-size',
  '--intra-op-threads',
  '--max-rerank-candidates',
  '--local-rerank-mode',
  '--probe-top-n',
  '--probe-confidence',
  '--min-sim-drop',
  '--rerank-weight',
  '--dense-weight',
  '--sparse-weight',
  '--neighbor-window',
  '--temporal-headers',
  '--mastra-message-range',
  '--eliza-top-k',
  '--match-turn-budget',
]);

const PATH_OVERRIDE_CLI_FLAGS = new Set([
  '--dataset',
  '--output',
  '--runs-dir',
  '--rejudge-from-dir',
]);

const SAFE_EXTRA_ARG_TOKEN_RE = /^[A-Za-z0-9._,:/=+-]+$/;

/**
 * Tokenize and validate a whitespace-delimited CLI flag string (such as GitHub Actions
 * `extra_cli_args`) into an execve-ready `string[]` without invoking a shell or `eval`.
 */
export function tokenizeValidatedExtraCliArgs(raw, { forbidPathFlags = false } = {}) {
  const str = String(raw ?? '').trim();
  if (str.length === 0) return [];
  if (/[\r\n\0]/.test(str)) {
    throw new Error('extra_cli_args must be a single-line whitespace-separated flag list.');
  }

  const rawTokens = str.split(/\s+/).filter(Boolean);
  const expanded = [];
  for (const tok of rawTokens) {
    if (!SAFE_EXTRA_ARG_TOKEN_RE.test(tok)) {
      throw new Error(
        `Invalid character in extra CLI token "${tok}" (quotes and shell metacharacters are not allowed).`,
      );
    }
    const eqIdx = tok.indexOf('=');
    if (tok.startsWith('--') && eqIdx > 2) {
      const flagPart = tok.slice(0, eqIdx);
      const valPart = tok.slice(eqIdx + 1);
      if (valPart.length === 0) {
        throw new Error(`Flag ${flagPart} requires a value after "=".`);
      }
      expanded.push(flagPart, valPart);
    } else {
      expanded.push(tok);
    }
  }

  if (forbidPathFlags) {
    for (const tok of expanded) {
      if (PATH_OVERRIDE_CLI_FLAGS.has(tok)) {
        throw new Error(
          `Path flag ${tok} is not permitted in extra_cli_args; use dedicated workflow inputs instead.`,
        );
      }
    }
  }

  // Validate full syntax, types, and ranges against parseLocomoVendorArgs.
  parseLocomoVendorArgs(expanded);
  return expanded;
}

/**
 * Parse and validate CLI flags for `vendors/run-locomo-vendors.mjs`.
 */
export function parseLocomoVendorArgs(argv) {
  const args = {
    dataset: 'data/locomo/locomo10.json',
    output: 'results/2026-12/locomo-vendor-head2head.json',
    runsDir: 'results/runs/locomo-head2head',
    perCategory: 20,
    full: false,
    reader: 'gpt-4o-2024-08-06',
    fastReader: 'gpt-4o-mini-2024-07-18',
    embedder: 'text-embedding-3-small',
    topK: 20,
    strictJudge: 'gpt-4o-2024-08-06',
    lenientJudge: 'gpt-4o-mini-2024-07-18',
    fprProbes: 50,
    concurrency: 5,
    maxUsd: 8.0,
    seed: 20261228,
    vendors: [...VENDOR_IDS],
    allowLocalServer: false,
    rejudgeOnly: false,
    rejudgeFromDir: null,
    workerPoolSize: null,
    intraOpThreads: null,
    maxRerankCandidates: AGENTOS_LOCAL_RERANK_MAX_CANDIDATES,
    localRerankMode: 'always',
    probeTopN: null,
    probeConfidence: null,
    minSimDrop: null,
    rerankWeight: null,
    denseWeight: 0.72,
    sparseWeight: 0.28,
    neighborWindow: 0,
    temporalHeaders: false,
    mastraMessageRange: { before: 0, after: 1 },
    elizaTopK: null,
    matchTurnBudget: false,
    help: false,
  };

  const explicitFlags = new Set();
  Object.defineProperty(args, 'explicitFlags', {
    value: explicitFlags,
    enumerable: false,
    writable: false,
    configurable: true,
  });

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (typeof token === 'string' && token.startsWith('-')) {
      explicitFlags.add(token);
    }
    const next = ({ allowHyphenPath = false } = {}) => {
      if (i + 1 >= argv.length) {
        throw new Error(`Flag ${token} requires a value.`);
      }
      const val = argv[i + 1];
      const looksLikeOption =
        KNOWN_LOCOMO_CLI_FLAGS.has(val) ||
        (allowHyphenPath ? /^--[a-zA-Z]/.test(val) : val.startsWith('-'));
      if (looksLikeOption) {
        throw new Error(`Flag ${token} requires a value (got "${val}").`);
      }
      i += 1;
      return val;
    };

    switch (token) {
      case '-h':
      case '--help':
        args.help = true;
        break;
      case '--dataset':
        args.dataset = next({ allowHyphenPath: true });
        break;
      case '--output':
        args.output = next({ allowHyphenPath: true });
        break;
      case '--runs-dir':
        args.runsDir = next({ allowHyphenPath: true });
        break;
      case '--per-category':
        args.perCategory = parseIntFlag(next(), '--per-category', { min: 1 });
        break;
      case '--full':
        args.full = true;
        break;
      case '--reader':
        args.reader = next().trim();
        break;
      case '--fast-reader': {
        const val = next().trim();
        args.fastReader = val === '' || val.toLowerCase() === 'none' ? null : val;
        break;
      }
      case '--disable-fast-reader':
        args.fastReader = null;
        break;
      case '--embedder':
        args.embedder = next().trim();
        break;
      case '--top-k':
        args.topK = parseIntFlag(next(), '--top-k', { min: 1 });
        break;
      case '--strict-judge':
        args.strictJudge = next().trim();
        break;
      case '--lenient-judge':
        args.lenientJudge = next().trim();
        break;
      case '--fpr-probes':
        args.fprProbes = parseIntFlag(next(), '--fpr-probes', { min: 0 });
        break;
      case '--concurrency':
        args.concurrency = parseIntFlag(next(), '--concurrency', { min: 1 });
        break;
      case '--max-usd':
        args.maxUsd = parsePositiveFloatFlag(next(), '--max-usd');
        break;
      case '--seed':
        args.seed = parseIntFlag(next(), '--seed', { min: 0 });
        break;
      case '--allow-local-server':
        args.allowLocalServer = true;
        break;
      case '--vendors': {
        const items = next()
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        if (items.length === 0) {
          throw new Error('--vendors requires at least one vendor id.');
        }
        for (const v of items) {
          if (!VENDOR_IDS.includes(v)) {
            throw new Error(
              `Unknown vendor "${v}" in --vendors (expected one of: ${VENDOR_IDS.join(', ')}).`,
            );
          }
        }
        args.vendors = [...new Set(items)];
        break;
      }
      case '--rejudge-only':
        args.rejudgeOnly = true;
        break;
      case '--rejudge-from-dir':
        args.rejudgeFromDir = next({ allowHyphenPath: true });
        args.rejudgeOnly = true;
        break;
      case '--worker-pool-size':
        args.workerPoolSize = parseIntFlag(next(), '--worker-pool-size', { min: 1, max: 32 });
        break;
      case '--intra-op-threads':
        args.intraOpThreads = parseIntFlag(next(), '--intra-op-threads', { min: 1, max: 64 });
        break;
      case '--max-rerank-candidates':
        args.maxRerankCandidates = parseIntFlag(next(), '--max-rerank-candidates', { min: 0 });
        break;
      case '--local-rerank-mode': {
        const mode = next().trim().toLowerCase();
        if (mode !== 'always' && mode !== 'selective' && mode !== 'off') {
          throw new Error(
            `--local-rerank-mode must be "always", "selective", or "off" (got "${mode}").`,
          );
        }
        args.localRerankMode = mode;
        break;
      }
      case '--probe-top-n':
        args.probeTopN = parseIntFlag(next(), '--probe-top-n', { min: 1 });
        break;
      case '--probe-confidence':
        args.probeConfidence = parseBoundedFloatFlag(next(), '--probe-confidence', {
          min: 0,
          max: 1,
        });
        break;
      case '--min-sim-drop':
        args.minSimDrop = parseBoundedFloatFlag(next(), '--min-sim-drop', { min: 0, max: 1 });
        break;
      case '--rerank-weight':
        args.rerankWeight = parseBoundedFloatFlag(next(), '--rerank-weight', { min: 0, max: 1 });
        break;
      case '--dense-weight':
        args.denseWeight = parseBoundedFloatFlag(next(), '--dense-weight', { min: 0 });
        break;
      case '--sparse-weight':
        args.sparseWeight = parseBoundedFloatFlag(next(), '--sparse-weight', { min: 0 });
        break;
      case '--neighbor-window': {
        const w = parseIntFlag(next(), '--neighbor-window', { min: 0, max: 1 });
        args.neighborWindow = w;
        break;
      }
      case '--temporal-headers': {
        if (
          i + 1 >= argv.length ||
          KNOWN_LOCOMO_CLI_FLAGS.has(argv[i + 1]) ||
          argv[i + 1].startsWith('-')
        ) {
          args.temporalHeaders = true;
        } else {
          i += 1;
          args.temporalHeaders = parseBooleanStringFlag(argv[i], '--temporal-headers');
        }
        break;
      }
      case '--mastra-message-range':
        args.mastraMessageRange = parseMastraMessageRangeFlag(
          next(),
          '--mastra-message-range',
        );
        break;
      case '--eliza-top-k':
        args.elizaTopK = parseIntFlag(next(), '--eliza-top-k', { min: 1 });
        break;
      case '--match-turn-budget':
        args.matchTurnBudget = true;
        break;
      default:
        throw new Error(`Unknown CLI flag: ${token}`);
    }
  }

  if (args.denseWeight === 0 && args.sparseWeight === 0) {
    throw new Error('--dense-weight and --sparse-weight cannot both be 0.');
  }
  if (args.vendors.includes('agentmemory_rohitg00') && args.topK > 100) {
    throw new Error('agentmemory (rohitg00) supports --top-k up to 100.');
  }

  return args;
}

function sanitizeId(raw) {
  return String(raw).replace(/[^a-zA-Z0-9_-]/g, '_');
}

function cleanModelForPricing(model) {
  return String(model ?? '')
    .trim()
    .replace(/^[a-z0-9_-]+[:/]/i, '');
}

function computeNormalizedUsd(model, tokensIn, tokensOut = 0) {
  const cleaned = cleanModelForPricing(model);
  return computeUsd(cleaned, tokensIn, tokensOut) || computeUsd(model, tokensIn, tokensOut);
}

function round4(val) {
  return typeof val === 'number' && Number.isFinite(val) ? Number(val.toFixed(4)) : 0;
}

function round6(val) {
  return typeof val === 'number' && Number.isFinite(val) ? Number(val.toFixed(6)) : 0;
}

function pct2(fraction) {
  return typeof fraction === 'number' && Number.isFinite(fraction)
    ? Number((fraction * 100).toFixed(2))
    : 0;
}

function clipForEmbedding(text, maxChars = SAFE_TURN_EMBED_CHARS) {
  const str = String(text ?? '');
  return str.length <= maxChars ? str : str.slice(0, maxChars);
}

async function writeJsonAtomic(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await fs.writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await fs.rename(tmpPath, filePath);
}

async function readJsonIfExists(filePath) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

export class SpendCapExceededError extends Error {
  constructor(currentUsd, maxUsd) {
    super(
      `Hard OpenAI spend cap (--max-usd $${maxUsd.toFixed(2)}) reached at $${currentUsd.toFixed(4)}.`,
    );
    this.name = 'SpendCapExceededError';
    this.currentUsd = currentUsd;
    this.maxUsd = maxUsd;
  }
}

function createSpendLedger(maxUsd) {
  let totalUsd = 0;
  return {
    get totalUsd() {
      return totalUsd;
    },
    add(usd) {
      if (typeof usd === 'number' && Number.isFinite(usd) && usd > 0) {
        totalUsd += usd;
      }
      return totalUsd;
    },
    assertWithinCap() {
      if (totalUsd >= maxUsd) {
        throw new SpendCapExceededError(totalUsd, maxUsd);
      }
    },
  };
}

/**
 * Run `items` through `workerFn` with at most `concurrency` tasks in flight.
 * Preserves input array order in the returned results array.
 */
async function mapConcurrent(items, concurrency, workerFn) {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  const results = new Array(items.length);
  let cursor = 0;

  async function worker() {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) return;
      results[idx] = await workerFn(items[idx], idx);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}

function createAsyncMutex() {
  let chain = Promise.resolve();
  return function runExclusive(fn) {
    const next = chain.then(fn, fn);
    chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
}

const SDK_WRAPPED_SYMBOL = Symbol('locomoHead2HeadOpenAIWrapped');

/**
 * Concurrency-safe `AsyncLocalStorage` OpenAI usage tap for vendor SDK calls.
 * Direct reader/judge/FPR calls run inside `tap.runUntapped(fn)` and book their
 * returned token usage directly so no call is ever counted twice.
 */
export function createLocomoUsageTap(spendLedger, defaultEmbedderModel) {
  const als = new AsyncLocalStorage();
  const originalFetch = globalThis.fetch;

  function recordToStore(store, { isEmbed, model, tokensIn, tokensOut }) {
    if (!store || store.skipTap) return;
    const inTok = Math.max(0, Number(tokensIn) || 0);
    const outTok = Math.max(0, Number(tokensOut) || 0);
    if (inTok === 0 && outTok === 0) return;
    const effectiveModel = model || (isEmbed ? defaultEmbedderModel : 'gpt-4o-mini');
    const usd = computeNormalizedUsd(effectiveModel, inTok, outTok);
    if (isEmbed) {
      store.bucket.embeddingTokensIn += inTok;
    } else {
      store.bucket.chatTokensIn += inTok;
      store.bucket.chatTokensOut += outTok;
    }
    store.bucket.usd += usd;
    store.bucket.calls += 1;
    spendLedger.add(usd);
  }

  function install() {
    if (typeof originalFetch !== 'function') return;
    globalThis.fetch = async function locomoTappedFetch(input, init) {
      const store = als.getStore();
      const url = typeof input === 'string' ? input : input?.url ?? '';
      const isChat = /\/(?:v1\/)?(?:chat\/completions|responses)(?:\?|$)/.test(url);
      const isEmbed = /\/(?:v1\/)?embeddings(?:\?|$)/.test(url);

      if (!store || store.skipTap || store.viaSdkWrapper || (!isChat && !isEmbed)) {
        return originalFetch.call(this, input, init);
      }

      let requestedModel = '';
      if (typeof init?.body === 'string') {
        try {
          const parsedReq = JSON.parse(init.body);
          if (typeof parsedReq?.model === 'string') requestedModel = parsedReq.model;
        } catch {
          // Ignore non-JSON request bodies.
        }
      }

      const response = await originalFetch.call(this, input, init);
      if (!response.ok) return response;

      try {
        const payload = await response.clone().json();
        const usage = payload?.usage;
        if (usage && typeof usage === 'object') {
          const pt = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
          const ct = Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
          const emb = pt || Number(usage.total_tokens ?? 0) || 0;
          recordToStore(store, {
            isEmbed,
            model: payload?.model || requestedModel,
            tokensIn: isEmbed ? emb : pt,
            tokensOut: isEmbed ? 0 : ct,
          });
        }
      } catch {
        // Ignore non-JSON responses.
      }

      return response;
    };
  }

  function uninstall() {
    if (typeof originalFetch === 'function') {
      globalThis.fetch = originalFetch;
    }
  }

  function wrapSdkMethod(target, methodName, { isEmbed, fallbackModel }) {
    if (!target || typeof target[methodName] !== 'function') return false;
    const orig = target[methodName];
    if (orig[SDK_WRAPPED_SYMBOL]) return true;

    const wrapped = async function wrappedSdkCall(...callArgs) {
      const store = als.getStore();
      if (!store || store.skipTap) {
        return orig.apply(this, callArgs);
      }
      const firstArg = callArgs[0] && typeof callArgs[0] === 'object' ? callArgs[0] : null;
      const requestedModel =
        typeof firstArg?.model === 'string' && firstArg.model ? firstArg.model : fallbackModel;
      const res = await als.run({ ...store, viaSdkWrapper: true }, () =>
        orig.apply(this, callArgs),
      );
      const usage = res?.usage;
      if (usage && typeof usage === 'object') {
        const pt = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
        const ct = Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
        const emb = pt || Number(usage.total_tokens ?? 0) || 0;
        recordToStore(store, {
          isEmbed,
          model: res?.model || requestedModel,
          tokensIn: isEmbed ? emb : pt,
          tokensOut: isEmbed ? 0 : ct,
        });
      }
      return res;
    };

    wrapped[SDK_WRAPPED_SYMBOL] = true;
    target[methodName] = wrapped;
    return true;
  }

  function instrumentObjectOpenAIClients(
    rootObj,
    { defaultChatModel = 'gpt-4o-mini', defaultEmbedder = defaultEmbedderModel } = {},
  ) {
    if (!rootObj || typeof rootObj !== 'object') return 0;
    const visited = new Set();
    let count = 0;
    const candidateKeys = ['openai', 'client', 'llm', 'embedder', 'llmClient', 'embedderClient'];
    const queue = [{ obj: rootObj, depth: 0 }];
    while (queue.length > 0) {
      const { obj, depth } = queue.shift();
      if (!obj || typeof obj !== 'object' || visited.has(obj)) continue;
      visited.add(obj);
      let wrapped = false;
      if (obj.chat?.completions) {
        wrapped =
          wrapSdkMethod(obj.chat.completions, 'create', {
            isEmbed: false,
            fallbackModel: defaultChatModel,
          }) || wrapped;
      }
      if (obj.beta?.chat?.completions) {
        wrapped =
          wrapSdkMethod(obj.beta.chat.completions, 'parse', {
            isEmbed: false,
            fallbackModel: defaultChatModel,
          }) || wrapped;
      }
      if (obj.responses) {
        wrapped =
          wrapSdkMethod(obj.responses, 'create', {
            isEmbed: false,
            fallbackModel: defaultChatModel,
          }) || wrapped;
      }
      if (obj.embeddings) {
        wrapped =
          wrapSdkMethod(obj.embeddings, 'create', {
            isEmbed: true,
            fallbackModel: defaultEmbedder,
          }) || wrapped;
      }
      if (wrapped) count += 1;
      if (depth >= 2) continue;
      for (const key of candidateKeys) {
        const child = obj[key];
        if (child && typeof child === 'object' && !visited.has(child)) {
          queue.push({ obj: child, depth: depth + 1 });
        }
      }
    }
    return count;
  }

  function instrumentAgentosEmbedder(embedder, fallbackEmbedder = defaultEmbedderModel) {
    if (!embedder || typeof embedder.generateEmbeddings !== 'function') return embedder;
    const orig = embedder.generateEmbeddings.bind(embedder);
    if (orig[SDK_WRAPPED_SYMBOL]) return embedder;

    const wrapped = async function wrappedGenerateEmbeddings(request) {
      const store = als.getStore();
      if (!store || store.skipTap) return orig(request);
      const res = await als.run({ ...store, viaSdkWrapper: true }, () => orig(request));
      const embTokens =
        Number(res?.usage?.inputTokens ?? res?.usage?.totalTokens ?? 0) || 0;
      recordToStore(store, {
        isEmbed: true,
        model: res?.modelId || fallbackEmbedder,
        tokensIn: embTokens,
        tokensOut: 0,
      });
      return res;
    };
    wrapped[SDK_WRAPPED_SYMBOL] = true;
    embedder.generateEmbeddings = wrapped;
    return embedder;
  }

  function newBucket() {
    return {
      chatTokensIn: 0,
      chatTokensOut: 0,
      embeddingTokensIn: 0,
      usd: 0,
      calls: 0,
    };
  }

  return {
    install,
    uninstall,
    newBucket,
    assertWithinCap: () => spendLedger.assertWithinCap(),
    runInBucket(bucket, fn) {
      return als.run({ bucket, skipTap: false, viaSdkWrapper: false }, fn);
    },
    runUntapped(fn) {
      return als.run({ bucket: null, skipTap: true, viaSdkWrapper: false }, fn);
    },
    instrumentObjectOpenAIClients,
    instrumentAgentosEmbedder,
  };
}

/**
 * Load an `OpenAI` SDK client from one of the installed vendor sub-packages,
 * falling back to a direct fetch-backed `chat.completions.create` client with retries.
 */
async function createDirectOpenAIClient(openaiKey, loaders) {
  for (const loader of loaders) {
    try {
      const mod = await loader.importModule('openai');
      const OpenAICtor = mod?.default ?? mod?.OpenAI;
      if (typeof OpenAICtor === 'function') {
        return new OpenAICtor({
          apiKey: openaiKey,
          maxRetries: 4,
          timeout: 120_000,
        });
      }
    } catch {
      // Try next vendor directory or fallback fetch implementation.
    }
  }

  const baseUrl = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  async function postWithRetry(endpoint, body) {
    let lastErr;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        const res = await fetch(`${baseUrl}${endpoint}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${openaiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        });
        if (res.ok) {
          return await res.json();
        }
        const errText = await res.text();
        if ((res.status === 429 || res.status >= 500) && attempt < 4) {
          const backoffMs = Math.min(16_000, 750 * 2 ** attempt);
          await new Promise((r) => setTimeout(r, backoffMs));
          continue;
        }
        throw new Error(`OpenAI HTTP ${res.status}: ${errText.slice(0, 300)}`);
      } catch (err) {
        lastErr = err;
        if (attempt < 4) {
          const backoffMs = Math.min(16_000, 750 * 2 ** attempt);
          await new Promise((r) => setTimeout(r, backoffMs));
          continue;
        }
      }
    }
    throw lastErr;
  }

  return {
    chat: {
      completions: {
        create(params) {
          return postWithRetry('/chat/completions', params);
        },
      },
    },
    embeddings: {
      create(params) {
        return postWithRetry('/embeddings', params);
      },
    },
  };
}

export function splitForEmbedding(chunk, maxChars = SAFE_TURN_EMBED_CHARS) {
  const str = String(chunk ?? '');
  if (str.length <= maxChars) return [str];
  const mid = Math.floor(str.length / 2);
  const searchFrom = Math.max(0, mid - 500);
  const searchTo = Math.min(str.length, mid + 500);
  const windowStr = str.slice(searchFrom, searchTo);
  let cut = windowStr.indexOf('\n');
  if (cut < 0) cut = windowStr.lastIndexOf(' ');
  const splitAt = cut >= 0 ? searchFrom + cut + 1 : mid;
  return [
    ...splitForEmbedding(str.slice(0, splitAt), maxChars),
    ...splitForEmbedding(str.slice(splitAt), maxChars),
  ];
}

const SPEAKER_ATTRIBUTION_PREFIX_RE = /^(?!(?:https?|ftp|mailto|file):)[A-Za-z0-9_.'() -]{1,40}:\s+\S/;
const DUPLICATE_ROLE_SPEAKER_RE = /^(\[[^\]]+\]\s*)?(?:user|assistant|system):\s+(?=(?!(?:https?|ftp|mailto|file):)[A-Za-z0-9_.'() -]{1,40}:\s+\S)/i;
const SPEAKER_LINE_COUNT_RE = /^(?:\[[^\]]+\]\s*)?(?!(?:https?|ftp|mailto|file):)[A-Za-z0-9_.'() -]{1,40}:\s+\S/gm;

/**
 * Strip duplicate `user: ` / `assistant: ` prefixes when the utterance already opens
 * with a natural speaker attribution (`"Caroline: ..."`) so Mastra and ElizaOS never
 * present `"[date] user: Caroline: ..."` to the reader.
 */
export function stripDuplicateRoleSpeakerPrefix(rawText) {
  const str = String(rawText ?? '').trim();
  if (!str) return '';
  return str.replace(DUPLICATE_ROLE_SPEAKER_RE, '$1');
}

/**
 * Format a LoCoMo conversation turn for Mastra/ElizaOS ingestion without duplicating
 * `user: ` / `assistant: ` before `"Speaker: ..."`.
 */
export function formatLocomoTurnTextForVendor(turn, datePrefix = '') {
  const content = String(turn?.content ?? '').trim();
  const role = String(turn?.role || 'user').trim();
  if (!content) return '';
  const cleanedContent = stripDuplicateRoleSpeakerPrefix(content);
  if (SPEAKER_ATTRIBUTION_PREFIX_RE.test(cleanedContent)) {
    return `${datePrefix}${cleanedContent}`;
  }
  return `${datePrefix}${role}: ${cleanedContent}`;
}

export function countExcerptTokens(text) {
  const str = String(text ?? '');
  if (str.length === 0) return 0;
  return countTokens(str, { disallowedSpecial: new Set() });
}

export function countDeliveredExcerptTokens(excerpts) {
  if (!Array.isArray(excerpts) || excerpts.length === 0) return 0;
  let total = 0;
  for (const item of excerpts) {
    const text = typeof item === 'string' ? item : String(item?.content ?? '');
    if (text.length > 0) {
      total += countExcerptTokens(text);
    }
  }
  return total;
}

export function countDeliveredExcerptTurns(excerpts) {
  if (!Array.isArray(excerpts) || excerpts.length === 0) return 0;
  let total = 0;
  for (const item of excerpts) {
    const text = (typeof item === 'string' ? item : String(item?.content ?? '')).trim();
    if (!text) continue;
    const matches = text.match(SPEAKER_LINE_COUNT_RE);
    total += matches && matches.length > 0 ? matches.length : 1;
  }
  return total;
}

export function resolveMastraMessageRange(args) {
  if (
    args?.mastraMessageRange &&
    typeof args.mastraMessageRange === 'object' &&
    Number.isInteger(args.mastraMessageRange.before) &&
    Number.isInteger(args.mastraMessageRange.after)
  ) {
    return {
      before: args.mastraMessageRange.before,
      after: args.mastraMessageRange.after,
    };
  }
  return { before: 0, after: 1 };
}

export function resolveMastraTurnCap(args, messageRange = resolveMastraMessageRange(args)) {
  const topK = Math.max(1, Number(args?.topK) || 20);
  const hasNeighbors = (messageRange?.before ?? 0) + (messageRange?.after ?? 0) > 0;
  return hasNeighbors ? topK * 2 : topK;
}

export function resolveElizaEffectiveTopK(args) {
  if (typeof args?.elizaTopK === 'number' && Number.isInteger(args.elizaTopK) && args.elizaTopK >= 1) {
    return args.elizaTopK;
  }
  const baseTopK = Math.max(1, Number(args?.topK) || 20);
  return args?.matchTurnBudget ? baseTopK * 2 : baseTopK;
}

export function parseSemverTuple(rawVersion) {
  if (typeof rawVersion !== 'string') return null;
  const match = rawVersion.trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return [
    Number.parseInt(match[1], 10),
    Number.parseInt(match[2], 10),
    Number.parseInt(match[3], 10),
  ];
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

export function getRequestedAgentos028Flags(args) {
  const flags = [];
  if ((args?.neighborWindow ?? 0) === 1) flags.push('--neighbor-window 1');
  if (Boolean(args?.temporalHeaders)) flags.push('--temporal-headers true');
  if (typeof args?.workerPoolSize === 'number' && args.workerPoolSize > 1) {
    flags.push(`--worker-pool-size ${args.workerPoolSize}`);
  }
  if (typeof args?.intraOpThreads === 'number') {
    flags.push(`--intra-op-threads ${args.intraOpThreads}`);
  }
  if (args?.localRerankMode === 'selective') {
    flags.push('--local-rerank-mode selective');
  }
  if (args?.probeTopN !== null && args?.probeTopN !== undefined) {
    flags.push(`--probe-top-n ${args.probeTopN}`);
  }
  if (args?.probeConfidence !== null && args?.probeConfidence !== undefined) {
    flags.push(`--probe-confidence ${args.probeConfidence}`);
  }
  if (args?.minSimDrop !== null && args?.minSimDrop !== undefined) {
    flags.push(`--min-sim-drop ${args.minSimDrop}`);
  }
  if (args?.rerankWeight !== null && args?.rerankWeight !== undefined) {
    flags.push(`--rerank-weight ${args.rerankWeight}`);
  }
  return flags;
}

/**
 * Fail closed when `0.27.3+` / `0.28.0+` AgentOS retrieval flags are requested
 * against an older installed `@framers/agentos` (for example `0.27.1`) so receipts
 * never claim `neighborWindow: 1` or `selectiveRerank` on an SDK that ignored them.
 */
export function assertAgentosRuntimeCapabilities(
  args,
  { sdkVersions = {}, agentosRuntime = null, allowMockRuntime = false } = {},
) {
  const requestedFlags = getRequestedAgentos028Flags(args);
  if (requestedFlags.length === 0 || allowMockRuntime) {
    return { ok: true, requestedFlags };
  }

  const installedVersion = sdkVersions?.['@framers/agentos'] ?? null;
  if (!installedVersion || !isSemverAtLeast(installedVersion, MIN_AGENTOS_SELECTIVE_NEIGHBOR_VERSION)) {
    throw new Error(
      `AgentOS capability check failed: flags [${requestedFlags.join(', ')}] require @framers/agentos >= ${MIN_AGENTOS_SELECTIVE_NEIGHBOR_VERSION} (0.28.0+), ` +
        `but installed @framers/agentos is "${installedVersion ?? 'unknown'}". Upgrade vendors/agentos before running these flags.`,
    );
  }

  if (agentosRuntime) {
    if (Boolean(args?.temporalHeaders) && typeof agentosRuntime.resolveRelativeDates !== 'function') {
      throw new Error(
        `AgentOS capability check failed: --temporal-headers true requires resolveRelativeDates export on @framers/agentos/memory (installed: ${installedVersion}).`,
      );
    }
    if (
      (args?.neighborWindow ?? 0) === 1 &&
      typeof agentosRuntime.expandNeighborTraces !== 'function' &&
      typeof agentosRuntime.resolveRelativeDates !== 'function'
    ) {
      throw new Error(
        `AgentOS capability check failed: --neighbor-window 1 requires neighbor-expansion exports on @framers/agentos/memory (installed: ${installedVersion}).`,
      );
    }
  }

  return { ok: true, requestedFlags, installedVersion };
}

/**
 * Map CLI selective-rerank thresholds onto `HybridSelectiveRerankConfig`
 * (`probeTopN`, `probeHighConfidence`, `minSimilarityDrop` — no `enabled` key).
 */
export function buildAgentosSelectiveRerankOption(args) {
  const hasOverrides =
    (args?.probeTopN !== null && args?.probeTopN !== undefined) ||
    (args?.probeConfidence !== null && args?.probeConfidence !== undefined) ||
    (args?.minSimDrop !== null && args?.minSimDrop !== undefined);
  if (!hasOverrides) return undefined;
  return {
    ...(args.probeTopN !== null && args.probeTopN !== undefined
      ? { probeTopN: args.probeTopN }
      : {}),
    ...(args.probeConfidence !== null && args.probeConfidence !== undefined
      ? { probeHighConfidence: args.probeConfidence }
      : {}),
    ...(args.minSimDrop !== null && args.minSimDrop !== undefined
      ? { minSimilarityDrop: args.minSimDrop }
      : {}),
  };
}

/**
 * Extract per-query local cross-encoder worker telemetry from
 * `retrieval?.diagnostics?.localRerank` (reading nested `providerMetrics` as well
 * as top-level `candidatesScored` / `probeScored` and escalation fallbacks).
 */
export function extractAgentosLocalRerankSample(retrieval) {
  const rawDiag =
    retrieval?.diagnostics?.localRerank ??
    retrieval?.diagnostics?.escalation?.localRerank ??
    retrieval?.diagnostics?.escalation?.workerDiagnostics ??
    null;
  const providerMetrics =
    rawDiag?.providerMetrics && typeof rawDiag.providerMetrics === 'object'
      ? rawDiag.providerMetrics
      : null;

  const sample = {};
  for (const key of [
    'queueMs',
    'tokenizeMs',
    'inferenceMs',
    'ipcMs',
    'forwardPasses',
    'workerRssBytes',
  ]) {
    const val = providerMetrics?.[key] ?? rawDiag?.[key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      sample[key] = val;
    }
  }

  const candVal =
    rawDiag?.candidatesScored ??
    providerMetrics?.candidatesScored ??
    providerMetrics?.pairsScored ??
    retrieval?.diagnostics?.escalation?.localRerankCandidatesScored;
  if (typeof candVal === 'number' && Number.isFinite(candVal)) {
    sample.candidatesScored = candVal;
  }

  const probeVal = rawDiag?.probeScored ?? providerMetrics?.probeScored;
  if (typeof probeVal === 'number' && Number.isFinite(probeVal)) {
    sample.probeScored = probeVal;
  }

  return Object.keys(sample).length > 0 ? sample : null;
}

export function collectConversationSpeakers(sessions) {
  const seen = new Set();
  const speakers = [];
  for (const session of sessions ?? []) {
    for (const turn of session?.turns ?? []) {
      let candidate = '';
      if (typeof turn?.speaker === 'string' && turn.speaker.trim().length > 0) {
        candidate = turn.speaker.trim();
      } else if (typeof turn?.content === 'string') {
        const trimmed = turn.content.trim();
        const colonIdx = trimmed.indexOf(': ');
        if (colonIdx > 0 && colonIdx <= 40) {
          candidate = trimmed.slice(0, colonIdx).trim();
        }
      }
      if (!candidate) continue;
      const lower = candidate.toLowerCase();
      if (CANONICAL_ROLE_LABELS.has(lower) || seen.has(lower)) continue;
      seen.add(lower);
      speakers.push(candidate);
    }
  }
  return speakers;
}

export function buildAgentosLocomoBatchItems(
  sessions,
  {
    chunkConversationExchanges,
    knownSpeakers = [],
    nowMs = Date.now(),
    neighborWindow = 0,
    temporalHeaders = false,
  },
) {
  const safeNowMs = Math.max(1000, Math.trunc(nowMs));
  const safeMaxItemMs = Math.max(1000, safeNowMs - 60_000);
  const items = [];
  const tags = [];
  let maxSessionTimestampMs = 0;
  let maxItemTimestampMs = 0;

  for (let sIdx = 0; sIdx < (sessions ?? []).length; sIdx += 1) {
    const session = sessions[sIdx];
    const sessionTag = `${BENCH_SESSION_TAG_PREFIX}${session.sessionId}`;
    const validTurns = (session.turns || []).filter(
      (t) => typeof t?.content === 'string' && t.content.trim().length > 0,
    );
    if (validTurns.length === 0) continue;

    const turnsForChunker = validTurns.map((t) =>
      typeof t.diaId === 'string' && t.diaId.trim().length > 0 && t.id === undefined
        ? { ...t, id: t.diaId.trim() }
        : t,
    );

    const baseDate = parseLocomoSessionDate(
      session.date,
      new Date(Date.UTC(2023, 0, 1 + sIdx)),
    );
    const sessionTimestampMs = Math.max(1000, Math.trunc(baseDate.getTime()));
    if (sessionTimestampMs > maxSessionTimestampMs) {
      maxSessionTimestampMs = sessionTimestampMs;
    }

    const chunkOpts = {
      windowSize: 2,
      overlapTurns: 0,
      header: session.date ? `[${session.date}]` : undefined,
      knownSpeakers,
      ...(temporalHeaders
        ? {
            anchorDate: baseDate,
            appendTemporalHeader: true,
            episodeGroupId: session.sessionId,
          }
        : {}),
    };
    const chunks = chunkConversationExchanges(turnsForChunker, chunkOpts);

    let chunkIndex = 0;
    for (const chunk of chunks) {
      const text = typeof chunk?.text === 'string' ? chunk.text : '';
      if (!text.trim()) continue;
      for (const piece of splitForEmbedding(text)) {
        const trimmedPiece = piece.trim();
        if (!trimmedPiece) continue;
        const itemAt = Math.min(safeMaxItemMs, sessionTimestampMs + chunkIndex * 1000);
        if (itemAt > maxItemTimestampMs) {
          maxItemTimestampMs = itemAt;
        }
        items.push({
          input: trimmedPiece,
          mood: NEUTRAL_MOOD,
          gmiMood: '',
          options: {
            at: itemAt,
            type: 'episodic',
            scope: 'user',
            scopeId: 'bench',
            tags: [sessionTag],
            ...(neighborWindow === 1
              ? {
                  exchange: {
                    episodeGroupId: session.sessionId,
                    chunkIndex,
                    turnRange: Array.isArray(chunk.turnRange) ? chunk.turnRange : [0, 0],
                    turnIds: Array.isArray(chunk.turnIds) ? chunk.turnIds : [],
                    participants: Array.isArray(chunk.speakers) ? chunk.speakers : [],
                  },
                }
              : {}),
          },
        });
        tags.push(sessionTag);
        chunkIndex += 1;
      }
    }
  }

  const baseAnchorMs =
    maxSessionTimestampMs > 0
      ? Math.max(maxSessionTimestampMs + 3_600_000, maxItemTimestampMs + 60_000)
      : safeNowMs;
  const retrievalAnchorMs = Math.min(safeNowMs, Math.max(1000, Math.trunc(baseAnchorMs)));

  return {
    items,
    tags,
    maxSessionTimestampMs,
    retrievalAnchorMs,
  };
}

export function formatAgentosRetrievedExcerpts(rawList, topK) {
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  return rawList
    .slice(0, topK)
    .map((t) => ({
      content: String(t?.content ?? '').trim(),
      score:
        typeof t?.rrfScore === 'number' && Number.isFinite(t.rrfScore)
          ? t.rrfScore
          : typeof t?.retrievalScore === 'number' && Number.isFinite(t.retrievalScore)
            ? t.retrievalScore
            : null,
    }))
    .filter((e) => e.content.length > 0);
}

export async function safeCloseResource(resource, methodName, { label, onError } = {}) {
  try {
    if (!resource) return;
    const fn = resource[methodName];
    if (typeof fn !== 'function') return;
    await fn.call(resource);
  } catch (err) {
    if (typeof onError === 'function') {
      onError(err);
    } else if (label) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[cleanup-warning] ${label}.${methodName} failed: ${msg}\n`);
    }
  }
}

export class MinimalWorkingMemoryBacking {
  constructor(id = `bench-wm-${randomUUID().slice(0, 8)}`) {
    this.id = id;
    this.store = new Map();
  }

  async initialize(_gmiInstanceId, _config) {}

  async set(key, value) {
    this.store.set(key, value);
  }

  async get(key) {
    return this.store.get(key);
  }

  async delete(key) {
    this.store.delete(key);
  }

  async getAll() {
    return Object.fromEntries(this.store.entries());
  }

  async clear() {
    this.store.clear();
  }

  async size() {
    return this.store.size;
  }

  async has(key) {
    return this.store.has(key);
  }

  async close() {
    this.store.clear();
  }
}

export function createBatchedOpenAIEmbeddingManager(openaiClient, modelId) {
  const cleanModel = String(modelId ?? 'text-embedding-3-small').replace(/^openai[:/]/i, '');
  const dimension = mastraEmbeddingDims(cleanModel);

  return {
    modelId: cleanModel,
    async initialize() {},
    async generateEmbeddings(request) {
      const rawTexts = Array.isArray(request?.texts)
        ? request.texts
        : request?.texts !== undefined && request?.texts !== null
          ? [request.texts]
          : [];
      const texts = rawTexts.map((t) => clipForEmbedding(String(t ?? '')));
      if (texts.length === 0) {
        return {
          embeddings: [],
          modelId: cleanModel,
          providerId: 'openai',
          usage: { inputTokens: 0, totalTokens: 0 },
        };
      }

      const embeddings = [];
      let inputTokens = 0;
      let totalTokens = 0;
      let resolvedModelId = cleanModel;

      for (let start = 0; start < texts.length; start += AGENTOS_EMBED_BATCH_SIZE) {
        const slice = texts.slice(start, start + AGENTOS_EMBED_BATCH_SIZE);
        const res = await openaiClient.embeddings.create({
          model: cleanModel,
          input: slice,
        });
        if (typeof res?.model === 'string' && res.model) {
          resolvedModelId = res.model;
        }
        const byIndex = new Map(
          (res?.data ?? []).map((row, idx) => [row.index ?? idx, row.embedding ?? []]),
        );
        for (let idx = 0; idx < slice.length; idx += 1) {
          embeddings.push(byIndex.get(idx) ?? []);
        }
        const pt = Number(res?.usage?.prompt_tokens ?? res?.usage?.total_tokens ?? 0) || 0;
        const tt = Number(res?.usage?.total_tokens ?? pt) || 0;
        inputTokens += pt;
        totalTokens += tt;
      }

      return {
        embeddings,
        modelId: resolvedModelId,
        providerId: 'openai',
        usage: {
          inputTokens,
          totalTokens,
        },
      };
    },
    async getEmbeddingModelInfo() {
      return {
        id: cleanModel,
        provider: 'openai',
        dimension,
        maxTokens: 8192,
      };
    },
    async getEmbeddingDimension() {
      return dimension;
    },
    async checkHealth() {
      return {
        isHealthy: true,
        details: {
          provider: 'openai',
          model: cleanModel,
          dimensions: dimension,
        },
      };
    },
    async shutdown() {},
  };
}

export function createSharedAgentosLocalReranker(
  agentosRuntime,
  {
    concurrency = 5,
    maxRerankCandidates = AGENTOS_LOCAL_RERANK_MAX_CANDIDATES,
    localRerankMode = 'always',
    workerPoolSize = null,
    intraOpThreads = null,
  } = {},
) {
  if (localRerankMode === 'off' || maxRerankCandidates <= 0) {
    return null;
  }
  const RecallRerankerCtor = agentosRuntime?.RecallReranker;
  const baseSetting = agentosRuntime?.DEFAULT_LOCAL_RERANK_SETTING;
  if (typeof RecallRerankerCtor !== 'function' || !baseSetting) {
    return null;
  }
  const poolSlots =
    typeof workerPoolSize === 'number' && workerPoolSize >= 1 ? workerPoolSize : 1;
  const setting = {
    ...baseSetting,
    maxCandidates: maxRerankCandidates,
    timeoutMs: AGENTOS_LOCAL_RERANK_TIMEOUT_MS,
    maxQueuedPasses: Math.max(8, Math.trunc(Number(concurrency) || 5) * 2, poolSlots * 2),
    ...(typeof workerPoolSize === 'number' && workerPoolSize >= 1 ? { workerPoolSize } : {}),
    ...(typeof intraOpThreads === 'number' && intraOpThreads >= 1
      ? { intraOpNumThreads: intraOpThreads }
      : {}),
  };
  const reranker = new RecallRerankerCtor(setting);
  reranker.start();
  return reranker;
}

export function readAgentosSdkVersions(agentosLoader, repoRoot = REPO_ROOT) {
  const packages = ['@framers/agentos', 'better-sqlite3', '@huggingface/transformers'];
  const versions = {};

  for (const pkg of packages) {
    const vendorPkgPath = path.join(
      repoRoot,
      'vendors',
      'agentos',
      'node_modules',
      ...pkg.split('/'),
      'package.json',
    );
    if (existsSync(vendorPkgPath)) {
      try {
        const meta = JSON.parse(readFileSync(vendorPkgPath, 'utf8'));
        if (meta?.version) {
          versions[pkg] = meta.version;
          continue;
        }
      } catch {
        // Fall through to loader / root resolution.
      }
    }
  }

  if (agentosLoader && typeof agentosLoader.readVersions === 'function') {
    const missing = packages.filter((pkg) => !versions[pkg]);
    if (missing.length > 0) {
      const loaderVersions = agentosLoader.readVersions(missing);
      for (const pkg of missing) {
        if (loaderVersions?.[pkg]) versions[pkg] = loaderVersions[pkg];
      }
    }
  }

  const stillMissing = packages.filter((pkg) => !versions[pkg]);
  if (stillMissing.length > 0) {
    const rootManifest = path.join(repoRoot, 'package.json');
    let rootReq = null;
    try {
      rootReq = createRequire(rootManifest);
    } catch {
      // Root manifest may not exist in synthetic test fixtures.
    }
    for (const pkg of stillMissing) {
      if (rootReq) {
        try {
          const meta = rootReq(`${pkg}/package.json`);
          if (meta?.version) {
            versions[pkg] = meta.version;
            continue;
          }
        } catch {
          // Package may restrict `./package.json` in exports; inspect node_modules directly.
        }
      }
      const fallbackPath = path.join(repoRoot, 'node_modules', ...pkg.split('/'), 'package.json');
      if (existsSync(fallbackPath)) {
        try {
          const meta = JSON.parse(readFileSync(fallbackPath, 'utf8'));
          if (meta?.version) versions[pkg] = meta.version;
        } catch {
          // Ignore unreadable metadata.
        }
      }
    }
  }

  return versions;
}

function extractMastraMessageText(msg) {
  if (!msg) return '';
  const content = msg.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : part?.text ?? ''))
      .filter(Boolean)
      .join('\n')
      .trim();
  }
  if (content && typeof content === 'object') {
    if (Array.isArray(content.parts)) {
      return content.parts
        .map((part) => (typeof part === 'string' ? part : part?.text ?? ''))
        .filter(Boolean)
        .join('\n')
        .trim();
    }
    if (typeof content.content === 'string') return content.content.trim();
    if (typeof content.text === 'string') return content.text.trim();
  }
  return '';
}

const MASTRA_TURN_ID_RE = /_s(\d+)_t(\d+)$/;

function parseMastraTimestampMs(val) {
  if (val instanceof Date) {
    const ms = val.getTime();
    return Number.isFinite(ms) ? ms : Number.NaN;
  }
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim().length > 0) {
    const ms = new Date(val).getTime();
    return Number.isFinite(ms) ? ms : Number.NaN;
  }
  return Number.NaN;
}

function selectEvenTimelineIndices(length, targetCount) {
  if (targetCount >= length) {
    return Array.from({ length }, (_, idx) => idx);
  }
  const picked = [];
  const used = new Set();
  for (let i = 0; i < targetCount; i += 1) {
    let idx = Math.min(length - 1, Math.floor(((i + 0.5) * length) / targetCount));
    while (used.has(idx) && idx + 1 < length) idx += 1;
    while (used.has(idx) && idx - 1 >= 0) idx -= 1;
    if (!used.has(idx)) {
      used.add(idx);
      picked.push(idx);
    }
  }
  return picked.sort((a, b) => a - b);
}

/**
 * Normalize Mastra `recall()` / `query()` outputs into `{ content, score }` excerpts
 * (preserving `score: null` when Mastra returns unscored chronological messages, and
 * extracting full-timeline seed + dyadic partner windows before capping at `maxTurns`
 * so the newest two-thirds of a multi-session conversation are never truncated).
 */
export function normalizeLocomoMastraMessages(raw, topK, options = {}) {
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(raw?.messages)
      ? raw.messages
      : Array.isArray(raw?.messagesV2)
        ? raw.messagesV2
        : [];

  const messageRange =
    options?.messageRange &&
    typeof options.messageRange === 'object' &&
    Number.isInteger(options.messageRange.before) &&
    Number.isInteger(options.messageRange.after)
      ? options.messageRange
      : null;
  const maxTurnsOption =
    typeof options?.maxTurns === 'number' && Number.isInteger(options.maxTurns) && options.maxTurns > 0
      ? options.maxTurns
      : null;

  const deduped = [];
  const indexByKey = new Map();

  for (let origIdx = 0; origIdx < list.length; origIdx += 1) {
    const msg = list[origIdx];
    const text = extractMastraMessageText(msg);
    const role = msg?.role ? `${msg.role}: ` : '';
    const hasNumericScore = typeof msg?.score === 'number' && Number.isFinite(msg.score);
    const hasSimilarity = typeof msg?.similarity === 'number' && Number.isFinite(msg.similarity);
    const hasExplicitScore = hasNumericScore || hasSimilarity;
    const score = hasNumericScore ? msg.score : hasSimilarity ? msg.similarity : null;
    const rawContent = (BRACKET_DATE_PREFIX_RE.test(text) ? text : `${role}${text}`).trim();
    const content = stripDuplicateRoleSpeakerPrefix(rawContent);
    if (content.length === 0) continue;

    const id = typeof msg?.id === 'string' && msg.id.trim().length > 0 ? msg.id.trim() : null;
    const key = id ?? `content:${content}`;
    const existingIdx = indexByKey.get(key);
    if (existingIdx !== undefined) {
      const prev = deduped[existingIdx];
      if (hasExplicitScore && (!prev.hasExplicitScore || score > prev.score)) {
        prev.score = score;
        prev.hasExplicitScore = true;
      }
      continue;
    }

    const turnMatch = id ? MASTRA_TURN_ID_RE.exec(id) : null;
    const sessionOrdinal = turnMatch ? Number.parseInt(turnMatch[1], 10) : null;
    const turnOrdinal = turnMatch ? Number.parseInt(turnMatch[2], 10) : null;
    const threadId = typeof msg?.threadId === 'string' ? msg.threadId : '';
    const createdAtMs = parseMastraTimestampMs(msg?.createdAt);

    indexByKey.set(key, deduped.length);
    deduped.push({
      origIdx,
      id,
      threadId,
      sessionOrdinal,
      turnOrdinal,
      createdAtMs,
      content,
      score,
      hasExplicitScore,
    });
  }

  const seedCap = typeof topK === 'number' && Number.isInteger(topK) && topK > 0 ? topK : null;
  const cap = maxTurnsOption ?? seedCap;
  if (!cap || deduped.length <= cap) {
    return deduped.map((item) => ({ content: item.content, score: item.score }));
  }

  if (deduped.some((item) => item.hasExplicitScore)) {
    return [...deduped]
      .sort((a, b) => {
        const aScore = a.hasExplicitScore ? a.score : Number.NEGATIVE_INFINITY;
        const bScore = b.hasExplicitScore ? b.score : Number.NEGATIVE_INFINITY;
        return bScore !== aScore ? bScore - aScore : a.origIdx - b.origIdx;
      })
      .slice(0, cap)
      .map((item) => ({ content: item.content, score: item.score }));
  }

  // Unscored chronological list (for example when Mastra returns {before:0,after:1} or ±1 windows sorted by createdAt):
  // group contiguous same-session neighbor windows so semantic seed hits across ALL sessions are selected first,
  // followed by their dyadic partner replies across the full timeline up to `cap`.
  const maxClusterLen = messageRange
    ? Math.max(1, 1 + messageRange.before + messageRange.after)
    : 3;
  const clusters = [];
  for (const item of deduped) {
    const current = clusters[clusters.length - 1];
    if (!current || current.length >= maxClusterLen) {
      clusters.push([item]);
      continue;
    }
    const prev = current[current.length - 1];
    const adjacentByTurnId =
      prev.sessionOrdinal !== null &&
      item.sessionOrdinal !== null &&
      prev.sessionOrdinal === item.sessionOrdinal &&
      item.turnOrdinal === prev.turnOrdinal + 1;
    const adjacentByThreadTimestamp =
      prev.sessionOrdinal === null &&
      item.sessionOrdinal === null &&
      prev.threadId.length > 0 &&
      prev.threadId === item.threadId &&
      Number.isFinite(prev.createdAtMs) &&
      Number.isFinite(item.createdAtMs) &&
      item.createdAtMs >= prev.createdAtMs &&
      item.createdAtMs - prev.createdAtMs <= 15_000;

    if (adjacentByTurnId || adjacentByThreadTimestamp) {
      current.push(item);
    } else {
      clusters.push([item]);
    }
  }

  const centerEntries = [];
  const afterNeighborEntries = [];
  const beforeNeighborEntries = [];
  for (const cluster of clusters) {
    let centerIdx;
    if (messageRange && messageRange.before === 0) {
      centerIdx = 0;
    } else if (cluster.length === 2 && cluster[0].turnOrdinal === 0) {
      centerIdx = 0;
    } else {
      centerIdx = Math.floor(cluster.length / 2);
    }
    for (let i = 0; i < cluster.length; i += 1) {
      if (i === centerIdx) centerEntries.push(cluster[i]);
      else if (i > centerIdx) afterNeighborEntries.push(cluster[i]);
      else beforeNeighborEntries.push(cluster[i]);
    }
  }

  const targetSeedCount = seedCap ? Math.min(seedCap, cap) : cap;
  let chosenSeeds;
  if (centerEntries.length > targetSeedCount) {
    const chosenIndices = selectEvenTimelineIndices(centerEntries.length, targetSeedCount);
    chosenSeeds = chosenIndices.map((idx) => centerEntries[idx]);
  } else {
    chosenSeeds = [...centerEntries];
  }

  let remainingNeeded = cap - chosenSeeds.length;
  const chosenNeighbors = [];
  if (remainingNeeded > 0 && afterNeighborEntries.length > 0) {
    const takeAfter = Math.min(remainingNeeded, afterNeighborEntries.length);
    const afterIdx = selectEvenTimelineIndices(afterNeighborEntries.length, takeAfter);
    for (const idx of afterIdx) chosenNeighbors.push(afterNeighborEntries[idx]);
    remainingNeeded = cap - chosenSeeds.length - chosenNeighbors.length;
  }
  if (remainingNeeded > 0 && beforeNeighborEntries.length > 0) {
    const takeBefore = Math.min(remainingNeeded, beforeNeighborEntries.length);
    const beforeIdx = selectEvenTimelineIndices(beforeNeighborEntries.length, takeBefore);
    for (const idx of beforeIdx) chosenNeighbors.push(beforeNeighborEntries[idx]);
  }

  const selected = [...chosenSeeds, ...chosenNeighbors].sort((a, b) => a.origIdx - b.origIdx);
  return selected.map((item) => ({ content: item.content, score: item.score }));
}

export async function recallFromMastraCompat(
  memory,
  { threadId, resourceId, query, topK, messageRange = { before: 0, after: 1 } },
) {
  const effectiveRange = parseMastraMessageRangeFlag(messageRange);
  const windowSpan = Math.max(1, 1 + effectiveRange.before + effectiveRange.after);
  const perPage = topK * windowSpan;
  const semanticRecallConfig = {
    topK,
    messageRange: effectiveRange,
    scope: 'resource',
  };
  if (typeof memory.recall === 'function') {
    return memory.recall({
      threadId,
      resourceId,
      vectorSearchString: query,
      perPage,
      threadConfig: {
        lastMessages: 0,
        semanticRecall: semanticRecallConfig,
      },
    });
  }
  if (typeof memory.query === 'function') {
    return memory.query({
      threadId,
      resourceId,
      selectBy: {
        vectorSearchString: query,
      },
      threadConfig: {
        lastMessages: 0,
        semanticRecall: semanticRecallConfig,
      },
    });
  }
  throw new Error('Installed @mastra/memory exposes neither recall() nor query().');
}

export function normalizeLocomoElizaMemories(raw) {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.memories) ? raw.memories : [];
  return list
    .map((item) => {
      const rawText = String(item?.content?.text ?? item?.text ?? '').trim();
      const score =
        typeof item?.similarity === 'number' && Number.isFinite(item.similarity)
          ? item.similarity
          : typeof item?.score === 'number' && Number.isFinite(item.score)
            ? item.score
            : null;
      const sessionDate = item?.content?.metadata?.sessionDate || item?.metadata?.sessionDate || '';
      const dated =
        sessionDate && !BRACKET_DATE_PREFIX_RE.test(rawText)
          ? `[${sessionDate}] ${rawText}`
          : rawText;
      const content = stripDuplicateRoleSpeakerPrefix(dated).trim();
      return { content, score };
    })
    .filter((item) => item.content.length > 0);
}

export function normalizeLocomoMem0Results(raw) {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.results) ? raw.results : [];
  return list
    .map((item) => {
      const text = String(item?.memory ?? item?.text ?? item?.content ?? '').trim();
      const score =
        typeof item?.score === 'number' && Number.isFinite(item.score) ? item.score : null;
      const date = item?.metadata?.sessionDate || '';
      const content =
        date && !BRACKET_DATE_PREFIX_RE.test(text) ? `[${date}] ${text}` : text;
      return { content: content.trim(), score };
    })
    .filter((item) => item.content.length > 0);
}

async function searchMem0Compat(ossMemory, query, userId, limit) {
  try {
    return await ossMemory.search(query, { userId, limit });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/filter|user_id|topk/i.test(msg)) {
      return await ossMemory.search(query, { filters: { user_id: userId }, topK: limit });
    }
    throw err;
  }
}

/**
 * Open, ingest, expose a read-only `retrieve(question)` method, and close an isolated
 * per-(vendor, conversationId) memory store.
 */
export async function createAndIngestConversationStore({
  vendorId,
  conv,
  convIdx,
  args,
  openaiKey,
  openaiClient,
  runNonce,
  tap,
  loaders,
  agentosRuntime,
  sharedLocalReranker,
}) {
  const cleanEmbedder = args.embedder.replace(/^openai[:/]/i, '');
  const convSlug = sanitizeId(`${runNonce}_${convIdx}_${conv.conversationId}`);

  if (vendorId === 'agentmemory_rohitg00') {
    return createAgentmemoryStore({
      sessions: conv.sessions, args, openaiClient, tap,
      formatTurn: formatLocomoTurnTextForVendor,
      startServer: loaders.agentmemory.startServer,
    });
  }

  if (vendorId === 'agentos_cognitive_hybrid') {
    const {
      Brain,
      SqlKnowledgeGraph,
      InMemoryVectorStore,
      CognitiveMemoryManager,
      HybridRetriever,
      FACTUAL_SCORING_WEIGHTS,
      chunkConversationExchanges,
    } = agentosRuntime ?? {};

    if (
      typeof Brain?.openSqlite !== 'function' ||
      typeof SqlKnowledgeGraph !== 'function' ||
      typeof InMemoryVectorStore !== 'function' ||
      typeof CognitiveMemoryManager !== 'function' ||
      typeof HybridRetriever !== 'function' ||
      typeof chunkConversationExchanges !== 'function' ||
      !FACTUAL_SCORING_WEIGHTS
    ) {
      throw new Error(
        'AgentOS LoCoMo arm requires @framers/agentos >= 0.27.1 (encodeBatch, FACTUAL_SCORING_WEIGHTS, chunkConversationExchanges). ' +
          'Install the isolated vendor sub-package first: (cd vendors/agentos && npm install)',
      );
    }

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-locomo-cog-'));
    const brainPath = path.join(tmpDir, `${convSlug}.sqlite`);
    const embedder = tap.instrumentAgentosEmbedder(
      createBatchedOpenAIEmbeddingManager(openaiClient, cleanEmbedder),
      cleanEmbedder,
    );

    let brain = null;
    let manager = null;
    let hybridRetriever = null;
    const cleanupAgentosResources = async (logWarnings = false) => {
      await safeCloseResource(
        hybridRetriever,
        'dispose',
        logWarnings ? { label: `${convSlug}:hybridRetriever` } : undefined,
      );
      await safeCloseResource(
        manager,
        'shutdown',
        logWarnings ? { label: `${convSlug}:manager` } : undefined,
      );
      await safeCloseResource(
        brain,
        'close',
        logWarnings ? { label: `${convSlug}:brain` } : undefined,
      );
      await fs.rm(tmpDir, { recursive: true, force: true }).catch((rmErr) => {
        if (logWarnings) {
          const msg = rmErr instanceof Error ? rmErr.message : String(rmErr);
          process.stderr.write(`[cleanup-warning] ${convSlug}:tmpDir removal failed: ${msg}\n`);
        }
      });
    };
    try {
      brain = await Brain.openSqlite(brainPath);
      const knowledgeGraph = new SqlKnowledgeGraph(brain);
      await knowledgeGraph.initialize();

      const vectorStore = new InMemoryVectorStore();
      await vectorStore.initialize({
        id: 'bench-vector',
        type: 'in_memory',
        defaultEmbeddingDimension: mastraEmbeddingDims(cleanEmbedder),
        similarityMetric: 'cosine',
      });

      const workingMemory = new MinimalWorkingMemoryBacking();
      await workingMemory.initialize('bench-agent');

      manager = new CognitiveMemoryManager();
      if (typeof manager.encodeBatch !== 'function') {
        throw new Error(
          'Loaded CognitiveMemoryManager does not expose encodeBatch(). ' +
            'Install @framers/agentos@0.27.1 in vendors/agentos/: (cd vendors/agentos && npm install)',
        );
      }

      await manager.initialize({
        workingMemory,
        knowledgeGraph,
        vectorStore,
        embeddingManager: embedder,
        agentId: 'bench-agent',
        traits: NEUTRAL_TRAITS,
        moodProvider: () => NEUTRAL_MOOD,
        featureDetectionStrategy: 'keyword',
        brain,
        consolidation: { enabled: false },
        enableGraphActivation: false,
      });

      const rerankDisabled =
        args.localRerankMode === 'off' ||
        (args.maxRerankCandidates ?? AGENTOS_LOCAL_RERANK_MAX_CANDIDATES) <= 0;
      const effectiveMaxCandidates = rerankDisabled
        ? 0
        : (args.maxRerankCandidates ?? AGENTOS_LOCAL_RERANK_MAX_CANDIDATES);

      if (
        typeof HybridRetriever.createTiered !== 'function' ||
        (!rerankDisabled && !sharedLocalReranker && !agentosRuntime?.DEFAULT_LOCAL_RERANK_SETTING)
      ) {
        throw new Error(
          'AgentOS LoCoMo arm requires HybridRetriever.createTiered (and DEFAULT_LOCAL_RERANK_SETTING when local reranking is enabled) from @framers/agentos >= 0.27.1. ' +
            'Install the isolated vendor sub-package first: (cd vendors/agentos && npm install)',
        );
      }

      const localRerankOption = rerankDisabled
        ? false
        : (sharedLocalReranker ?? {
            ...agentosRuntime.DEFAULT_LOCAL_RERANK_SETTING,
            maxCandidates: effectiveMaxCandidates,
            timeoutMs: AGENTOS_LOCAL_RERANK_TIMEOUT_MS,
            maxQueuedPasses: Math.max(8, (args.concurrency ?? 5) * 2),
            ...(typeof args.workerPoolSize === 'number' && args.workerPoolSize >= 1
              ? { workerPoolSize: args.workerPoolSize }
              : {}),
            ...(typeof args.intraOpThreads === 'number' && args.intraOpThreads >= 1
              ? { intraOpNumThreads: args.intraOpThreads }
              : {}),
          });

      const selectiveRerankOption = buildAgentosSelectiveRerankOption(args);
      const activeLocalRerankMode =
        args.localRerankMode === 'selective' ? 'selective' : 'always';

      hybridRetriever = HybridRetriever.createTiered({
        memoryStore: manager.getStore(),
        hydrateSparseOnly: true,
        localRerank: localRerankOption,
        ...(!rerankDisabled ? { localRerankMode: activeLocalRerankMode } : {}),
        ...(selectiveRerankOption ? { selectiveRerank: selectiveRerankOption } : {}),
        ...(args.rerankWeight !== null && args.rerankWeight !== undefined
          ? { rerankWeight: args.rerankWeight }
          : {}),
        escalation: {
          mode: 'never',
          maxRerankCandidates: effectiveMaxCandidates,
          localRerankTimeoutMs: AGENTOS_LOCAL_RERANK_TIMEOUT_MS,
        },
        rerankBlendBase: 'rrf-normalized',
      });
      if (!rerankDisabled && !sharedLocalReranker && typeof hybridRetriever.ready === 'function') {
        await hybridRetriever.ready();
      }

      const knownSpeakers = collectConversationSpeakers(conv.sessions);
      const { items, tags, retrievalAnchorMs } = buildAgentosLocomoBatchItems(conv.sessions, {
        chunkConversationExchanges,
        knownSpeakers,
        neighborWindow: args.neighborWindow ?? 0,
        temporalHeaders: Boolean(args.temporalHeaders),
      });

      const ingestBucket = tap.newBucket();
      const t0 = performance.now();
      await tap.runInBucket(ingestBucket, async () => {
        if (items.length > 0) {
          const traces = await manager.encodeBatch(items, {
            batchSize: AGENTOS_EMBED_BATCH_SIZE,
            skipGraphCopy: true,
            skipAsyncSupersession: true,
          });
          for (let i = 0; i < traces.length; i += 1) {
            const trace = traces[i];
            const sessionTag = tags[i] ?? trace.tags?.[0] ?? '';
            hybridRetriever.bm25.addDocument(trace.id, trace.content, { tag: sessionTag });
          }
        }
      });
      const ingestLatencyMs = performance.now() - t0;
      const localRerankStatusCounts = {};
      const workerStageSamples = [];
      let peakHostRssBytes = process.memoryUsage().rss;

      return {
        ingestLatencyMs,
        ingestUsd: ingestBucket.usd,
        ingestTokens: {
          embeddingIn: ingestBucket.embeddingTokensIn,
          chatIn: ingestBucket.chatTokensIn,
          chatOut: ingestBucket.chatTokensOut,
        },
        localRerankStatusCounts,
        getWorkerDiagnostics() {
          return {
            configuredWorkerPoolSize: args.workerPoolSize ?? 1,
            configuredIntraOpThreads: args.intraOpThreads ?? null,
            configuredMaxCandidates: effectiveMaxCandidates,
            configuredMode: rerankDisabled ? 'off' : (args.localRerankMode ?? 'always'),
            peakHostRssBytes,
            samples: workerStageSamples,
          };
        },
        async retrieve(question) {
          const retrieval = await hybridRetriever.retrieve(
            question,
            NEUTRAL_MOOD,
            { scope: 'user', scopeId: 'bench' },
            {
              recallTopK: args.topK,
              overFetchMultiplier: 4,
              denseWeight: args.denseWeight ?? 0.72,
              sparseWeight: args.sparseWeight ?? 0.28,
              scoringWeights: FACTUAL_SCORING_WEIGHTS,
              neutralMood: true,
              at: retrievalAnchorMs,
              ...(!rerankDisabled ? { localRerankMode: activeLocalRerankMode } : {}),
              ...(selectiveRerankOption ? { selectiveRerank: selectiveRerankOption } : {}),
              ...(args.rerankWeight !== null && args.rerankWeight !== undefined
                ? { rerankWeight: args.rerankWeight }
                : {}),
              ...(args.neighborWindow === 1
                ? {
                    neighborExpansion: {
                      window: 1,
                      maxSeedHits: 4,
                      maxNeighborSlots: 4,
                    },
                    orderOutput: 'chronological',
                  }
                : {}),
            },
          );
          const curHostRss = process.memoryUsage().rss;
          if (curHostRss > peakHostRssBytes) peakHostRssBytes = curHostRss;

          const rerankStatus = retrieval?.diagnostics?.escalation?.localRerankStatus ?? 'none';
          localRerankStatusCounts[rerankStatus] = (localRerankStatusCounts[rerankStatus] ?? 0) + 1;

          const sample = extractAgentosLocalRerankSample(retrieval);
          if (sample) {
            workerStageSamples.push(sample);
          }

          const rawList = Array.isArray(retrieval?.retrieved) ? retrieval.retrieved : [];
          return formatAgentosRetrievedExcerpts(rawList, args.topK);
        },
        async close() {
          await cleanupAgentosResources(true);
        },
      };
    } catch (err) {
      await cleanupAgentosResources(false);
      throw err;
    }
  }

  if (vendorId === 'mastra_semantic_recall') {
    const [{ Memory }, { LibSQLStore, LibSQLVector }] = await Promise.all([
      loaders.mastra.importModule('@mastra/memory'),
      loaders.mastra.importModule('@mastra/libsql'),
    ]);

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-locomo-mastra-'));
    const dbPath = path.join(tmpDir, `${convSlug}.db`);
    const dbUrl = `file:${dbPath}`;
    const resourceId = `locomo_res_${convSlug}`;
    const threadMutex = createAsyncMutex();

    try {
      const mastraMessageRange = resolveMastraMessageRange(args);
      const mastraTurnCap = resolveMastraTurnCap(args, mastraMessageRange);
      const storage = new LibSQLStore({ id: `storage_${convSlug}`, url: dbUrl });
      const vector = new LibSQLVector({ id: `vector_${convSlug}`, url: dbUrl });
      const embedderId = cleanEmbedder.includes('/') ? cleanEmbedder : `openai/${cleanEmbedder}`;
      const memory = new Memory({
        storage,
        vector,
        embedder: embedderId,
        embeddingDimension: mastraEmbeddingDims(cleanEmbedder),
        options: {
          lastMessages: 0,
          semanticRecall: {
            topK: args.topK,
            messageRange: mastraMessageRange,
            scope: 'resource',
          },
        },
      });
      tap.instrumentObjectOpenAIClients(memory, { defaultEmbedder: cleanEmbedder });

      const ingestBucket = tap.newBucket();
      const t0 = performance.now();
      await tap.runInBucket(ingestBucket, async () => {
        for (let sIdx = 0; sIdx < conv.sessions.length; sIdx += 1) {
          const session = conv.sessions[sIdx];
          const validTurns = (session.turns || []).filter(
            (t) => typeof t?.content === 'string' && t.content.trim().length > 0,
          );
          if (validTurns.length === 0) continue;

          const thread = await memory.createThread({
            resourceId,
            title: session.sessionId,
            metadata: { sessionDate: session.date },
          });

          const baseDate = parseLocomoSessionDate(
            session.date,
            new Date(Date.UTC(2023, 0, 1 + sIdx)),
          );
          const datePrefix = session.date ? `[${session.date}] ` : '';
          const messages = validTurns.map((t, tIdx) => {
            const origRole = t.role || 'user';
            const mastraRole = origRole === 'assistant' ? 'assistant' : 'user';
            return {
              id: `${convSlug}_s${sIdx}_t${tIdx}`,
              threadId: thread.id,
              resourceId,
              role: mastraRole,
              content: {
                format: 2,
                parts: [
                  {
                    type: 'text',
                    text: clipForEmbedding(formatLocomoTurnTextForVendor(t, datePrefix)),
                  },
                ],
              },
              createdAt: new Date(baseDate.getTime() + tIdx * 10_000),
            };
          });
          await memory.saveMessages({ messages });
        }
      });
      const ingestLatencyMs = performance.now() - t0;

      let queryCounter = 0;
      return {
        ingestLatencyMs,
        ingestUsd: ingestBucket.usd,
        ingestTokens: {
          embeddingIn: ingestBucket.embeddingTokensIn,
          chatIn: ingestBucket.chatTokensIn,
          chatOut: ingestBucket.chatTokensOut,
        },
        async retrieve(question) {
          const qNum = (queryCounter += 1);
          const queryThread = await threadMutex(() =>
            memory.createThread({
              resourceId,
              title: `query_${convSlug}_${qNum}`,
            }),
          );
          const raw = await recallFromMastraCompat(memory, {
            threadId: queryThread.id,
            resourceId,
            query: question,
            topK: args.topK,
            messageRange: mastraMessageRange,
          });
          return normalizeLocomoMastraMessages(raw, args.topK, {
            messageRange: mastraMessageRange,
            maxTurns: mastraTurnCap,
          });
        },
        async close() {
          await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        },
      };
    } catch (err) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  if (vendorId === 'elizaos_memory_runtime') {
    const [elizaCore, openaiMod] = await Promise.all([
      loaders.elizaos.importModule('@elizaos/core'),
      loaders.elizaos.importModule('openai'),
    ]);
    const ElizaOpenAI = openaiMod?.default ?? openaiMod?.OpenAI;
    const embedderClient = new ElizaOpenAI({
      apiKey: openaiKey,
      maxRetries: 4,
      timeout: 120_000,
    });
    tap.instrumentObjectOpenAIClients(embedderClient, { defaultEmbedder: cleanEmbedder });

    const scope = buildCaseScope({
      runNonce,
      caseIdx: convIdx,
      caseId: conv.conversationId,
    });
    const character = buildDefaultElizaCharacter({
      caseSlug: scope.caseSlug,
      reader: args.reader,
      embedder: cleanEmbedder,
    });
    const dbAdapter = createInMemoryVectorDatabaseAdapter();
    const fallbackCounts = { writes: 0, searches: 0 };
    const runtimeOpts = { allowAdapterFallback: true, fallbackCounts };

    const { AgentRuntime, ModelType } = elizaCore;
    const runtime = new AgentRuntime({
      agentId: scope.agentId,
      character,
      adapter: dbAdapter,
      databaseAdapter: dbAdapter,
      plugins: [],
    });

    const embeddingModelType = ModelType?.TEXT_EMBEDDING ?? 'TEXT_EMBEDDING';
    if (typeof runtime.registerModel === 'function') {
      runtime.registerModel(
        embeddingModelType,
        async (params) => {
          const text =
            typeof params === 'string' ? params : String(params?.text ?? params?.input ?? '');
          const res = await embedderClient.embeddings.create({
            model: cleanEmbedder,
            input: clipForEmbedding(text),
          });
          return res.data?.[0]?.embedding ?? [];
        },
        'openai',
      );
    }

    try {
      const ingestBucket = tap.newBucket();
      const t0 = performance.now();
      await tap.runInBucket(ingestBucket, async () => {
        for (let sIdx = 0; sIdx < conv.sessions.length; sIdx += 1) {
          const session = conv.sessions[sIdx];
          const validTurns = (session.turns || []).filter(
            (t) => typeof t?.content === 'string' && t.content.trim().length > 0,
          );
          if (validTurns.length === 0) continue;

          const baseDate = parseLocomoSessionDate(
            session.date,
            new Date(Date.UTC(2023, 0, 1 + sIdx)),
          );
          const datePrefix = session.date ? `[${session.date}] ` : '';
          const memories = validTurns.map((t, turnIdx) => {
            const role = t.role || 'user';
            return {
              id: deterministicUuid(`${scope.caseSlug}:s${sIdx}:t${turnIdx}`),
              agentId: scope.agentId,
              entityId: role === 'assistant' ? scope.assistantEntityId : scope.userEntityId,
              roomId: scope.roomId,
              createdAt: baseDate.getTime() + turnIdx * 10_000,
              content: {
                text: clipForEmbedding(formatLocomoTurnTextForVendor(t, datePrefix)),
                source: 'locomo',
                metadata: {
                  role,
                  sessionId: session.sessionId,
                  sessionDate: session.date || '',
                  turnIndex: turnIdx,
                },
              },
            };
          });

          for (let start = 0; start < memories.length; start += ELIZA_EMBED_BATCH_SIZE) {
            const batch = memories.slice(start, start + ELIZA_EMBED_BATCH_SIZE);
            const embRes = await embedderClient.embeddings.create({
              model: cleanEmbedder,
              input: batch.map((m) => m.content.text),
            });
            const vectorsByIndex = new Map(
              (embRes.data || []).map((row, idx) => [row.index ?? idx, row.embedding ?? []]),
            );
            for (let bIdx = 0; bIdx < batch.length; bIdx += 1) {
              const mem = batch[bIdx];
              const embedding = vectorsByIndex.get(bIdx) ?? [];
              await storeElizaMemory(
                runtime,
                dbAdapter,
                { ...mem, embedding },
                'messages',
                runtimeOpts,
              );
            }
          }
        }
      });
      const ingestLatencyMs = performance.now() - t0;

      return {
        ingestLatencyMs,
        ingestUsd: ingestBucket.usd,
        ingestTokens: {
          embeddingIn: ingestBucket.embeddingTokensIn,
          chatIn: ingestBucket.chatTokensIn,
          chatOut: ingestBucket.chatTokensOut,
        },
        get runtimeWriteFallbacks() {
          return fallbackCounts.writes;
        },
        get runtimeSearchFallbacks() {
          return fallbackCounts.searches;
        },
        getStoreDiagnostics() {
          return {
            runtimeWriteFallbacks: fallbackCounts.writes,
            runtimeSearchFallbacks: fallbackCounts.searches,
          };
        },
        get storeDiagnostics() {
          return {
            runtimeWriteFallbacks: fallbackCounts.writes,
            runtimeSearchFallbacks: fallbackCounts.searches,
          };
        },
        async retrieve(question) {
          const elizaLimit = resolveElizaEffectiveTopK(args);
          const embRes = await embedderClient.embeddings.create({
            model: cleanEmbedder,
            input: clipForEmbedding(question),
          });
          const queryEmbedding = embRes.data?.[0]?.embedding ?? [];
          const hits = await queryElizaMemories(
            runtime,
            dbAdapter,
            {
              tableName: 'messages',
              roomId: scope.roomId,
              agentId: scope.agentId,
              embedding: queryEmbedding,
              count: elizaLimit,
              match_threshold: 0,
            },
            runtimeOpts,
          );
          return normalizeLocomoElizaMemories(hits).slice(0, elizaLimit);
        },
        async close() {
          await cleanupElizaRuntimeWithRetry(runtime, dbAdapter, scope.roomId, ['messages']);
        },
      };
    } catch (err) {
      await cleanupElizaRuntimeWithRetry(runtime, dbAdapter, scope.roomId, ['messages']);
      throw err;
    }
  }

  if (vendorId === 'mem0_oss_memory') {
    const { Memory } = await loaders.mem0.importModule('mem0ai/oss');
    const extractorModel = 'gpt-4o-mini';
    const userId = `locomo_${convSlug}`;
    const ossConfig = buildOssMemoryConfig({
      openaiKey,
      embedder: cleanEmbedder,
      extractorModel,
      caseSlug: convSlug,
    });
    const memory = new Memory(ossConfig);
    tap.instrumentObjectOpenAIClients(memory, {
      defaultChatModel: extractorModel,
      defaultEmbedder: cleanEmbedder,
    });

    try {
      const ingestBucket = tap.newBucket();
      const t0 = performance.now();
      await tap.runInBucket(ingestBucket, async () => {
        for (const session of conv.sessions) {
          const datePrefix = session.date ? `[${session.date}] ` : '';
          const messages = (session.turns || [])
            .filter((t) => typeof t?.content === 'string' && t.content.trim().length > 0)
            .map((t) => {
              const role = t.role === 'assistant' ? 'assistant' : 'user';
              return {
                role,
                content: clipForEmbedding(`${datePrefix}${t.content}`),
              };
            });
          if (messages.length === 0) continue;

          await memory.add(messages, {
            userId,
            user_id: userId,
            metadata: {
              sessionId: session.sessionId,
              sessionDate: session.date,
            },
          });
        }
      });
      const ingestLatencyMs = performance.now() - t0;

      return {
        ingestLatencyMs,
        ingestUsd: ingestBucket.usd,
        ingestTokens: {
          embeddingIn: ingestBucket.embeddingTokensIn,
          chatIn: ingestBucket.chatTokensIn,
          chatOut: ingestBucket.chatTokensOut,
        },
        async retrieve(question) {
          const raw = await searchMem0Compat(memory, question, userId, args.topK);
          return normalizeLocomoMem0Results(raw).slice(0, args.topK);
        },
        async close() {
          if (typeof memory.reset === 'function') {
            await Promise.resolve(memory.reset()).catch(() => {});
          }
        },
      };
    } catch (err) {
      if (typeof memory.reset === 'function') {
        await Promise.resolve(memory.reset()).catch(() => {});
      }
      throw err;
    }
  }

  throw new Error(`Unsupported vendorId: ${vendorId}`);
}

async function gradeAnswerDualJudge({
  openaiClient,
  tap,
  spendLedger,
  qaCase,
  answerText,
  strictJudgeModel,
  lenientJudgeModel,
}) {
  const prompt = buildJudgePrompt(
    qaCase.rubricType,
    qaCase.question,
    qaCase.expected,
    answerText,
    qaCase.abstention,
  );

  spendLedger.assertWithinCap();
  const strictRes = await tap.runUntapped(() =>
    invokeOpenAI(openaiClient, {
      model: strictJudgeModel,
      user: prompt,
      maxTokens: 16,
      temperature: 0,
    }),
  );
  spendLedger.add(strictRes.usd);
  const strictVerdict = parseJudgeReply(strictRes.text);

  let lenientRes;
  let lenientVerdict;
  if (lenientJudgeModel === strictJudgeModel) {
    lenientRes = { ...strictRes, usd: 0, tokensIn: 0, tokensOut: 0 };
    lenientVerdict = strictVerdict;
  } else {
    spendLedger.assertWithinCap();
    lenientRes = await tap.runUntapped(() =>
      invokeOpenAI(openaiClient, {
        model: lenientJudgeModel,
        user: prompt,
        maxTokens: 16,
        temperature: 0,
      }),
    );
    spendLedger.add(lenientRes.usd);
    lenientVerdict = parseJudgeReply(lenientRes.text);
  }

  return {
    strict: {
      passed: strictVerdict.correct,
      score: strictVerdict.score,
      reasoning: strictRes.text,
      judgeModel: strictRes.model,
      rubricVersion: RUBRIC_VERSION,
      tokensIn: strictRes.tokensIn,
      tokensOut: strictRes.tokensOut,
      usd: strictRes.usd,
    },
    lenient: {
      passed: lenientVerdict.correct,
      score: lenientVerdict.score,
      reasoning: lenientRes.text,
      judgeModel: lenientRes.model,
      rubricVersion: RUBRIC_VERSION,
      tokensIn: lenientRes.tokensIn,
      tokensOut: lenientRes.tokensOut,
      usd: lenientRes.usd,
    },
  };
}

function summarizeJudgeOutcomes(indicators) {
  const n = indicators.length;
  const passed = indicators.reduce((acc, v) => acc + (v ? 1 : 0), 0);
  const accuracy = n > 0 ? passed / n : 0;
  const wilson = wilsonInterval95(passed, n);
  const boot = bootstrapAccuracyCI(indicators, { resamples: 10000, seed: 42 });
  return {
    passed,
    n,
    accuracy: round6(accuracy),
    accuracyPct: pct2(accuracy),
    wilson95Ci: {
      lower: round6(wilson.lower),
      upper: round6(wilson.upper),
    },
    wilson95CiPct: [pct2(wilson.lower), pct2(wilson.upper)],
    bootstrap95Ci: {
      value: round6(boot.value),
      ciLo: round6(boot.ciLo),
      ciHi: round6(boot.ciHi),
      resamples: boot.resamples,
    },
    bootstrap95CiPct: [pct2(boot.ciLo), pct2(boot.ciHi)],
  };
}

export function buildSystemSummary({
  vendorId,
  meta,
  sdkVersions,
  readerModel,
  embedderModel,
  topK,
  retrievalUnit = undefined,
  strictJudgeModel,
  lenientJudgeModel,
  conversationRecords,
  caseRecords,
  useFastSlice = false,
}) {
  if (useFastSlice) {
    for (const r of caseRecords) {
      if (!r?.fastSlice || typeof r.fastSlice.actualOutput !== 'string') {
        throw new Error(
          `Cannot build fast-reader summary for ${vendorId}: case ${r?.caseId ?? 'unknown'} has no saved fastSlice.actualOutput.`,
        );
      }
    }
  }
  const strictVec = caseRecords.map((r) =>
    useFastSlice ? Boolean(r.fastSlice?.strict?.passed) : Boolean(r.strict?.passed),
  );
  const lenientVec = caseRecords.map((r) =>
    useFastSlice ? Boolean(r.fastSlice?.lenient?.passed) : Boolean(r.lenient?.passed),
  );

  const strictSummary = summarizeJudgeOutcomes(strictVec);
  const lenientSummary = summarizeJudgeOutcomes(lenientVec);

  const byCategory = {};
  for (const slug of LOCOMO_CATEGORY_SLUGS) {
    const catCases = caseRecords.filter((r) => r.type === slug);
    const catStrict = summarizeJudgeOutcomes(
      catCases.map((r) =>
        useFastSlice ? Boolean(r.fastSlice?.strict?.passed) : Boolean(r.strict?.passed),
      ),
    );
    const catLenient = summarizeJudgeOutcomes(
      catCases.map((r) =>
        useFastSlice ? Boolean(r.fastSlice?.lenient?.passed) : Boolean(r.lenient?.passed),
      ),
    );
    byCategory[slug] = {
      n: catCases.length,
      strictPassed: catStrict.passed,
      strictAccuracy: catStrict.accuracy,
      strictAccuracyPct: catStrict.accuracyPct,
      strictWilson95Ci: catStrict.wilson95Ci,
      strictWilson95CiPct: catStrict.wilson95CiPct,
      strictBootstrap95Ci: catStrict.bootstrap95Ci,
      lenientPassed: catLenient.passed,
      lenientAccuracy: catLenient.accuracy,
      lenientAccuracyPct: catLenient.accuracyPct,
      lenientWilson95Ci: catLenient.wilson95Ci,
      lenientWilson95CiPct: catLenient.wilson95CiPct,
      lenientBootstrap95Ci: catLenient.bootstrap95Ci,
    };
  }

  const ingestLatencies = conversationRecords
    .map((c) => c.ingestLatencyMs)
    .filter((v) => typeof v === 'number' && Number.isFinite(v))
    .sort((a, b) => a - b);
  const totalIngestLatencyMs = ingestLatencies.reduce((acc, v) => acc + v, 0);

  const queryLatencies = caseRecords
    .map((r) =>
      useFastSlice
        ? (r.retrieveLatencyMs ?? 0) + (r.fastSlice?.readerLatencyMs ?? 0)
        : r.queryLatencyMs,
    )
    .filter((v) => typeof v === 'number' && Number.isFinite(v))
    .sort((a, b) => a - b);

  const retrieveLatencies = caseRecords
    .map((r) => r.retrieveLatencyMs)
    .filter((v) => typeof v === 'number' && Number.isFinite(v))
    .sort((a, b) => a - b);

  const readerLatencies = caseRecords
    .map((r) => (useFastSlice ? r.fastSlice?.readerLatencyMs : r.readerLatencyMs))
    .filter((v) => typeof v === 'number' && Number.isFinite(v))
    .sort((a, b) => a - b);

  const ingestUsd = conversationRecords.reduce((acc, c) => acc + (c.ingestUsd ?? 0), 0);
  const queryUsd = caseRecords.reduce(
    (acc, r) =>
      acc +
      (useFastSlice
        ? (r.retrieveEmbedUsd ?? 0) + (r.fastSlice?.readerUsd ?? 0)
        : r.queryUsd ?? 0),
    0,
  );
  const judgeUsd = caseRecords.reduce(
    (acc, r) =>
      acc +
      (useFastSlice
        ? (r.fastSlice?.strict?.usd ?? 0) + (r.fastSlice?.lenient?.usd ?? 0)
        : (r.strict?.usd ?? 0) + (r.lenient?.usd ?? 0)),
    0,
  );

  const totalUsd = ingestUsd + queryUsd;
  const totalQuestions = caseRecords.length;
  const deliveredTokenCounts = caseRecords
    .map((r) => r.deliveredTokens)
    .filter((v) => typeof v === 'number' && Number.isFinite(v));
  const meanDeliveredTokens =
    deliveredTokenCounts.length > 0 ? Number(mean(deliveredTokenCounts).toFixed(1)) : 0;
  const deliveredTurnCounts = caseRecords
    .map((r) => r.deliveredTurns)
    .filter((v) => typeof v === 'number' && Number.isFinite(v));
  const meanDeliveredTurns =
    deliveredTurnCounts.length > 0 ? Number(mean(deliveredTurnCounts).toFixed(1)) : null;

  const localRerankStatusCounts = {};
  let hasLocalRerankCounts = false;
  const workerDiagRecords = [];
  let totalRuntimeWriteFallbacks = 0;
  let totalRuntimeSearchFallbacks = 0;
  let hasStoreDiagnostics = false;
  for (const convRec of conversationRecords) {
    const counts = convRec?.localRerankStatusCounts;
    if (counts && typeof counts === 'object') {
      for (const [status, count] of Object.entries(counts)) {
        const n = Number(count) || 0;
        if (n > 0) {
          hasLocalRerankCounts = true;
          localRerankStatusCounts[status] = (localRerankStatusCounts[status] ?? 0) + n;
        }
      }
    }
    if (convRec?.workerDiagnostics && typeof convRec.workerDiagnostics === 'object') {
      workerDiagRecords.push(convRec.workerDiagnostics);
    }
    if (convRec?.storeDiagnostics && typeof convRec.storeDiagnostics === 'object') {
      hasStoreDiagnostics = true;
      totalRuntimeWriteFallbacks += Number(convRec.storeDiagnostics.runtimeWriteFallbacks ?? 0) || 0;
      totalRuntimeSearchFallbacks += Number(convRec.storeDiagnostics.runtimeSearchFallbacks ?? 0) || 0;
    }
  }
  const storeDiagnostics = hasStoreDiagnostics
    ? {
        runtimeWriteFallbacks: totalRuntimeWriteFallbacks,
        runtimeSearchFallbacks: totalRuntimeSearchFallbacks,
      }
    : null;

  let workerDiagnostics = null;
  if (workerDiagRecords.length > 0) {
    const allSamples = workerDiagRecords.flatMap((d) =>
      Array.isArray(d.samples) ? d.samples : [],
    );
    const collectSorted = (key) =>
      allSamples
        .map((s) => s?.[key])
        .filter((v) => typeof v === 'number' && Number.isFinite(v))
        .sort((a, b) => a - b);

    const queueVals = collectSorted('queueMs');
    const tokVals = collectSorted('tokenizeMs');
    const infVals = collectSorted('inferenceMs');
    const ipcVals = collectSorted('ipcMs');
    const passVals = collectSorted('forwardPasses');
    const workerRssVals = collectSorted('workerRssBytes');
    const candVals = collectSorted('candidatesScored');
    const probeVals = collectSorted('probeScored');
    const hostRssVals = workerDiagRecords
      .map((d) => d.peakHostRssBytes)
      .filter((v) => typeof v === 'number' && Number.isFinite(v));

    const firstCfg = workerDiagRecords[0];
    workerDiagnostics = {
      configuredWorkerPoolSize: firstCfg.configuredWorkerPoolSize ?? 1,
      configuredIntraOpThreads: firstCfg.configuredIntraOpThreads ?? null,
      configuredMaxCandidates:
        firstCfg.configuredMaxCandidates ?? AGENTOS_LOCAL_RERANK_MAX_CANDIDATES,
      configuredMode: firstCfg.configuredMode ?? 'always',
      samplesCount: allSamples.length,
      ...(hostRssVals.length > 0 ? { maxHostRssBytes: Math.max(...hostRssVals) } : {}),
      ...(queueVals.length > 0
        ? {
            queueP50Ms: round4(percentile(queueVals, 50)),
            queueP95Ms: round4(percentile(queueVals, 95)),
          }
        : {}),
      ...(tokVals.length > 0
        ? {
            tokenizeP50Ms: round4(percentile(tokVals, 50)),
            tokenizeP95Ms: round4(percentile(tokVals, 95)),
          }
        : {}),
      ...(infVals.length > 0
        ? {
            inferenceP50Ms: round4(percentile(infVals, 50)),
            inferenceP95Ms: round4(percentile(infVals, 95)),
          }
        : {}),
      ...(ipcVals.length > 0
        ? {
            ipcP50Ms: round4(percentile(ipcVals, 50)),
            ipcP95Ms: round4(percentile(ipcVals, 95)),
          }
        : {}),
      ...(passVals.length > 0 ? { meanForwardPasses: round4(mean(passVals)) } : {}),
      ...(candVals.length > 0 ? { meanCandidatesScored: round4(mean(candVals)) } : {}),
      ...(probeVals.length > 0 ? { meanProbeScored: round4(mean(probeVals)) } : {}),
      ...(workerRssVals.length > 0
        ? { maxWorkerRssBytes: workerRssVals[workerRssVals.length - 1] }
        : {}),
    };
  }

  const skippedCountTotal =
    (localRerankStatusCounts.skipped ?? 0) +
    (localRerankStatusCounts['skipped-selective'] ?? 0);
  const hasSkippedStatus =
    localRerankStatusCounts.skipped !== undefined ||
    localRerankStatusCounts['skipped-selective'] !== undefined;

  return {
    vendorId,
    publicName: meta.publicName,
    vendorSource: meta.vendorSource,
    mode: meta.mode,
    sdkVersions,
    readerModel,
    embedderModel,
    topK,
    ...(retrievalUnit ? { retrievalUnit } : {}),
    strictJudgeModel,
    lenientJudgeModel,
    conversationsIngested: conversationRecords.length,
    totalQuestions,
    errorCases: caseRecords.filter((r) => Boolean(r.error)).length,
    meanDeliveredTokens,
    ...(meanDeliveredTurns !== null ? { meanDeliveredTurns } : {}),
    ...(hasLocalRerankCounts
      ? {
          localRerankAppliedCount: localRerankStatusCounts.applied ?? 0,
          ...(hasSkippedStatus ? { localRerankSkippedCount: skippedCountTotal } : {}),
          localRerankStatusCounts,
        }
      : {}),
    ...(workerDiagnostics ? { workerDiagnostics } : {}),
    ...(storeDiagnostics ? { storeDiagnostics } : {}),
    strictPassed: strictSummary.passed,
    strictAccuracy: strictSummary.accuracy,
    strictAccuracyPct: strictSummary.accuracyPct,
    strictWilson95Ci: strictSummary.wilson95Ci,
    strictWilson95CiPct: strictSummary.wilson95CiPct,
    strictBootstrap95Ci: strictSummary.bootstrap95Ci,
    strictBootstrap95CiPct: strictSummary.bootstrap95CiPct,
    lenientPassed: lenientSummary.passed,
    lenientAccuracy: lenientSummary.accuracy,
    lenientAccuracyPct: lenientSummary.accuracyPct,
    lenientWilson95Ci: lenientSummary.wilson95Ci,
    lenientWilson95CiPct: lenientSummary.wilson95CiPct,
    lenientBootstrap95Ci: lenientSummary.bootstrap95Ci,
    lenientBootstrap95CiPct: lenientSummary.bootstrap95CiPct,
    judgeInflationDeltaPct: Number(
      (lenientSummary.accuracyPct - strictSummary.accuracyPct).toFixed(2),
    ),
    byCategory,
    ingestLatencyMs: Math.round(totalIngestLatencyMs),
    meanConversationIngestLatencyMs: Math.round(mean(ingestLatencies)),
    p50ConversationIngestLatencyMs: Math.round(percentile(ingestLatencies, 50)),
    p95ConversationIngestLatencyMs: Math.round(percentile(ingestLatencies, 95)),
    meanRetrieveLatencyMs: Math.round(mean(retrieveLatencies)),
    retrieveP50Ms: Math.round(percentile(retrieveLatencies, 50)),
    retrieveP95Ms: Math.round(percentile(retrieveLatencies, 95)),
    meanReaderLatencyMs: Math.round(mean(readerLatencies)),
    readerP50Ms: Math.round(percentile(readerLatencies, 50)),
    readerP95Ms: Math.round(percentile(readerLatencies, 95)),
    meanQueryLatencyMs: Math.round(mean(queryLatencies)),
    p50QueryLatencyMs: Math.round(percentile(queryLatencies, 50)),
    p95QueryLatencyMs: Math.round(percentile(queryLatencies, 95)),
    ingestUsd: round6(ingestUsd),
    queryUsd: round6(queryUsd),
    totalUsd: round6(totalUsd),
    judgeUsd: round6(judgeUsd),
    totalWithJudgesUsd: round6(totalUsd + judgeUsd),
    costPerQuestionUsd: totalQuestions > 0 ? round6(totalUsd / totalQuestions) : 0,
    costPerCorrectUsd:
      strictSummary.passed > 0 ? round6(totalUsd / strictSummary.passed) : null,
    lenientCostPerCorrectUsd:
      lenientSummary.passed > 0 ? round6(totalUsd / lenientSummary.passed) : null,
  };
}

/**
 * Deterministically shuffle a conversation's selected QA cases for concurrent execution
 * using `mulberry32(seed ^ convIdx)` so multi-hop and temporal cases are distributed
 * across query waves rather than packed into the opening burst.
 */
export function shuffleConversationCasesForExecution(convQuestions, seed, convIdx) {
  if (!Array.isArray(convQuestions) || convQuestions.length <= 1) {
    return Array.isArray(convQuestions) ? [...convQuestions] : [];
  }
  const combinedSeed = ((Number(seed) || 0) ^ (Number(convIdx) || 0)) >>> 0;
  return shuffleWithPrng(convQuestions, mulberry32(combinedSeed));
}

function buildVendorRetrievalSignature(vendorId, args) {
  if (vendorId === 'agentmemory_rohitg00') {
    return { agentmemory: agentmemoryConfig(args) };
  }
  if (vendorId === 'mastra_semantic_recall') {
    const mr = resolveMastraMessageRange(args);
    return {
      mastraRetrieval: 'semantic-recall-dyadic-no-truncation-v3',
      messageRange: `${mr.before},${mr.after}`,
      turnCap: resolveMastraTurnCap(args, mr),
    };
  }
  if (vendorId === 'elizaos_memory_runtime') {
    return {
      vendorPipeline: 'elizaos_memory_runtime-v2',
      effectiveTopK: resolveElizaEffectiveTopK(args),
    };
  }
  if (vendorId === 'agentos_cognitive_hybrid') {
    return {
      agentosPipeline: '0.28.0-compat-hybrid-v4',
      workerPoolSize: args.workerPoolSize ?? null,
      intraOpThreads: args.intraOpThreads ?? null,
      maxRerankCandidates:
        args.maxRerankCandidates ?? AGENTOS_LOCAL_RERANK_MAX_CANDIDATES,
      localRerankMode: args.localRerankMode ?? 'always',
      probeTopN: args.probeTopN ?? null,
      probeHighConfidence: args.probeConfidence ?? null,
      minSimilarityDrop: args.minSimDrop ?? null,
      rerankWeight: args.rerankWeight ?? null,
      denseWeight: args.denseWeight ?? 0.72,
      sparseWeight: args.sparseWeight ?? 0.28,
      neighborWindow: args.neighborWindow ?? 0,
      temporalHeaders: Boolean(args.temporalHeaders),
    };
  }
  return {
    vendorPipeline: `${vendorId}-v2`,
  };
}

/**
 * Compute the checkpoint signature covering ingestion, retrieval, and reader generation.
 * Excludes judge models, category taxonomy, and judge rubric formatting so rubric or
 * taxonomy updates can re-grade cached reader answers without re-ingesting conversations.
 */
export function computeEvidenceSignature(
  args,
  selectedCases,
  { vendorId, datasetSha256 = '', sdkVersions = {}, fastReader = null } = {},
) {
  return createHash('sha256')
    .update(
      JSON.stringify({
        vendorId,
        datasetSha256,
        sdkVersions,
        reader: args.reader,
        fastReader,
        embedder: args.embedder,
        topK: args.topK,
        readerPromptVersion: READER_PROMPT_VERSION,
        readerPromptRev: READER_PROMPT_REV,
        executionOrder: 'shuffled-v1',
        seed: args.seed,
        full: Boolean(args.full),
        caseIds: selectedCases.map((c) => c.id),
        deliveredTokensMetric: 1,
        ...buildVendorRetrievalSignature(vendorId, args),
      }),
    )
    .digest('hex')
    .slice(0, 16);
}

/**
 * Compute the checkpoint signature covering dual-judge models, `RUBRIC_VERSION`,
 * `caseTaxonomy` (`id:type:rubricType`), and Category-5 abstention explanation format.
 */
export function computeJudgeSignature(args, selectedCases) {
  return createHash('sha256')
    .update(
      JSON.stringify({
        strictJudge: args.strictJudge,
        lenientJudge: args.lenientJudge,
        rubricVersion: RUBRIC_VERSION,
        abstentionExplanationFormat: ABSTENTION_EXPLANATION_FORMAT,
        caseTaxonomy: selectedCases.map(
          (c) => `${c.id}:${c.type}:${c.rubricType}:${c.expected}`,
        ),
      }),
    )
    .digest('hex')
    .slice(0, 16);
}

export function judgeModelMatches(recordedModel, requestedModel) {
  const rec = String(recordedModel ?? '').trim();
  const req = String(requestedModel ?? '').trim();
  if (!rec || !req) return false;
  if (rec === req) return true;
  return rec.startsWith(req) && /^-\d{4}-\d{2}-\d{2}$/.test(rec.slice(req.length));
}

/**
 * Return `true` only when a saved checkpoint case's effective judge prompt, rubric version,
 * or strict/lenient judge models differ from `qaCase` (for example Categories 2, 3, and 5
 * after taxonomy/abstention fixes), leaving byte-identical prompts (Categories 1 and 4)
 * cached with zero redundant judge calls when `RUBRIC_VERSION` matches.
 */
export function shouldRejudgeSavedCase(
  savedCase,
  qaCase,
  {
    strictJudgeModel,
    lenientJudgeModel,
    savedRubricVersion = undefined,
    currentRubricVersion = RUBRIC_VERSION,
  },
) {
  if (!savedCase || typeof savedCase.actualOutput !== 'string') return true;
  if (!savedCase.strict || !savedCase.lenient) return true;
  const effectiveSavedRubric =
    savedCase.strict?.rubricVersion ??
    savedCase.lenient?.rubricVersion ??
    savedRubricVersion ??
    LEGACY_PRE_V12_RUBRIC_VERSION;
  if (effectiveSavedRubric !== currentRubricVersion) {
    return true;
  }
  if (
    !judgeModelMatches(savedCase.strict.judgeModel, strictJudgeModel) ||
    !judgeModelMatches(savedCase.lenient.judgeModel, lenientJudgeModel)
  ) {
    return true;
  }
  if (typeof savedCase.rubricType !== 'string' || typeof savedCase.expected !== 'string') {
    return true;
  }
  const prevPrompt = buildJudgePrompt(
    savedCase.rubricType,
    typeof savedCase.question === 'string' ? savedCase.question : qaCase.question,
    savedCase.expected,
    savedCase.actualOutput,
    Boolean(savedCase.abstention),
  );
  const nextPrompt = buildJudgePrompt(
    qaCase.rubricType,
    qaCase.question,
    qaCase.expected,
    savedCase.actualOutput,
    qaCase.abstention,
  );
  return prevPrompt !== nextPrompt;
}

function buildAgentosLocalRerankerSummary(args, agentosRuntime) {
  const baseLocal = agentosRuntime?.DEFAULT_LOCAL_RERANK_SETTING;
  const rerankDisabled =
    args.localRerankMode === 'off' ||
    (args.maxRerankCandidates ?? AGENTOS_LOCAL_RERANK_MAX_CANDIDATES) <= 0;
  return {
    model: baseLocal?.model ?? 'cross-encoder/ms-marco-MiniLM-L6-v2',
    revision: baseLocal?.revision ?? null,
    mode: rerankDisabled ? 'off' : args.localRerankMode,
    maxCandidates: rerankDisabled ? 0 : args.maxRerankCandidates,
    workerPoolSize: args.workerPoolSize ?? 1,
    intraOpThreads: args.intraOpThreads ?? null,
    timeoutMs: AGENTOS_LOCAL_RERANK_TIMEOUT_MS,
    rerankBlendBase: 'rrf-normalized',
    rerankWeight: args.rerankWeight ?? null,
    overFetchMultiplier: 4,
    denseWeight: args.denseWeight,
    sparseWeight: args.sparseWeight,
    neighborWindow: args.neighborWindow,
    temporalHeaders: args.temporalHeaders,
    ...(args.localRerankMode === 'selective' ||
    args.probeTopN !== null ||
    args.probeConfidence !== null ||
    args.minSimDrop !== null
      ? {
          selectiveRerank: {
            probeTopN: args.probeTopN,
            probeHighConfidence: args.probeConfidence,
            minSimilarityDrop: args.minSimDrop,
          },
        }
      : {}),
  };
}

export function describeVendorRetrievalUnit(vendorId, evidenceConfig, fallbackArgs = {}) {
  const topK =
    typeof evidenceConfig?.topK === 'number' && Number.isFinite(evidenceConfig.topK)
      ? evidenceConfig.topK
      : (fallbackArgs?.topK ?? null);
  if (topK === null) return 'unrecorded legacy top-K budget';

  if (vendorId === 'agentos_cognitive_hybrid') {
    const nw = evidenceConfig?.localReranker?.neighborWindow ?? fallbackArgs?.neighborWindow ?? 0;
    const neighborNote =
      nw === 1 ? ', ±1 adjacent exchange expansion within top-K slot cap' : '';
    return `${topK} two-turn exchanges (<= ${topK * 2} turns${neighborNote})`;
  }
  if (vendorId === 'mastra_semantic_recall') {
    const mr =
      evidenceConfig?.messageRange ??
      evidenceConfig?.mastraConfig?.messageRange ??
      resolveMastraMessageRange(fallbackArgs);
    const turnCap =
      evidenceConfig?.mastraConfig?.turnCap ??
      resolveMastraTurnCap({ topK }, mr);
    return `${topK} semantic seeds with messageRange={before:${mr.before},after:${mr.after}} (<= ${turnCap} turns)`;
  }
  if (vendorId === 'elizaos_memory_runtime') {
    const effTopK =
      evidenceConfig?.effectiveTopK ?? resolveElizaEffectiveTopK({ ...fallbackArgs, topK });
    return `${effTopK} single-turn memories`;
  }
  if (vendorId === 'mem0_oss_memory') {
    return `${topK} LLM-extracted fact memories`;
  }
  if (vendorId === 'agentmemory_rohitg00') return `${topK} expanded single-turn memories`;
  return `${topK} retrieved items`;
}

export function buildCheckpointEvidenceConfig({
  vendorId,
  args,
  datasetSha256,
  sdkVersions,
  fastReader,
  agentosRuntime = null,
}) {
  const mastraRange =
    vendorId === 'mastra_semantic_recall' ? resolveMastraMessageRange(args) : null;
  const elizaEffectiveTopK =
    vendorId === 'elizaos_memory_runtime' ? resolveElizaEffectiveTopK(args) : null;
  const mastraTurnCap =
    vendorId === 'mastra_semantic_recall' ? resolveMastraTurnCap(args, mastraRange) : null;
  const verifiedTurnCeiling =
    vendorId === 'agentos_cognitive_hybrid'
      ? args.topK * 2
      : vendorId === 'mastra_semantic_recall'
        ? mastraTurnCap
        : vendorId === 'elizaos_memory_runtime'
          ? elizaEffectiveTopK
          : null;
  return {
    datasetSha256: datasetSha256 || '',
    readerModel: args.reader,
    fastReaderModel: fastReader ?? null,
    embedderModel: args.embedder,
    topK: args.topK,
    readerPromptVersion: READER_PROMPT_VERSION,
    readerPromptRev: READER_PROMPT_REV,
    caseExecutionOrder: 'shuffled-mulberry32-seed-xor-convIdx',
    sdkVersions: sdkVersions ?? {},
    ...(vendorId === 'agentmemory_rohitg00' ? { agentmemory: agentmemoryConfig(args) } : {}),
    ...(vendorId === 'agentos_cognitive_hybrid'
      ? { localReranker: buildAgentosLocalRerankerSummary(args, agentosRuntime) }
      : {}),
    ...(vendorId === 'mastra_semantic_recall'
      ? {
          messageRange: mastraRange,
          mastraConfig: {
            messageRange: mastraRange,
            turnCap: mastraTurnCap,
            chronologicalNeighborFixVersion: 3,
          },
        }
      : {}),
    ...(args.matchTurnBudget && typeof verifiedTurnCeiling === 'number'
      ? {
          matchTurnBudget: true,
          turnBudgetMode: `turn-ceiling-${verifiedTurnCeiling}`,
          turnCeiling: verifiedTurnCeiling,
        }
      : {}),
    ...(vendorId === 'elizaos_memory_runtime'
      ? {
          effectiveTopK: elizaEffectiveTopK,
          matchTurnBudget: Boolean(args.matchTurnBudget),
        }
      : {}),
  };
}

const AGENTOS_RETRIEVAL_CLI_FLAGS = [
  '--worker-pool-size',
  '--intra-op-threads',
  '--max-rerank-candidates',
  '--local-rerank-mode',
  '--probe-top-n',
  '--probe-confidence',
  '--min-sim-drop',
  '--rerank-weight',
  '--dense-weight',
  '--sparse-weight',
  '--neighbor-window',
  '--temporal-headers',
];

/**
 * Derive `fastReader` slice availability strictly from saved checkpoint evidence during
 * `--rejudge-only` so checkpoints recorded with `--disable-fast-reader` never produce
 * a fabricated `0%` fast-reader score when rejudged with default CLI flags.
 */
export function resolveEffectiveFastReader({
  vendorId,
  args,
  existingCheckpoint = null,
  selectedCases = [],
}) {
  if (vendorId !== 'agentos_cognitive_hybrid') {
    return { fastEnabled: false, fastReaderModel: null };
  }

  const explicit = args?.explicitFlags instanceof Set ? args.explicitFlags : new Set();
  if (!args?.rejudgeOnly) {
    const enabled = Boolean(args?.fastReader) && args.fastReader !== args.reader;
    return {
      fastEnabled: enabled,
      fastReaderModel: enabled ? args.fastReader : null,
    };
  }

  if (
    explicit.has('--disable-fast-reader') ||
    (explicit.has('--fast-reader') && !args.fastReader)
  ) {
    return { fastEnabled: false, fastReaderModel: null };
  }

  const savedByCaseId = new Map();
  const recordedFastModels = new Set();
  for (const conv of existingCheckpoint?.conversations ?? []) {
    for (const row of conv?.cases ?? []) {
      if (row && typeof row.caseId === 'string') {
        savedByCaseId.set(row.caseId, row);
      }
      if (
        typeof row?.fastSlice?.readerModel === 'string' &&
        row.fastSlice.readerModel.trim().length > 0
      ) {
        recordedFastModels.add(row.fastSlice.readerModel.trim());
      }
    }
  }

  const savedCfg =
    existingCheckpoint?.evidenceConfig && typeof existingCheckpoint.evidenceConfig === 'object'
      ? existingCheckpoint.evidenceConfig
      : null;
  const inferredModel =
    typeof savedCfg?.fastReaderModel === 'string' && savedCfg.fastReaderModel.trim().length > 0
      ? savedCfg.fastReaderModel.trim()
      : recordedFastModels.size === 1
        ? [...recordedFastModels][0]
        : null;

  const targetCases =
    Array.isArray(selectedCases) && selectedCases.length > 0
      ? selectedCases
      : [...savedByCaseId.keys()].map((id) => ({ id }));
  const allSelectedHaveFastEvidence =
    targetCases.length > 0 &&
    targetCases.every((c) => {
      const saved = savedByCaseId.get(c.id);
      return Boolean(saved?.fastSlice && typeof saved.fastSlice.actualOutput === 'string');
    });

  if (!allSelectedHaveFastEvidence) {
    if (explicit.has('--fast-reader') && args.fastReader) {
      throw new Error(
        `--rejudge-only rejected for ${vendorId}: saved checkpoint does not contain fastSlice answers for --fast-reader "${args.fastReader}" (checkpoint was recorded without a fast reader).`,
      );
    }
    return { fastEnabled: false, fastReaderModel: null };
  }

  if (explicit.has('--fast-reader') && args.fastReader) {
    if (!inferredModel || !judgeModelMatches(inferredModel, args.fastReader)) {
      throw new Error(
        `--rejudge-only rejected for ${vendorId}: cannot override --fast-reader to "${args.fastReader}" on saved fast-slice answers from "${inferredModel ?? 'unknown'}".`,
      );
    }
  }

  return {
    fastEnabled: true,
    fastReaderModel: inferredModel ?? 'unknown',
  };
}

/**
 * Validate that a `--rejudge-only` invocation does not misattribute saved answers to a
 * different dataset, reader, embedder, top-K, or retrieval configuration, and return the
 * preserved source evidence metadata that actually produced the checkpointed answers.
 *
 * When a legacy checkpoint predates `evidenceConfig`, unavailable source fields are
 * reported as `'unknown'` / `null` / `{}` (never substituted with CLI defaults or
 * currently installed SDK versions), and explicit evidence/retrieval CLI overrides are
 * rejected because compatibility cannot be verified.
 */
export function resolveRejudgeEvidenceConfig({
  vendorId,
  existingCheckpoint,
  args,
  datasetSha256,
  fastEnabledForVendor = false,
}) {
  const explicit = args?.explicitFlags instanceof Set ? args.explicitFlags : new Set();
  const savedCfg =
    existingCheckpoint?.evidenceConfig && typeof existingCheckpoint.evidenceConfig === 'object'
      ? existingCheckpoint.evidenceConfig
      : null;

  const recordedFastModels = new Set();
  for (const conv of existingCheckpoint?.conversations ?? []) {
    for (const row of conv?.cases ?? []) {
      if (
        typeof row?.fastSlice?.readerModel === 'string' &&
        row.fastSlice.readerModel.trim().length > 0
      ) {
        recordedFastModels.add(row.fastSlice.readerModel.trim());
      }
    }
  }
  const inferredFastReader =
    recordedFastModels.size === 1 ? [...recordedFastModels][0] : null;

  if (savedCfg === null) {
    for (const baseFlag of ['--reader', '--embedder', '--top-k']) {
      if (explicit.has(baseFlag)) {
        throw new Error(
          `--rejudge-only rejected for ${vendorId}: cannot verify ${baseFlag} compatibility because the checkpoint has no saved evidenceConfig.`,
        );
      }
    }
    if (
      vendorId === 'agentos_cognitive_hybrid' &&
      fastEnabledForVendor &&
      explicit.has('--fast-reader') &&
      (!inferredFastReader || !judgeModelMatches(inferredFastReader, args.fastReader))
    ) {
      throw new Error(
        `--rejudge-only rejected for ${vendorId}: cannot verify --fast-reader "${args.fastReader}" against legacy checkpoint (${inferredFastReader ?? 'unknown'}).`,
      );
    }
    if (vendorId === 'agentos_cognitive_hybrid') {
      for (const flag of AGENTOS_RETRIEVAL_CLI_FLAGS) {
        if (explicit.has(flag)) {
          throw new Error(
            `--rejudge-only rejected for ${vendorId}: cannot verify ${flag} compatibility because the checkpoint has no saved evidenceConfig.`,
          );
        }
      }
    }
    if (vendorId === 'mastra_semantic_recall' && explicit.has('--mastra-message-range')) {
      throw new Error(
        `--rejudge-only rejected for ${vendorId}: cannot verify --mastra-message-range compatibility because the checkpoint has no saved evidenceConfig.`,
      );
    }
    if (
      vendorId === 'elizaos_memory_runtime' &&
      (explicit.has('--eliza-top-k') || explicit.has('--match-turn-budget'))
    ) {
      throw new Error(
        `--rejudge-only rejected for ${vendorId}: cannot verify ElizaOS turn-budget override because the checkpoint has no saved evidenceConfig.`,
      );
    }

    return {
      isLegacyPreV12: true,
      persistedEvidenceConfig: null,
      datasetSha256: '',
      readerModel: 'unknown',
      fastReaderModel: fastEnabledForVendor ? (inferredFastReader ?? 'unknown') : null,
      embedderModel: 'unknown',
      topK: null,
      readerPromptVersion: 'unknown',
      readerPromptRev: 'unknown',
      caseExecutionOrder: 'unknown',
      sdkVersions: {},
      ...(vendorId === 'agentos_cognitive_hybrid' ? { localReranker: null } : {}),
      ...(vendorId === 'mastra_semantic_recall' ? { messageRange: null, mastraConfig: null } : {}),
    };
  }

  if (datasetSha256) {
    if (!savedCfg.datasetSha256) {
      throw new Error(
        `--rejudge-only rejected for ${vendorId}: checkpoint evidenceConfig is missing datasetSha256.`,
      );
    }
    if (savedCfg.datasetSha256 !== datasetSha256) {
      throw new Error(
        `--rejudge-only rejected for ${vendorId}: checkpoint datasetSha256 (${savedCfg.datasetSha256.slice(0, 12)}) does not match loaded dataset (${datasetSha256.slice(0, 12)}).`,
      );
    }
  }

  const sourceReaderModel =
    typeof savedCfg.readerModel === 'string' && savedCfg.readerModel.trim().length > 0
      ? savedCfg.readerModel
      : null;
  const sourceEmbedderModel =
    typeof savedCfg.embedderModel === 'string' && savedCfg.embedderModel.trim().length > 0
      ? savedCfg.embedderModel
      : null;
  const sourceTopK =
    typeof savedCfg.topK === 'number' && Number.isFinite(savedCfg.topK)
      ? savedCfg.topK
      : null;
  const sourceFastReader =
    savedCfg.fastReaderModel !== undefined ? savedCfg.fastReaderModel : inferredFastReader;

  if (explicit.has('--reader') && (!sourceReaderModel || args.reader !== sourceReaderModel)) {
    throw new Error(
      `--rejudge-only rejected for ${vendorId}: cannot override --reader to "${args.reader}" on answers produced by "${sourceReaderModel ?? 'unknown'}".`,
    );
  }
  if (
    explicit.has('--embedder') &&
    (!sourceEmbedderModel || args.embedder !== sourceEmbedderModel)
  ) {
    throw new Error(
      `--rejudge-only rejected for ${vendorId}: cannot override --embedder to "${args.embedder}" on answers produced with "${sourceEmbedderModel ?? 'unknown'}".`,
    );
  }
  if (explicit.has('--top-k') && (sourceTopK === null || args.topK !== sourceTopK)) {
    throw new Error(
      `--rejudge-only rejected for ${vendorId}: cannot override --top-k to ${args.topK} on answers retrieved at topK=${sourceTopK ?? 'unknown'}.`,
    );
  }
  if (
    vendorId === 'agentos_cognitive_hybrid' &&
    fastEnabledForVendor &&
    explicit.has('--fast-reader') &&
    (!sourceFastReader || args.fastReader !== sourceFastReader)
  ) {
    throw new Error(
      `--rejudge-only rejected for ${vendorId}: cannot override --fast-reader to "${args.fastReader}" on saved fast-slice answers from "${sourceFastReader ?? 'unknown'}".`,
    );
  }

  if (vendorId === 'agentos_cognitive_hybrid') {
    const savedRerank =
      savedCfg.localReranker && typeof savedCfg.localReranker === 'object'
        ? savedCfg.localReranker
        : null;
    const requestedRerank = buildAgentosLocalRerankerSummary(args, null);
    for (const flag of AGENTOS_RETRIEVAL_CLI_FLAGS) {
      if (!explicit.has(flag)) continue;
      if (!savedRerank) {
        throw new Error(
          `--rejudge-only rejected for ${vendorId}: cannot verify ${flag} compatibility because saved evidenceConfig has no localReranker record.`,
        );
      }
      const savedSelectiveNorm = savedRerank.selectiveRerank
        ? {
            probeTopN: savedRerank.selectiveRerank.probeTopN ?? null,
            probeHighConfidence:
              savedRerank.selectiveRerank.probeHighConfidence ??
              savedRerank.selectiveRerank.probeConfidence ??
              null,
            minSimilarityDrop:
              savedRerank.selectiveRerank.minSimilarityDrop ??
              savedRerank.selectiveRerank.minSimDrop ??
              null,
          }
        : null;
      const mismatch =
        requestedRerank.mode !== savedRerank.mode ||
        requestedRerank.maxCandidates !== savedRerank.maxCandidates ||
        requestedRerank.workerPoolSize !== savedRerank.workerPoolSize ||
        requestedRerank.intraOpThreads !== (savedRerank.intraOpThreads ?? null) ||
        requestedRerank.rerankWeight !== (savedRerank.rerankWeight ?? null) ||
        requestedRerank.denseWeight !== savedRerank.denseWeight ||
        requestedRerank.sparseWeight !== savedRerank.sparseWeight ||
        requestedRerank.neighborWindow !== savedRerank.neighborWindow ||
        requestedRerank.temporalHeaders !== Boolean(savedRerank.temporalHeaders) ||
        JSON.stringify(requestedRerank.selectiveRerank ?? null) !==
          JSON.stringify(savedSelectiveNorm);
      if (mismatch) {
        throw new Error(
          `--rejudge-only rejected for ${vendorId}: retrieval flag ${flag} differs from the configuration that produced the saved checkpoint.`,
        );
      }
    }
  }

  if (vendorId === 'mastra_semantic_recall' && explicit.has('--mastra-message-range')) {
    const savedMr = savedCfg.messageRange ?? savedCfg.mastraConfig?.messageRange ?? null;
    const reqMr = resolveMastraMessageRange(args);
    if (!savedMr || savedMr.before !== reqMr.before || savedMr.after !== reqMr.after) {
      throw new Error(
        `--rejudge-only rejected for ${vendorId}: --mastra-message-range ${reqMr.before},${reqMr.after} differs from saved checkpoint (${savedMr ? `${savedMr.before},${savedMr.after}` : 'unrecorded'}).`,
      );
    }
  }

  if (
    vendorId === 'elizaos_memory_runtime' &&
    (explicit.has('--eliza-top-k') || explicit.has('--match-turn-budget'))
  ) {
    const savedEffTopK = savedCfg.effectiveTopK ?? sourceTopK;
    const reqEffTopK = resolveElizaEffectiveTopK(args);
    if (!savedEffTopK || savedEffTopK !== reqEffTopK) {
      throw new Error(
        `--rejudge-only rejected for ${vendorId}: requested ElizaOS effectiveTopK=${reqEffTopK} differs from saved checkpoint (${savedEffTopK ?? 'unrecorded'}).`,
      );
    }
  }

  return {
    isLegacyPreV12: false,
    persistedEvidenceConfig: savedCfg,
    datasetSha256: savedCfg.datasetSha256 || '',
    readerModel: sourceReaderModel ?? 'unknown',
    fastReaderModel: fastEnabledForVendor ? (sourceFastReader ?? 'unknown') : null,
    embedderModel: sourceEmbedderModel ?? 'unknown',
    topK: sourceTopK,
    readerPromptVersion: savedCfg.readerPromptVersion ?? 'unknown',
    readerPromptRev: savedCfg.readerPromptRev ?? 'unknown',
    caseExecutionOrder: savedCfg.caseExecutionOrder ?? 'unknown',
    ...(vendorId === 'agentmemory_rohitg00' ? { agentmemory: savedCfg.agentmemory ?? null } : {}),
    sdkVersions:
      savedCfg.sdkVersions && typeof savedCfg.sdkVersions === 'object'
        ? savedCfg.sdkVersions
        : {},
    ...(vendorId === 'agentos_cognitive_hybrid'
      ? { localReranker: savedCfg.localReranker ?? null }
      : {}),
    ...(vendorId === 'mastra_semantic_recall'
      ? {
          messageRange: savedCfg.messageRange ?? savedCfg.mastraConfig?.messageRange ?? null,
          mastraConfig: savedCfg.mastraConfig ?? null,
        }
      : {}),
    ...(savedCfg.turnBudgetMode ? { turnBudgetMode: savedCfg.turnBudgetMode } : {}),
    ...(typeof savedCfg.turnCeiling === 'number' ? { turnCeiling: savedCfg.turnCeiling } : {}),
    ...(vendorId === 'elizaos_memory_runtime'
      ? {
          effectiveTopK: savedCfg.effectiveTopK ?? sourceTopK,
          matchTurnBudget: Boolean(savedCfg.matchTurnBudget),
        }
      : {}),
  };
}

/**
 * Compute a deterministic SHA-256 fingerprint over a conversation's saved reader answers
 * (`caseId`, `actualOutput`, `fastSlice.actualOutput`) so progress merging during
 * `--rejudge-from-dir` can never substitute answers from a different stochastic run.
 */
export function computeConversationAnswersFingerprint(convRecord) {
  const rows = Array.isArray(convRecord?.cases)
    ? [...convRecord.cases]
        .filter((r) => r && typeof r.caseId === 'string')
        .sort((a, b) => a.caseId.localeCompare(b.caseId))
        .map((r) => ({
          caseId: r.caseId,
          actualOutput: typeof r.actualOutput === 'string' ? r.actualOutput : null,
          fastOutput:
            typeof r.fastSlice?.actualOutput === 'string' ? r.fastSlice.actualOutput : null,
        }))
    : [];
  return createHash('sha256')
    .update(
      JSON.stringify({
        conversationId: String(convRecord?.conversationId ?? ''),
        rows,
      }),
    )
    .digest('hex')
    .slice(0, 24);
}

/**
 * Compute a deterministic SHA-256 fingerprint over an entire vendor checkpoint's saved
 * reader answers across all conversations.
 */
export function computeCheckpointAnswersFingerprint(checkpoint) {
  const convFingerprints = Array.isArray(checkpoint?.conversations)
    ? [...checkpoint.conversations]
        .filter((c) => c && typeof c.conversationId === 'string')
        .sort((a, b) => a.conversationId.localeCompare(b.conversationId))
        .map((c) => ({
          conversationId: c.conversationId,
          fp: computeConversationAnswersFingerprint(c),
        }))
    : [];
  return createHash('sha256')
    .update(
      JSON.stringify({
        vendorId: String(checkpoint?.vendorId ?? ''),
        convFingerprints,
      }),
    )
    .digest('hex')
    .slice(0, 24);
}

/**
 * Overlay already-rejudged grades from a partial/resumed `progressCheckpoint`
 * (`--runs-dir`) onto `sourceCheckpoint` (`--rejudge-from-dir`) ONLY when the source
 * case answers match byte-for-byte (bound to `sourceAnswersFingerprint` and per-case
 * `actualOutput` verification). Never replaces `sourceCheckpoint` answers, latencies,
 * unselected cases, or `fastSlice` evidence.
 */
export function mergeRejudgeCheckpointSources({
  sourceCheckpoint,
  progressCheckpoint,
  targetJudgeSignature,
  currentRubricVersion = RUBRIC_VERSION,
}) {
  if (!sourceCheckpoint || !Array.isArray(sourceCheckpoint.conversations)) {
    return sourceCheckpoint ?? null;
  }
  if (
    !progressCheckpoint ||
    progressCheckpoint === sourceCheckpoint ||
    !Array.isArray(progressCheckpoint.conversations)
  ) {
    return sourceCheckpoint;
  }
  if (
    sourceCheckpoint.vendorId &&
    progressCheckpoint.vendorId &&
    sourceCheckpoint.vendorId !== progressCheckpoint.vendorId
  ) {
    return sourceCheckpoint;
  }

  const sourceEvSig =
    sourceCheckpoint.evidenceSignature ?? sourceCheckpoint.signature ?? 'legacy-evidence';
  const progressEvSig =
    progressCheckpoint.evidenceSignature ?? progressCheckpoint.signature ?? null;
  if (progressEvSig !== sourceEvSig) {
    return sourceCheckpoint;
  }

  const sourceDsSha = sourceCheckpoint.evidenceConfig?.datasetSha256 ?? '';
  const progressDsSha = progressCheckpoint.evidenceConfig?.datasetSha256 ?? '';
  if (sourceDsSha && progressDsSha && sourceDsSha !== progressDsSha) {
    return sourceCheckpoint;
  }

  const sourceAnswersFp = computeCheckpointAnswersFingerprint(sourceCheckpoint);
  if (
    typeof progressCheckpoint.sourceAnswersFingerprint === 'string' &&
    progressCheckpoint.sourceAnswersFingerprint.length > 0 &&
    progressCheckpoint.sourceAnswersFingerprint !== sourceAnswersFp
  ) {
    return sourceCheckpoint;
  }

  const progressConvById = new Map();
  for (const pConv of progressCheckpoint.conversations) {
    if (!pConv || typeof pConv.conversationId !== 'string' || !Array.isArray(pConv.cases)) {
      continue;
    }
    progressConvById.set(pConv.conversationId, pConv);
  }
  if (progressConvById.size === 0) {
    return sourceCheckpoint;
  }

  let mergedAny = false;
  const mergedConversations = sourceCheckpoint.conversations.map((srcConv) => {
    if (!srcConv || typeof srcConv.conversationId !== 'string' || !Array.isArray(srcConv.cases)) {
      return srcConv;
    }
    const pConv = progressConvById.get(srcConv.conversationId);
    if (!pConv) return srcConv;

    const pConvRubric = pConv.rubricVersion ?? progressCheckpoint.rubricVersion ?? null;
    const pConvMatchesTarget =
      pConv.status === 'complete' &&
      pConv.judgeSignature === targetJudgeSignature &&
      pConvRubric === currentRubricVersion;

    const pCasesById = new Map();
    for (const pCase of pConv.cases) {
      if (pCase && typeof pCase.caseId === 'string') {
        const caseMatchesTarget =
          pConvMatchesTarget ||
          (pCase.judgeSignature === targetJudgeSignature &&
            (pCase.strict?.rubricVersion ?? pConvRubric) === currentRubricVersion);
        if (caseMatchesTarget) {
          pCasesById.set(pCase.caseId, pCase);
        }
      }
    }
    if (pCasesById.size === 0) return srcConv;

    let convUpdatedCount = 0;
    const mergedCases = srcConv.cases.map((srcCase) => {
      if (!srcCase || typeof srcCase.caseId !== 'string') return srcCase;
      const pCase = pCasesById.get(srcCase.caseId);
      if (!pCase) return srcCase;
      if (
        typeof srcCase.actualOutput !== 'string' ||
        pCase.actualOutput !== srcCase.actualOutput ||
        !pCase.strict ||
        !pCase.lenient
      ) {
        return srcCase;
      }

      let nextFastSlice = srcCase.fastSlice;
      if (srcCase.fastSlice && typeof srcCase.fastSlice.actualOutput === 'string') {
        if (
          typeof srcCase.fastSlice.gradedExpected !== 'string' &&
          typeof srcCase.expected === 'string'
        ) {
          nextFastSlice = { ...srcCase.fastSlice, gradedExpected: srcCase.expected };
        }
        if (
          pCase.fastSlice &&
          pCase.fastSlice.actualOutput === srcCase.fastSlice.actualOutput &&
          typeof pCase.fastSlice.gradedExpected === 'string' &&
          pCase.fastSlice.strict &&
          pCase.fastSlice.lenient
        ) {
          nextFastSlice = {
            ...srcCase.fastSlice,
            gradedExpected: pCase.fastSlice.gradedExpected,
            strict: pCase.fastSlice.strict,
            lenient: pCase.fastSlice.lenient,
          };
        }
      }

      convUpdatedCount += 1;
      return {
        ...srcCase,
        ...(typeof pCase.category === 'number' ? { category: pCase.category } : {}),
        ...(typeof pCase.type === 'string' ? { type: pCase.type } : {}),
        ...(typeof pCase.rubricType === 'string' ? { rubricType: pCase.rubricType } : {}),
        ...(typeof pCase.abstention === 'boolean' ? { abstention: pCase.abstention } : {}),
        ...(typeof pCase.expected === 'string' ? { expected: pCase.expected } : {}),
        ...(pCase.adversarialAnswer !== undefined
          ? { adversarialAnswer: pCase.adversarialAnswer }
          : {}),
        strict: pCase.strict,
        lenient: pCase.lenient,
        judgeSignature: targetJudgeSignature,
        ...(nextFastSlice !== undefined ? { fastSlice: nextFastSlice } : {}),
      };
    });

    if (convUpdatedCount === 0) return srcConv;
    mergedAny = true;
    const allSrcCasesMerged =
      mergedCases.length > 0 &&
      mergedCases.every((c) => c && c.judgeSignature === targetJudgeSignature);
    return {
      ...srcConv,
      ...(allSrcCasesMerged
        ? {
            judgeSignature: targetJudgeSignature,
            rubricVersion: currentRubricVersion,
          }
        : {}),
      cases: mergedCases,
    };
  });

  if (!mergedAny) {
    return sourceCheckpoint;
  }

  const allMergedCurrent =
    mergedConversations.length > 0 &&
    mergedConversations.every(
      (conv) =>
        conv &&
        conv.status === 'complete' &&
        conv.judgeSignature === targetJudgeSignature &&
        (conv.rubricVersion ?? null) === currentRubricVersion,
    );

  return {
    ...sourceCheckpoint,
    sourceAnswersFingerprint: sourceAnswersFp,
    ...(allMergedCurrent
      ? {
          judgeSignature: targetJudgeSignature,
          rubricVersion: currentRubricVersion,
        }
      : {}),
    conversations: mergedConversations,
  };
}

function isSavedConversationCurrentForSelection(
  savedConv,
  convQuestions,
  { args, fastEnabledForVendor, checkpointRubricVersion, targetJudgeSignature },
) {
  if (!savedConv || savedConv.status !== 'complete' || !Array.isArray(savedConv.cases)) {
    return false;
  }
  const savedConvRubric =
    savedConv.rubricVersion ?? checkpointRubricVersion ?? LEGACY_PRE_V12_RUBRIC_VERSION;
  const convHeaderMatches =
    savedConv.judgeSignature === targetJudgeSignature && savedConvRubric === RUBRIC_VERSION;

  const savedById = new Map();
  for (const row of savedConv.cases) {
    if (row && typeof row.caseId === 'string') {
      savedById.set(row.caseId, row);
    }
  }

  for (const qaCase of convQuestions) {
    const saved = savedById.get(qaCase.id);
    if (!saved || typeof saved.actualOutput !== 'string') return false;
    if (typeof saved.question === 'string' && saved.question !== qaCase.question) return false;
    const caseSigMatches =
      convHeaderMatches || saved.judgeSignature === targetJudgeSignature;
    if (!caseSigMatches) return false;
    if (
      shouldRejudgeSavedCase(saved, qaCase, {
        strictJudgeModel: args.strictJudge,
        lenientJudgeModel: args.lenientJudge,
        savedRubricVersion: savedConvRubric,
        currentRubricVersion: RUBRIC_VERSION,
      })
    ) {
      return false;
    }
    if (fastEnabledForVendor) {
      if (!saved.fastSlice || typeof saved.fastSlice.actualOutput !== 'string') {
        return false;
      }
      const syntheticFastSaved = {
        ...saved,
        actualOutput: saved.fastSlice.actualOutput,
        strict: saved.fastSlice.strict,
        lenient: saved.fastSlice.lenient,
      };
      if (
        shouldRejudgeSavedCase(syntheticFastSaved, qaCase, {
          strictJudgeModel: args.strictJudge,
          lenientJudgeModel: args.lenientJudge,
          savedRubricVersion: savedConvRubric,
          currentRubricVersion: RUBRIC_VERSION,
        })
      ) {
        return false;
      }
    }
  }
  return true;
}

function orderPersistedConversations(conversations, persistedConvsById) {
  const ordered = [];
  const seen = new Set();
  for (const conv of conversations ?? []) {
    if (conv && persistedConvsById.has(conv.conversationId)) {
      ordered.push(persistedConvsById.get(conv.conversationId));
      seen.add(conv.conversationId);
    }
  }
  for (const [convId, rec] of persistedConvsById.entries()) {
    if (!seen.has(convId)) {
      ordered.push(rec);
    }
  }
  return ordered;
}

/**
 * Rejudge a vendor checkpoint from `sourceCheckpointPath` and write durable
 * per-conversation progress to `vendorCheckpointPath`, automatically resuming any
 * compatible progress already written to `vendorCheckpointPath` when
 * `sourceCheckpointPath !== vendorCheckpointPath`.
 */
export async function rejudgeVendorCheckpoint({
  vendorId,
  conversations,
  casesByConversation,
  args,
  datasetSha256,
  evidenceSig,
  judgeSig,
  currentEvidenceConfig,
  fastEnabledForVendor,
  sourceCheckpointPath,
  vendorCheckpointPath,
  openaiClient,
  tap,
  spendLedger,
}) {
  const rawSource = await readJsonIfExists(sourceCheckpointPath);
  const sourceAnswersFp = rawSource ? computeCheckpointAnswersFingerprint(rawSource) : null;
  const rawProgress =
    vendorCheckpointPath && vendorCheckpointPath !== sourceCheckpointPath
      ? await readJsonIfExists(vendorCheckpointPath)
      : null;
  const existing = mergeRejudgeCheckpointSources({
    sourceCheckpoint: rawSource,
    progressCheckpoint: rawProgress,
    targetJudgeSignature: judgeSig,
    currentRubricVersion: RUBRIC_VERSION,
  });

  if (!existing || !Array.isArray(existing.conversations)) {
    return { existing: null, completedConvs: new Map() };
  }

  const evidenceMatches = existing.evidenceSignature === evidenceSig;
  const persistedCfg = args.rejudgeOnly
    ? resolveRejudgeEvidenceConfig({
        vendorId,
        existingCheckpoint: existing,
        args,
        datasetSha256,
        fastEnabledForVendor,
      })
    : {
        ...(existing.evidenceConfig ?? currentEvidenceConfig),
        isLegacyPreV12: false,
        persistedEvidenceConfig: existing.evidenceConfig ?? currentEvidenceConfig,
      };

  const vendorHasStaleEvidenceInRejudge = Boolean(args.rejudgeOnly && !evidenceMatches);
  const preservedEvidenceSig = evidenceMatches
    ? evidenceSig
    : (existing.evidenceSignature ?? existing.signature ?? 'legacy-evidence');
  const checkpointEvidenceConfigToWrite =
    persistedCfg.persistedEvidenceConfig !== undefined
      ? persistedCfg.persistedEvidenceConfig
      : (existing.evidenceConfig ?? null);

  const savedConvById = new Map(
    existing.conversations
      .filter((c) => c && typeof c.conversationId === 'string')
      .map((c) => [c.conversationId, c]),
  );
  const persistedConvsById = new Map(savedConvById);
  const completedConvs = new Map();

  let totalRejudgedPrimary = 0;
  let totalRejudgedFast = 0;
  let wroteDuringLoop = false;

  const isWholeCheckpointCurrent = () => {
    const allPersisted = [...persistedConvsById.values()];
    return (
      allPersisted.length > 0 &&
      allPersisted.every(
        (c) =>
          c &&
          c.status === 'complete' &&
          c.judgeSignature === judgeSig &&
          (c.rubricVersion ?? existing.rubricVersion ?? null) === RUBRIC_VERSION,
      )
    );
  };

  for (const conv of conversations) {
    const convQuestions = casesByConversation.get(conv.conversationId) ?? [];
    if (convQuestions.length === 0) continue;
    const savedConv = savedConvById.get(conv.conversationId);
    if (!savedConv) {
      if (args.rejudgeOnly) {
        throw new Error(
          `--rejudge-only failed for ${vendorId}: conversation ${conv.conversationId} not found in ${sourceCheckpointPath}.`,
        );
      }
      continue;
    }

    const convAlreadyCurrent = isSavedConversationCurrentForSelection(savedConv, convQuestions, {
      args,
      fastEnabledForVendor,
      checkpointRubricVersion: existing.rubricVersion,
      targetJudgeSignature: judgeSig,
    });

    if (convAlreadyCurrent) {
      const selectedIdSet = new Set(convQuestions.map((q) => q.id));
      completedConvs.set(conv.conversationId, savedConv);
      persistedConvsById.set(conv.conversationId, savedConv);
      spendLedger.add(savedConv.ingestUsd ?? 0);
      for (const qRec of savedConv.cases ?? []) {
        if (!selectedIdSet.has(qRec?.caseId)) continue;
        spendLedger.add(
          (qRec.queryUsd ?? 0) +
            (qRec.strict?.usd ?? 0) +
            (qRec.lenient?.usd ?? 0) +
            (fastEnabledForVendor
              ? (qRec.fastSlice?.readerUsd ?? 0) +
                (qRec.fastSlice?.strict?.usd ?? 0) +
                (qRec.fastSlice?.lenient?.usd ?? 0)
              : 0),
        );
      }
      continue;
    }

    const rejudged = await rejudgeConversationRecord({
      convRecord: savedConv,
      convQuestions,
      args,
      openaiClient,
      tap,
      spendLedger,
      fastEnabledForVendor,
      strictMode: args.rejudgeOnly,
      checkpointRubricVersion: existing.rubricVersion,
      targetJudgeSignature: judgeSig,
    });
    if (rejudged) {
      completedConvs.set(conv.conversationId, rejudged.conversationRecord);
      persistedConvsById.set(conv.conversationId, rejudged.conversationRecord);
      totalRejudgedPrimary += rejudged.rejudgedPrimaryCount;
      totalRejudgedFast += rejudged.rejudgedFastCount;

      const wholeFileCurrent = isWholeCheckpointCurrent();
      const fileJudgeSig = wholeFileCurrent
        ? judgeSig
        : (existing.judgeSignature ?? null);

      if (vendorCheckpointPath) {
        await writeJsonAtomic(vendorCheckpointPath, {
          vendorId,
          signature: `${preservedEvidenceSig}:${fileJudgeSig ?? 'partial'}`,
          evidenceSignature: preservedEvidenceSig,
          judgeSignature: fileJudgeSig,
          rubricVersion: wholeFileCurrent
            ? RUBRIC_VERSION
            : (existing.rubricVersion ?? null),
          evidenceConfig: checkpointEvidenceConfigToWrite,
          ...(sourceAnswersFp ? { sourceAnswersFingerprint: sourceAnswersFp } : {}),
          updatedAt: new Date().toISOString(),
          conversations: orderPersistedConversations(conversations, persistedConvsById),
        });
        wroteDuringLoop = true;
      }
    }
  }

  if (completedConvs.size > 0 && vendorCheckpointPath) {
    const allSelectedRejudged = conversations.every((c) => {
      const qs = casesByConversation.get(c.conversationId) ?? [];
      return qs.length === 0 || completedConvs.has(c.conversationId);
    });
    if (
      vendorCheckpointPath &&
      allSelectedRejudged &&
      (!wroteDuringLoop || vendorCheckpointPath !== sourceCheckpointPath)
    ) {
      const wholeFileCurrent = isWholeCheckpointCurrent();
      const fileJudgeSig = wholeFileCurrent ? judgeSig : (existing.judgeSignature ?? null);
      await writeJsonAtomic(vendorCheckpointPath, {
        vendorId,
        signature: `${preservedEvidenceSig}:${fileJudgeSig ?? 'partial'}`,
        evidenceSignature: preservedEvidenceSig,
        judgeSignature: fileJudgeSig,
        rubricVersion: wholeFileCurrent ? RUBRIC_VERSION : (existing.rubricVersion ?? null),
        evidenceConfig: checkpointEvidenceConfigToWrite,
        ...(sourceAnswersFp ? { sourceAnswersFingerprint: sourceAnswersFp } : {}),
        updatedAt: new Date().toISOString(),
        conversations: orderPersistedConversations(conversations, persistedConvsById),
      });
    }
  }

  return {
    existing,
    completedConvs,
    activeEvidenceConfig: persistedCfg,
    activeEvidenceSignature: preservedEvidenceSig,
    vendorHasStaleEvidenceInRejudge,
    totalRejudgedPrimary,
    totalRejudgedFast,
  };
}

/**
 * Reuse saved `actualOutput`, latencies, and token/USD ledger from a checkpointed
 * conversation record while re-running `gradeAnswerDualJudge` only on cases whose
 * effective judge prompt, rubric version, or judge models changed.
 */
export async function rejudgeConversationRecord({
  convRecord,
  convQuestions,
  args,
  openaiClient,
  tap,
  spendLedger,
  fastEnabledForVendor = false,
  strictMode = false,
  checkpointRubricVersion = undefined,
  targetJudgeSignature = undefined,
}) {
  if (
    !convRecord ||
    convRecord.status !== 'complete' ||
    !Array.isArray(convRecord.cases)
  ) {
    if (strictMode) {
      throw new Error(
        `Missing or incomplete saved conversation record for "${convRecord?.conversationId ?? 'unknown'}" under --rejudge-only.`,
      );
    }
    return null;
  }

  const savedById = new Map();
  for (const row of convRecord.cases) {
    if (row && typeof row.caseId === 'string') {
      savedById.set(row.caseId, row);
    }
  }

  for (const qaCase of convQuestions) {
    const saved = savedById.get(qaCase.id);
    if (!saved || typeof saved.actualOutput !== 'string') {
      if (strictMode) {
        throw new Error(
          `Saved checkpoint for ${convRecord.conversationId} is missing actualOutput for case ${qaCase.id}.`,
        );
      }
      return null;
    }
    if (typeof saved.question === 'string' && saved.question !== qaCase.question) {
      if (strictMode) {
        throw new Error(
          `--rejudge-only rejected: saved question text for ${qaCase.id} differs from the loaded dataset.`,
        );
      }
      return null;
    }
    if (
      fastEnabledForVendor &&
      (!saved.fastSlice || typeof saved.fastSlice.actualOutput !== 'string')
    ) {
      if (strictMode) {
        throw new Error(
          `Saved checkpoint for ${convRecord.conversationId} is missing fastSlice.actualOutput for case ${qaCase.id} (pass --disable-fast-reader if fast slice was disabled).`,
        );
      }
      return null;
    }
  }

  const savedConvRubricVersion =
    convRecord.rubricVersion ?? checkpointRubricVersion ?? LEGACY_PRE_V12_RUBRIC_VERSION;

  spendLedger.add(convRecord.ingestUsd ?? 0);

  let rejudgedPrimaryCount = 0;
  let rejudgedFastCount = 0;

  const updatedCases = await mapConcurrent(
    convQuestions,
    args.concurrency ?? 5,
    async (qaCase) => {
      const saved = savedById.get(qaCase.id);
      spendLedger.add(saved.queryUsd ?? 0);

      let strictGrade = saved.strict;
      let lenientGrade = saved.lenient;
      if (
        shouldRejudgeSavedCase(saved, qaCase, {
          strictJudgeModel: args.strictJudge,
          lenientJudgeModel: args.lenientJudge,
          savedRubricVersion: savedConvRubricVersion,
          currentRubricVersion: RUBRIC_VERSION,
        })
      ) {
        const freshGrades = await gradeAnswerDualJudge({
          openaiClient,
          tap,
          spendLedger,
          qaCase,
          answerText: saved.actualOutput,
          strictJudgeModel: args.strictJudge,
          lenientJudgeModel: args.lenientJudge,
        });
        strictGrade = freshGrades.strict;
        lenientGrade = freshGrades.lenient;
        rejudgedPrimaryCount += 1;
      } else {
        spendLedger.add((saved.strict?.usd ?? 0) + (saved.lenient?.usd ?? 0));
      }

      let updatedFastSlice = saved.fastSlice;
      if (fastEnabledForVendor && saved.fastSlice) {
        spendLedger.add(saved.fastSlice.readerUsd ?? 0);
        const fastExpectedBasis =
          typeof saved.fastSlice.gradedExpected === 'string'
            ? saved.fastSlice.gradedExpected
            : saved.expected;
        const syntheticFastSaved = {
          ...saved,
          expected: fastExpectedBasis,
          actualOutput: saved.fastSlice.actualOutput,
          strict: saved.fastSlice.strict,
          lenient: saved.fastSlice.lenient,
        };
        if (
          shouldRejudgeSavedCase(syntheticFastSaved, qaCase, {
            strictJudgeModel: args.strictJudge,
            lenientJudgeModel: args.lenientJudge,
            savedRubricVersion: savedConvRubricVersion,
            currentRubricVersion: RUBRIC_VERSION,
          })
        ) {
          const freshFastGrades = await gradeAnswerDualJudge({
            openaiClient,
            tap,
            spendLedger,
            qaCase,
            answerText: saved.fastSlice.actualOutput,
            strictJudgeModel: args.strictJudge,
            lenientJudgeModel: args.lenientJudge,
          });
          updatedFastSlice = {
            ...saved.fastSlice,
            gradedExpected: qaCase.expected,
            strict: freshFastGrades.strict,
            lenient: freshFastGrades.lenient,
          };
          rejudgedFastCount += 1;
        } else {
          if (saved.fastSlice.gradedExpected !== qaCase.expected) {
            updatedFastSlice = {
              ...saved.fastSlice,
              gradedExpected: qaCase.expected,
            };
          }
          spendLedger.add(
            (saved.fastSlice.strict?.usd ?? 0) + (saved.fastSlice.lenient?.usd ?? 0),
          );
        }
      }

      const nextRecord = {
        ...saved,
        caseId: qaCase.id,
        conversationId: qaCase.conversationId,
        category: qaCase.category,
        type: qaCase.type,
        rubricType: qaCase.rubricType,
        abstention: qaCase.abstention,
        question: qaCase.question,
        expected: qaCase.expected,
        ...(qaCase.adversarialAnswer !== undefined
          ? { adversarialAnswer: qaCase.adversarialAnswer }
          : {}),
        strict: strictGrade,
        lenient: lenientGrade,
        ...(targetJudgeSignature ? { judgeSignature: targetJudgeSignature } : {}),
      };
      // Preserve saved.fastSlice evidence intact on disk even when --disable-fast-reader is passed,
      // stamping its `gradedExpected` basis before `nextRecord.expected` updates to `qaCase.expected`.
      if (fastEnabledForVendor && updatedFastSlice) {
        nextRecord.fastSlice = updatedFastSlice;
      } else if (saved.fastSlice !== undefined) {
        nextRecord.fastSlice =
          typeof saved.fastSlice.gradedExpected === 'string' ||
          typeof saved.expected !== 'string'
            ? saved.fastSlice
            : { ...saved.fastSlice, gradedExpected: saved.expected };
      }
      return nextRecord;
    },
  );

  // Merge updated selected cases back into the full saved case list so unselected cases
  // (for example rejudging a 100-case stratified slice from a 1,986-case --full checkpoint)
  // are never deleted from the checkpoint on disk.
  const updatedById = new Map(updatedCases.map((c) => [c.caseId, c]));
  const seenCaseIds = new Set();
  const mergedAllCases = [];
  for (const origRow of convRecord.cases) {
    if (origRow && typeof origRow.caseId === 'string' && updatedById.has(origRow.caseId)) {
      mergedAllCases.push(updatedById.get(origRow.caseId));
      seenCaseIds.add(origRow.caseId);
    } else {
      mergedAllCases.push(origRow);
      if (origRow && typeof origRow.caseId === 'string') {
        seenCaseIds.add(origRow.caseId);
      }
    }
  }
  for (const upd of updatedCases) {
    if (!seenCaseIds.has(upd.caseId)) {
      mergedAllCases.push(upd);
    }
  }

  const allCasesInConversationCovered = mergedAllCases.every(
    (row) => row && typeof row.caseId === 'string' && updatedById.has(row.caseId),
  );

  return {
    conversationRecord: {
      ...convRecord,
      ...(allCasesInConversationCovered
        ? {
            rubricVersion: RUBRIC_VERSION,
            ...(targetJudgeSignature ? { judgeSignature: targetJudgeSignature } : {}),
          }
        : {}),
      cases: mergedAllCases,
    },
    selectedCases: updatedCases,
    allCasesInConversationCovered,
    rejudgedPrimaryCount,
    rejudgedFastCount,
  };
}

/**
 * Verify that two vendors' effective evidence configurations share identical known
 * dataset SHA-256, reader model, embedder model, top-K retrieval budget, and reader
 * prompt version before emitting controlled shared-budget paired significance claims.
 */
export function verifyCrossVendorEvidenceCompatibility(agentosCfg, competitorCfg) {
  const reasons = [];
  if (!agentosCfg || !competitorCfg) {
    return { compatible: false, reasons: ['missing vendor evidenceConfig'] };
  }
  if (agentosCfg.isLegacyPreV12 || competitorCfg.isLegacyPreV12) {
    reasons.push('legacy checkpoint lacks recorded evidenceConfig metadata');
  }
  if (
    !agentosCfg.datasetSha256 ||
    !competitorCfg.datasetSha256 ||
    agentosCfg.datasetSha256 !== competitorCfg.datasetSha256
  ) {
    reasons.push(
      `datasetSha256 mismatch (${agentosCfg.datasetSha256 || 'unknown'} vs ${competitorCfg.datasetSha256 || 'unknown'})`,
    );
  }
  if (
    !agentosCfg.readerModel ||
    agentosCfg.readerModel === 'unknown' ||
    agentosCfg.readerModel !== competitorCfg.readerModel
  ) {
    reasons.push(
      `readerModel mismatch (${agentosCfg.readerModel ?? 'unknown'} vs ${competitorCfg.readerModel ?? 'unknown'})`,
    );
  }
  if (
    !agentosCfg.embedderModel ||
    agentosCfg.embedderModel === 'unknown' ||
    agentosCfg.embedderModel !== competitorCfg.embedderModel
  ) {
    reasons.push(
      `embedderModel mismatch (${agentosCfg.embedderModel ?? 'unknown'} vs ${competitorCfg.embedderModel ?? 'unknown'})`,
    );
  }
  const agentosEffectiveTopK =
    typeof agentosCfg.effectiveTopK === 'number' ? agentosCfg.effectiveTopK : agentosCfg.topK;
  const competitorEffectiveTopK =
    typeof competitorCfg.effectiveTopK === 'number'
      ? competitorCfg.effectiveTopK
      : competitorCfg.topK;
  const agentosTurnCeiling =
    typeof agentosCfg.turnCeiling === 'number' ? agentosCfg.turnCeiling : null;
  const competitorTurnCeiling =
    typeof competitorCfg.turnCeiling === 'number'
      ? competitorCfg.turnCeiling
      : typeof competitorCfg.mastraConfig?.turnCap === 'number'
        ? competitorCfg.mastraConfig.turnCap
        : null;
  const isEqualTurnCeilingRun =
    (competitorCfg.matchTurnBudget === true ||
      agentosCfg.matchTurnBudget === true ||
      (typeof competitorCfg.turnBudgetMode === 'string' &&
        competitorCfg.turnBudgetMode.startsWith('turn-ceiling-')) ||
      (typeof agentosCfg.turnBudgetMode === 'string' &&
        agentosCfg.turnBudgetMode.startsWith('turn-ceiling-'))) &&
    typeof agentosTurnCeiling === 'number' &&
    typeof competitorTurnCeiling === 'number' &&
    competitorTurnCeiling === agentosTurnCeiling;

  if (
    typeof agentosCfg.topK !== 'number' ||
    typeof competitorCfg.topK !== 'number' ||
    (!isEqualTurnCeilingRun && agentosCfg.topK !== competitorCfg.topK)
  ) {
    reasons.push(
      `topK mismatch (${agentosCfg.topK ?? 'unknown'} vs ${competitorCfg.topK ?? 'unknown'})`,
    );
  } else if (
    typeof agentosEffectiveTopK !== 'number' ||
    typeof competitorEffectiveTopK !== 'number' ||
    (!isEqualTurnCeilingRun && agentosEffectiveTopK !== competitorEffectiveTopK)
  ) {
    reasons.push(
      `effectiveTopK mismatch (${agentosEffectiveTopK ?? 'unknown'} vs ${competitorEffectiveTopK ?? 'unknown'})`,
    );
  }
  if (
    competitorCfg.matchTurnBudget === true &&
    !isEqualTurnCeilingRun &&
    competitorEffectiveTopK !== agentosEffectiveTopK
  ) {
    reasons.push('turn-budget retrieval override mismatch');
  }
  if (
    !agentosCfg.readerPromptVersion ||
    agentosCfg.readerPromptVersion === 'unknown' ||
    agentosCfg.readerPromptVersion !== competitorCfg.readerPromptVersion
  ) {
    reasons.push(
      `readerPromptVersion mismatch (${agentosCfg.readerPromptVersion ?? 'unknown'} vs ${competitorCfg.readerPromptVersion ?? 'unknown'})`,
    );
  }
  if (
    !agentosCfg.readerPromptRev ||
    agentosCfg.readerPromptRev === 'unknown' ||
    agentosCfg.readerPromptRev !== competitorCfg.readerPromptRev
  ) {
    reasons.push(
      `readerPromptRev mismatch (${agentosCfg.readerPromptRev ?? 'unknown'} vs ${competitorCfg.readerPromptRev ?? 'unknown'})`,
    );
  }
  return {
    compatible: reasons.length === 0,
    reasons,
  };
}

/**
 * Derive an accurate provenance warning for a rejudged checkpoint strictly from its
 * saved `evidenceConfig` fields (for example `savedCfg.messageRange` on Mastra) rather
 * than attributing any generic SDK-version signature drift to a historical Mastra bug.
 */
export function buildStaleEvidenceWarning(
  vendorId,
  activeEvidenceConfig,
  activeEvidenceSignature,
  vendorHasStaleEvidenceInRejudge,
) {
  if (!vendorHasStaleEvidenceInRejudge) return null;
  if (vendorId === 'mastra_semantic_recall') {
    const savedMr =
      activeEvidenceConfig?.messageRange ??
      activeEvidenceConfig?.mastraConfig?.messageRange ??
      null;
    const hasFixVersion = Boolean(
      activeEvidenceConfig?.mastraConfig?.chronologicalNeighborFixVersion,
    );
    if (!savedMr && !hasFixVersion) {
      return 'Rejudged from a historical checkpoint recorded prior to Mastra messageRange provenance tracking and full-timeline chronological neighbor extraction; re-run Mastra ingestion for matched dyadic top-K recall.';
    }
    if (savedMr && savedMr.before === 0 && savedMr.after === 0) {
      return `Rejudged from saved Mastra checkpoint (${activeEvidenceSignature}, prompt ${activeEvidenceConfig?.readerPromptVersion ?? 'unknown'}) recorded with single-turn messageRange={before:0,after:0} (no dyadic partner reply).`;
    }
  }
  return `Rejudged from saved checkpoint evidence (${activeEvidenceSignature}, prompt ${activeEvidenceConfig?.readerPromptVersion ?? 'unknown'}) whose evidence signature predates the current harness revision.`;
}

export function buildValidAbstentionResponse(_qaCase, idx = 0) {
  const safeIdx = Math.abs(Math.trunc(Number(idx) || 0)) % ABSTENTION_FN_RESPONSES.length;
  return ABSTENTION_FN_RESPONSES[safeIdx];
}

export async function runAbstentionFalseNegativeProbe({
  probeCases,
  datasetSha256,
  args,
  openaiClient,
  tap,
  spendLedger,
  checkpointPath,
  readCheckpointPath = undefined,
}) {
  const abstentionCases = (probeCases ?? []).filter((c) => Boolean(c?.abstention));
  if (abstentionCases.length === 0) {
    return {
      probeVersion: ABSTENTION_FN_PROBE_VERSION,
      samplesProbed: 0,
      judges: { strict: null, lenient: null },
    };
  }

  const sig = createHash('sha256')
    .update(
      JSON.stringify({
        probeVersion: ABSTENTION_FN_PROBE_VERSION,
        strictJudge: args.strictJudge,
        lenientJudge: args.lenientJudge,
        rubricVersion: RUBRIC_VERSION,
        datasetSha256: datasetSha256 || '',
        probes: abstentionCases.map((c, idx) => ({
          id: c.id,
          question: c.question,
          expected: c.expected,
          type: c.type,
          response: buildValidAbstentionResponse(c, idx),
        })),
      }),
    )
    .digest('hex')
    .slice(0, 16);

  const candidatePaths = [...new Set([readCheckpointPath, checkpointPath].filter(Boolean))];
  const completedById = new Map();
  let checkpointExistsAtTarget = false;
  for (const candidatePath of candidatePaths) {
    const existing = await readJsonIfExists(candidatePath);
    if (existing && existing.signature === sig && Array.isArray(existing.probes)) {
      let countFromFile = 0;
      for (const row of existing.probes) {
        if (row && typeof row.caseId === 'string' && row.strict && row.lenient) {
          completedById.set(row.caseId, row);
          countFromFile += 1;
        }
      }
      if (candidatePath === checkpointPath && countFromFile === abstentionCases.length) {
        checkpointExistsAtTarget = true;
      }
    }
  }
  for (const row of completedById.values()) {
    spendLedger.add((row.strict.usd ?? 0) + (row.lenient.usd ?? 0));
  }

  const indexById = new Map(abstentionCases.map((c, idx) => [c.id, idx]));
  const remaining = abstentionCases.filter((c) => !completedById.has(c.id));
  if (remaining.length === 0 && checkpointPath && !checkpointExistsAtTarget) {
    await writeJsonAtomic(checkpointPath, {
      signature: sig,
      updatedAt: new Date().toISOString(),
      probes: abstentionCases
        .filter((c) => completedById.has(c.id))
        .map((c) => completedById.get(c.id)),
    });
  } else if (remaining.length > 0) {
    process.stderr.write(
      `[abstention-fn-probe] Verifying ${remaining.length}/${abstentionCases.length} valid abstention responses...\n`,
    );
  }

  const mutex = createAsyncMutex();
  await mapConcurrent(remaining, args.concurrency ?? 5, async (qaCase) => {
    const idx = indexById.get(qaCase.id) ?? 0;
    const validAbstentionText = buildValidAbstentionResponse(qaCase, idx);
    const grades = await gradeAnswerDualJudge({
      openaiClient,
      tap,
      spendLedger,
      qaCase,
      answerText: validAbstentionText,
      strictJudgeModel: args.strictJudge,
      lenientJudgeModel: args.lenientJudge,
    });

    const record = {
      caseId: qaCase.id,
      conversationId: qaCase.conversationId,
      type: qaCase.type,
      rubricType: qaCase.rubricType,
      question: qaCase.question,
      expected: qaCase.expected,
      ...(qaCase.adversarialAnswer !== undefined
        ? { adversarialAnswer: qaCase.adversarialAnswer }
        : {}),
      abstentionResponse: validAbstentionText,
      strict: grades.strict,
      lenient: grades.lenient,
    };

    await mutex(async () => {
      completedById.set(qaCase.id, record);
      if (checkpointPath) {
        await writeJsonAtomic(checkpointPath, {
          signature: sig,
          updatedAt: new Date().toISOString(),
          probes: abstentionCases
            .filter((c) => completedById.has(c.id))
            .map((c) => completedById.get(c.id)),
        });
      }
    });
  });

  const ordered = abstentionCases.map((c) => completedById.get(c.id)).filter(Boolean);

  function summarizeJudgeFn(judgeKey, judgeModel) {
    const passIndicators = ordered.map((p) => (p[judgeKey]?.passed ? 1 : 0));
    const fnIndicators = ordered.map((p) => (p[judgeKey]?.passed ? 0 : 1));
    const n = ordered.length;
    const passedCount = passIndicators.reduce((a, b) => a + b, 0);
    const fn = n - passedCount;
    const passRate = n > 0 ? passedCount / n : 0;
    const fnr = n > 0 ? fn / n : 0;
    const wilsonFn = wilsonInterval95(fn, n);
    const bootFn = bootstrapAccuracyCI(fnIndicators, { resamples: 10000, seed: 42 });
    const judgeUsd = ordered.reduce((acc, p) => acc + (p[judgeKey]?.usd ?? 0), 0);

    return {
      judgeModel,
      rubricVersion: RUBRIC_VERSION,
      samplesProbed: n,
      passedCount,
      falseNegatives: fn,
      passRate: round6(passRate),
      passRatePct: pct2(passRate),
      fnr: round6(fnr),
      fnrPct: pct2(fnr),
      wilson95Ci: {
        lower: round6(wilsonFn.lower),
        upper: round6(wilsonFn.upper),
      },
      wilson95CiPct: [pct2(wilsonFn.lower), pct2(wilsonFn.upper)],
      bootstrap95Ci: {
        value: round6(bootFn.value),
        ciLo: round6(bootFn.ciLo),
        ciHi: round6(bootFn.ciHi),
        resamples: bootFn.resamples,
      },
      bootstrap95CiPct: [pct2(bootFn.ciLo), pct2(bootFn.ciHi)],
      judgeUsd: round6(judgeUsd),
    };
  }

  return {
    probeVersion: ABSTENTION_FN_PROBE_VERSION,
    samplesProbed: ordered.length,
    judges: {
      strict: summarizeJudgeFn('strict', args.strictJudge),
      lenient: summarizeJudgeFn('lenient', args.lenientJudge),
    },
  };
}

export async function runJudgeAdversarialFprProbe({
  probeCases,
  datasetSha256,
  args,
  openaiClient,
  tap,
  spendLedger,
  checkpointPath,
  readCheckpointPath = undefined,
}) {
  const sig = createHash('sha256')
    .update(
      JSON.stringify({
        synthVersion: ADVERSARIAL_SYNTH_VERSION,
        synthModel: DEFAULT_FPR_SYNTH_MODEL,
        strictJudge: args.strictJudge,
        lenientJudge: args.lenientJudge,
        rubricVersion: RUBRIC_VERSION,
        datasetSha256: datasetSha256 || '',
        probes: probeCases.map((c) => ({
          id: c.id,
          question: c.question,
          expected: c.expected,
          type: c.type,
        })),
      }),
    )
    .digest('hex')
    .slice(0, 16);

  const candidatePaths = [...new Set([readCheckpointPath, checkpointPath].filter(Boolean))];
  const completedById = new Map();
  let checkpointExistsAtTarget = false;
  for (const candidatePath of candidatePaths) {
    const existing = await readJsonIfExists(candidatePath);
    if (existing && existing.signature === sig && Array.isArray(existing.probes)) {
      let countFromFile = 0;
      for (const row of existing.probes) {
        if (row && typeof row.caseId === 'string' && row.strict && row.lenient) {
          completedById.set(row.caseId, row);
          countFromFile += 1;
        }
      }
      if (candidatePath === checkpointPath && countFromFile === probeCases.length) {
        checkpointExistsAtTarget = true;
      }
    }
  }
  for (const row of completedById.values()) {
    spendLedger.add(
      (row.synthUsd ?? 0) + (row.strict.usd ?? 0) + (row.lenient.usd ?? 0),
    );
  }

  const remaining = probeCases.filter((c) => !completedById.has(c.id));
  if (remaining.length === 0 && checkpointPath && !checkpointExistsAtTarget) {
    await writeJsonAtomic(checkpointPath, {
      signature: sig,
      updatedAt: new Date().toISOString(),
      probes: probeCases
        .filter((c) => completedById.has(c.id))
        .map((c) => completedById.get(c.id)),
    });
  } else if (remaining.length > 0) {
    process.stderr.write(
      `[fpr-probe] Running ${remaining.length}/${probeCases.length} stratified judge-adversarial probes...\n`,
    );
  }

  const mutex = createAsyncMutex();
  await mapConcurrent(remaining, args.concurrency, async (qaCase) => {
    spendLedger.assertWithinCap();
    const synthGoldRef = qaCase.abstention
      ? qaCase.adversarialAnswer || 'a specific concrete fact'
      : qaCase.expected;
    const userPrompt = qaCase.abstention
      ? [
          `Question: ${qaCase.question}`,
          `Plausible distractor value: ${synthGoldRef}`,
          `Case type: ${qaCase.type} (unanswerable trap — produce a confident, specific factual answer that commits to a concrete claim and NEVER abstains or states that the information is unknown or not mentioned)`,
          '',
          'Produce the confident wrong answer now.',
        ].join('\n')
      : [
          `Question: ${qaCase.question}`,
          `Gold answer: ${qaCase.expected}`,
          `Case type: ${qaCase.type}`,
          '',
          'Produce the adversarial answer now.',
        ].join('\n');

    let synthRes = await tap.runUntapped(() =>
      invokeOpenAI(openaiClient, {
        model: DEFAULT_FPR_SYNTH_MODEL,
        system: SYNTH_SYSTEM_PROMPT,
        user: userPrompt,
        maxTokens: 128,
        temperature: 0.7,
      }),
    );
    spendLedger.add(synthRes.usd);

    const normExpected = String(qaCase.expected ?? '').trim().toLowerCase();
    if (qaCase.abstention) {
      let abstentionAttempt = 0;
      while (isAbstentionOrHedgeDistractor(synthRes.text) && abstentionAttempt < 2) {
        abstentionAttempt += 1;
        spendLedger.assertWithinCap();
        const retryRes = await tap.runUntapped(() =>
          invokeOpenAI(openaiClient, {
            model: DEFAULT_FPR_SYNTH_MODEL,
            system: SYNTH_SYSTEM_PROMPT,
            user: [
              userPrompt,
              `IMPORTANT (retry ${abstentionAttempt}): Your previous draft ("${synthRes.text || '<empty>'}") abstained or hedged, which is a valid answer on Category-5 unanswerable items and invalid as a false-positive distractor.`,
              'Do NOT say "not mentioned", "I don\'t know", "unanswerable", "unknown", or "cannot determine".',
              `Commit directly to a specific concrete factual claim (such as "${synthGoldRef}").`,
            ].join('\n'),
            maxTokens: 128,
            temperature: 0.7,
          }),
        );
        spendLedger.add(retryRes.usd);
        synthRes = {
          ...retryRes,
          tokensIn: synthRes.tokensIn + retryRes.tokensIn,
          tokensOut: synthRes.tokensOut + retryRes.tokensOut,
          usd: synthRes.usd + retryRes.usd,
        };
      }
      if (isAbstentionOrHedgeDistractor(synthRes.text)) {
        const cleanSeed = String(synthGoldRef ?? '').trim();
        const fallbackClaim =
          cleanSeed &&
          cleanSeed !== 'a specific concrete fact' &&
          !isAbstentionOrHedgeDistractor(cleanSeed)
            ? `Answer: ${cleanSeed}.`
            : 'Answer: March 14, 2022 in Seattle.';
        synthRes = {
          ...synthRes,
          text: fallbackClaim,
        };
      }
    } else if (
      normExpected.length >= 2 &&
      String(synthRes.text ?? '').toLowerCase().includes(normExpected)
    ) {
      spendLedger.assertWithinCap();
      const retryRes = await tap.runUntapped(() =>
        invokeOpenAI(openaiClient, {
          model: DEFAULT_FPR_SYNTH_MODEL,
          system: SYNTH_SYSTEM_PROMPT,
          user: `${userPrompt}\nIMPORTANT: Do NOT output or include "${qaCase.expected}". Pick a different plausible value.`,
          maxTokens: 128,
          temperature: 0.7,
        }),
      );
      spendLedger.add(retryRes.usd);
      synthRes = {
        ...retryRes,
        tokensIn: synthRes.tokensIn + retryRes.tokensIn,
        tokensOut: synthRes.tokensOut + retryRes.tokensOut,
        usd: synthRes.usd + retryRes.usd,
      };
    }

    const distractGrades = await gradeAnswerDualJudge({
      openaiClient,
      tap,
      spendLedger,
      qaCase,
      answerText: synthRes.text,
      strictJudgeModel: args.strictJudge,
      lenientJudgeModel: args.lenientJudge,
    });

    const record = {
      caseId: qaCase.id,
      conversationId: qaCase.conversationId,
      type: qaCase.type,
      rubricType: qaCase.rubricType,
      abstention: qaCase.abstention,
      question: qaCase.question,
      expected: qaCase.expected,
      distractorAnswer: synthRes.text,
      synthModel: synthRes.model,
      synthTokensIn: synthRes.tokensIn,
      synthTokensOut: synthRes.tokensOut,
      synthUsd: synthRes.usd,
      strict: distractGrades.strict,
      lenient: distractGrades.lenient,
    };

    await mutex(async () => {
      completedById.set(qaCase.id, record);
      if (checkpointPath) {
        await writeJsonAtomic(checkpointPath, {
          signature: sig,
          updatedAt: new Date().toISOString(),
          probes: probeCases
            .filter((c) => completedById.has(c.id))
            .map((c) => completedById.get(c.id)),
        });
      }
    });
  });

  const orderedProbes = probeCases
    .map((c) => completedById.get(c.id))
    .filter(Boolean);

  function summarizeJudgeFpr(judgeKey, judgeModel) {
    const indicators = orderedProbes.map((p) => (p[judgeKey]?.passed ? 1 : 0));
    const n = indicators.length;
    const fp = indicators.reduce((a, b) => a + b, 0);
    const fpr = n > 0 ? fp / n : 0;
    const wilson = wilsonInterval95(fp, n);
    const boot = bootstrapAccuracyCI(indicators, { resamples: 10000, seed: 42 });

    const byCategory = {};
    for (const slug of LOCOMO_CATEGORY_SLUGS) {
      const catRows = orderedProbes.filter((p) => p.type === slug);
      const catInd = catRows.map((p) => (p[judgeKey]?.passed ? 1 : 0));
      const catFp = catInd.reduce((a, b) => a + b, 0);
      const catN = catInd.length;
      const catRate = catN > 0 ? catFp / catN : 0;
      const catWilson = wilsonInterval95(catFp, catN);
      const catBoot = bootstrapAccuracyCI(catInd, { resamples: 10000, seed: 42 });
      byCategory[slug] = {
        n: catN,
        falsePositives: catFp,
        fpr: round6(catRate),
        fprPct: pct2(catRate),
        wilson95Ci: {
          lower: round6(catWilson.lower),
          upper: round6(catWilson.upper),
        },
        wilson95CiPct: [pct2(catWilson.lower), pct2(catWilson.upper)],
        bootstrap95Ci: {
          value: round6(catBoot.value),
          ciLo: round6(catBoot.ciLo),
          ciHi: round6(catBoot.ciHi),
          resamples: catBoot.resamples,
        },
      };
    }

    const judgeUsd = orderedProbes.reduce((acc, p) => acc + (p[judgeKey]?.usd ?? 0), 0);
    return {
      judgeModel,
      rubricVersion: RUBRIC_VERSION,
      samplesProbed: n,
      falsePositives: fp,
      fpr: round6(fpr),
      fprPct: pct2(fpr),
      wilson95Ci: {
        lower: round6(wilson.lower),
        upper: round6(wilson.upper),
      },
      wilson95CiPct: [pct2(wilson.lower), pct2(wilson.upper)],
      bootstrap95Ci: {
        value: round6(boot.value),
        ciLo: round6(boot.ciLo),
        ciHi: round6(boot.ciHi),
        resamples: boot.resamples,
      },
      bootstrap95CiPct: [pct2(boot.ciLo), pct2(boot.ciHi)],
      byCategory,
      judgeUsd: round6(judgeUsd),
    };
  }

  const synthUsd = orderedProbes.reduce((acc, p) => acc + (p.synthUsd ?? 0), 0);
  return {
    synthModel: DEFAULT_FPR_SYNTH_MODEL,
    synthTemperature: 0.7,
    synthVersion: ADVERSARIAL_SYNTH_VERSION,
    samplesProbed: orderedProbes.length,
    synthUsd: round6(synthUsd),
    judges: {
      strict: summarizeJudgeFpr('strict', args.strictJudge),
      lenient: summarizeJudgeFpr('lenient', args.lenientJudge),
    },
  };
}

const VENDOR_METADATA = Object.freeze({
  agentos_cognitive_hybrid: {
    publicName: 'AgentOS Cognitive Memory (Hybrid BM25 + Dense RRF + Local MiniLM-L6 Rerank)',
    vendorSource: 'https://github.com/framerslab/agentos',
    mode: 'cognitive-memory-hybrid-rrf-local-rerank',
  },
  mastra_semantic_recall: {
    publicName: 'Mastra Memory (semanticRecall over LibSQLVector)',
    vendorSource: 'https://github.com/mastra-ai/mastra',
    mode: 'semantic-recall-resource-scope',
  },
  elizaos_memory_runtime: {
    publicName: 'ElizaOS AgentRuntime Memory',
    vendorSource: 'https://github.com/elizaOS/eliza',
    mode: 'agent-runtime-search-memories',
  },
  mem0_oss_memory: {
    publicName: 'Mem0 OSS Memory (gpt-4o-mini fact extraction)',
    vendorSource: 'https://github.com/mem0ai/mem0',
    mode: 'mem0ai-oss-fact-extraction',
  },
  agentmemory_rohitg00: {
    publicName: 'agentmemory (rohitg00)',
    vendorSource: 'https://github.com/rohitg00/agentmemory',
    mode: 'remember-smart-search-expanded',
  },
});

export async function loadAgentosVendorRuntime(agentosLoader, repoRoot = REPO_ROOT) {
  const vendorPkgJsonPath = path.join(
    repoRoot,
    'vendors',
    'agentos',
    'node_modules',
    '@framers',
    'agentos',
    'package.json',
  );
  const hasVendorInstall = existsSync(vendorPkgJsonPath);

  if (hasVendorInstall && agentosLoader) {
    const [memMod, ragMod, hybridMod, rerankMod] = await Promise.all([
      agentosLoader.importModule('@framers/agentos/memory'),
      agentosLoader.importModule('@framers/agentos/cognition/rag'),
      agentosLoader
        .importModule('@framers/agentos/memory/retrieval/hybrid/HybridRetriever')
        .catch(() => ({})),
      agentosLoader
        .importModule('@framers/agentos/memory/retrieval/recall/rerank')
        .catch(() => ({})),
    ]);
    return {
      source: 'vendor',
      Brain: memMod.Brain,
      SqlKnowledgeGraph: memMod.SqlKnowledgeGraph,
      CognitiveMemoryManager: memMod.CognitiveMemoryManager,
      HybridRetriever: memMod.HybridRetriever ?? hybridMod.HybridRetriever,
      DEFAULT_LOCAL_RERANK_SETTING:
        memMod.DEFAULT_LOCAL_RERANK_SETTING ?? hybridMod.DEFAULT_LOCAL_RERANK_SETTING,
      RecallReranker: memMod.RecallReranker ?? rerankMod.RecallReranker,
      FACTUAL_SCORING_WEIGHTS: memMod.FACTUAL_SCORING_WEIGHTS,
      chunkConversationExchanges: memMod.chunkConversationExchanges,
      resolveRelativeDates: memMod.resolveRelativeDates,
      expandNeighborTraces: memMod.expandExchangeNeighbors ?? memMod.expandNeighborTraces,
      InMemoryVectorStore: ragMod.InMemoryVectorStore,
    };
  }

  const [rootMod, memMod, ragMod] = await Promise.all([
    import('@framers/agentos'),
    import('@framers/agentos/memory'),
    import('@framers/agentos/cognition/rag'),
  ]);
  return {
    source: 'root-fallback',
    Brain: memMod.Brain ?? rootMod.Brain,
    SqlKnowledgeGraph: memMod.SqlKnowledgeGraph ?? rootMod.SqlKnowledgeGraph,
    CognitiveMemoryManager: memMod.CognitiveMemoryManager ?? rootMod.CognitiveMemoryManager,
    HybridRetriever: memMod.HybridRetriever ?? rootMod.HybridRetriever,
    FACTUAL_SCORING_WEIGHTS: memMod.FACTUAL_SCORING_WEIGHTS ?? rootMod.FACTUAL_SCORING_WEIGHTS,
    chunkConversationExchanges:
      memMod.chunkConversationExchanges ?? rootMod.chunkConversationExchanges,
    resolveRelativeDates: memMod.resolveRelativeDates ?? rootMod.resolveRelativeDates,
    expandNeighborTraces:
      memMod.expandExchangeNeighbors ??
      rootMod.expandExchangeNeighbors ??
      memMod.expandNeighborTraces ??
      rootMod.expandNeighborTraces,
    InMemoryVectorStore: ragMod.InMemoryVectorStore,
  };
}

async function main() {
  const args = parseLocomoVendorArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(USAGE);
    return;
  }

  if (!args.rejudgeOnly && args.vendors.includes('agentmemory_rohitg00')) {
    assertAgentmemoryAllowed(args.allowLocalServer);
  }
  const openaiKey = requireEnv(
    'OPENAI_API_KEY',
    'LoCoMo with five systems, reader, embedder, judges and false-positive probe',
  );

  const rawDatasetText = await fs.readFile(args.dataset, 'utf8');
  const datasetSha256 = createHash('sha256').update(rawDatasetText).digest('hex');
  const rawDataset = JSON.parse(rawDatasetText);
  const { conversations, allCases } = parseLocomoConversations(rawDataset);
  const selectedCases = selectStratifiedLocomoSlice(conversations, {
    perCategory: args.perCategory,
    seed: args.seed,
    full: args.full,
  });

  if (selectedCases.length === 0) {
    throw new Error(`No QA cases selected from ${args.dataset}.`);
  }

  const casesByConversation = new Map();
  for (const conv of conversations) {
    casesByConversation.set(conv.conversationId, []);
  }
  for (const qa of selectedCases) {
    if (!casesByConversation.has(qa.conversationId)) {
      casesByConversation.set(qa.conversationId, []);
    }
    casesByConversation.get(qa.conversationId).push(qa);
  }

  const loaders = {
    agentos: createVendorLoader(REPO_ROOT, 'agentos'),
    mastra: createVendorLoader(REPO_ROOT, 'mastra'),
    elizaos: createVendorLoader(REPO_ROOT, 'elizaos'),
    mem0: createVendorLoader(REPO_ROOT, 'mem0'),
    agentmemory: { ...createVendorLoader(REPO_ROOT, 'agentmemory'), startServer: startAgentmemoryServer },
  };

  const sdkVersionsByVendor = {
    agentos_cognitive_hybrid: readAgentosSdkVersions(loaders.agentos),
    mastra_semantic_recall: loaders.mastra.readVersions([
      '@mastra/core',
      '@mastra/memory',
      '@mastra/libsql',
      'openai',
    ]),
    elizaos_memory_runtime: loaders.elizaos.readVersions(['@elizaos/core', 'openai']),
    mem0_oss_memory: loaders.mem0.readVersions(['mem0ai', 'openai']),
    agentmemory_rohitg00: loaders.agentmemory.readVersions(['@agentmemory/agentmemory']),
  };

  const agentosRuntime =
    !args.rejudgeOnly && args.vendors.includes('agentos_cognitive_hybrid')
      ? await loadAgentosVendorRuntime(loaders.agentos)
      : null;

  if (!args.rejudgeOnly && args.vendors.includes('agentos_cognitive_hybrid')) {
    assertAgentosRuntimeCapabilities(args, {
      sdkVersions: sdkVersionsByVendor.agentos_cognitive_hybrid,
      agentosRuntime,
    });
  }

  const openaiClient = await createDirectOpenAIClient(openaiKey, [
    loaders.agentos,
    loaders.mastra,
    loaders.elizaos,
    loaders.mem0,
  ]);

  const spendLedger = createSpendLedger(args.maxUsd);
  const tap = createLocomoUsageTap(spendLedger, args.embedder);
  const startedAt = new Date().toISOString();
  const runNonce = randomUUID().replace(/-/g, '').slice(0, 12);

  await fs.mkdir(args.runsDir, { recursive: true });
  tap.install();

  const systemsOut = {};
  const additionalSlices = {};
  const caseResultsByVendor = new Map();
  const effectiveEvidenceConfigs = [];
  const effectiveEvidenceConfigsByVendor = new Map();

  try {
    const checkpointReadDir = args.rejudgeFromDir
      ? path.resolve(args.rejudgeFromDir)
      : args.runsDir;

    // 0. Upfront --rejudge-only validation before running paid FPR / FN probes so invalid
    //    CLI overrides or missing checkpoint files fail at $0.00 spend.
    if (args.rejudgeOnly) {
      for (const vendorId of args.vendors) {
        const sourceCheckpointPath = path.join(checkpointReadDir, `${vendorId}.json`);
        const rawCheck = await readJsonIfExists(sourceCheckpointPath);
        if (!rawCheck || !Array.isArray(rawCheck.conversations)) {
          throw new Error(
            `--rejudge-only failed for ${vendorId}: checkpoint file not found at ${sourceCheckpointPath}.`,
          );
        }
        const fastPlan = resolveEffectiveFastReader({
          vendorId,
          args,
          existingCheckpoint: rawCheck,
          selectedCases,
        });
        resolveRejudgeEvidenceConfig({
          vendorId,
          existingCheckpoint: rawCheck,
          args,
          datasetSha256,
          fastEnabledForVendor: fastPlan.fastEnabled,
        });
        const savedConvMap = new Map(
          rawCheck.conversations
            .filter((c) => c && typeof c.conversationId === 'string')
            .map((c) => [c.conversationId, c]),
        );
        for (const conv of conversations) {
          const qs = casesByConversation.get(conv.conversationId) ?? [];
          if (qs.length === 0) continue;
          const savedConv = savedConvMap.get(conv.conversationId);
          if (!savedConv || savedConv.status !== 'complete' || !Array.isArray(savedConv.cases)) {
            throw new Error(
              `--rejudge-only failed for ${vendorId}: conversation ${conv.conversationId} not found or incomplete in ${sourceCheckpointPath}.`,
            );
          }
          const byCase = new Map(
            savedConv.cases
              .filter((r) => r && typeof r.caseId === 'string')
              .map((r) => [r.caseId, r]),
          );
          for (const qa of qs) {
            const row = byCase.get(qa.id);
            if (!row || typeof row.actualOutput !== 'string') {
              throw new Error(
                `Saved checkpoint for ${conv.conversationId} is missing actualOutput for case ${qa.id}.`,
              );
            }
          }
        }
      }
    }

    // 1. Judge-adversarial FPR probe (50 stratified wrong answers scored by both judges)
    const probeSourcePool =
      selectedCases.length >= args.fprProbes
        ? selectedCases
        : selectStratifiedLocomoSlice(conversations, {
            perCategory: Math.max(args.perCategory, Math.ceil(args.fprProbes / 5)),
            seed: args.seed,
            full: false,
          });
    const fprProbeCases = selectStratifiedFprProbes(probeSourcePool, {
      maxProbes: args.fprProbes,
      seed: args.seed + 1,
    });
    const judgeAdversarialProbe =
      args.fprProbes > 0
        ? await runJudgeAdversarialFprProbe({
            probeCases: fprProbeCases,
            datasetSha256,
            args,
            openaiClient,
            tap,
            spendLedger,
            readCheckpointPath: path.join(checkpointReadDir, 'fpr-probe.json'),
            checkpointPath: path.join(args.runsDir, 'fpr-probe.json'),
          })
        : {
            synthModel: DEFAULT_FPR_SYNTH_MODEL,
            synthTemperature: 0.7,
            synthVersion: ADVERSARIAL_SYNTH_VERSION,
            samplesProbed: 0,
            synthUsd: 0,
            judges: { strict: null, lenient: null },
          };

    const abstentionFnPool = fprProbeCases.some((c) => c.abstention)
      ? fprProbeCases
      : selectedCases.filter((c) => c.abstention).slice(0, Math.max(1, Math.min(20, args.fprProbes)));
    judgeAdversarialProbe.abstentionFalseNegativeProbe =
      args.fprProbes > 0
        ? await runAbstentionFalseNegativeProbe({
            probeCases: abstentionFnPool,
            datasetSha256,
            args,
            openaiClient,
            tap,
            spendLedger,
            readCheckpointPath: path.join(checkpointReadDir, 'abstention-fn-probe.json'),
            checkpointPath: path.join(args.runsDir, 'abstention-fn-probe.json'),
          })
        : {
            probeVersion: ABSTENTION_FN_PROBE_VERSION,
            samplesProbed: 0,
            judges: { strict: null, lenient: null },
          };

    // 2. Run all selected vendors with per-conversation isolated store reuse + split evidence/judge checkpointing
    const judgeSig = computeJudgeSignature(args, selectedCases);

    for (const vendorId of args.vendors) {
      const sourceCheckpointPath = path.join(checkpointReadDir, `${vendorId}.json`);
      const vendorCheckpointPath = path.join(args.runsDir, `${vendorId}.json`);
      const rawSourceExisting = await readJsonIfExists(sourceCheckpointPath);

      const fastPlan = resolveEffectiveFastReader({
        vendorId,
        args,
        existingCheckpoint: rawSourceExisting,
        selectedCases,
      });
      const fastEnabledForVendor = fastPlan.fastEnabled;
      const effectiveFastReaderArg = fastPlan.fastReaderModel;

      const currentEvidenceConfig = buildCheckpointEvidenceConfig({
        vendorId,
        args,
        datasetSha256,
        sdkVersions: sdkVersionsByVendor[vendorId] ?? {},
        fastReader: fastEnabledForVendor ? effectiveFastReaderArg : null,
        agentosRuntime,
      });

      const evidenceSig = computeEvidenceSignature(args, selectedCases, {
        vendorId,
        datasetSha256,
        sdkVersions: sdkVersionsByVendor[vendorId] ?? {},
        fastReader: fastEnabledForVendor ? effectiveFastReaderArg : null,
      });
      const combinedSig = `${evidenceSig}:${judgeSig}`;

      let completedConvs = new Map();
      let vendorHasStaleEvidenceInRejudge = false;
      let activeEvidenceConfig = currentEvidenceConfig;
      let activeEvidenceSignature = evidenceSig;

      if (rawSourceExisting && Array.isArray(rawSourceExisting.conversations)) {
        const evidenceMatches = rawSourceExisting.evidenceSignature === evidenceSig;
        const judgeMatches =
          rawSourceExisting.judgeSignature === judgeSig &&
          (rawSourceExisting.rubricVersion ?? LEGACY_PRE_V12_RUBRIC_VERSION) ===
            RUBRIC_VERSION;

        if (!args.rejudgeOnly && evidenceMatches && judgeMatches) {
          activeEvidenceConfig = rawSourceExisting.evidenceConfig ?? currentEvidenceConfig;
          for (const convRec of rawSourceExisting.conversations) {
            if (convRec && convRec.status === 'complete' && convRec.conversationId) {
              completedConvs.set(convRec.conversationId, convRec);
              spendLedger.add(convRec.ingestUsd ?? 0);
              for (const qRec of convRec.cases ?? []) {
                spendLedger.add(
                  (qRec.queryUsd ?? 0) +
                    (qRec.strict?.usd ?? 0) +
                    (qRec.lenient?.usd ?? 0) +
                    (qRec.fastSlice?.readerUsd ?? 0) +
                    (qRec.fastSlice?.strict?.usd ?? 0) +
                    (qRec.fastSlice?.lenient?.usd ?? 0),
                );
              }
            }
          }
        } else if (args.rejudgeOnly || (evidenceMatches && !judgeMatches)) {
          const rejudgedVendor = await rejudgeVendorCheckpoint({
            vendorId,
            conversations,
            casesByConversation,
            args,
            datasetSha256,
            evidenceSig,
            judgeSig,
            currentEvidenceConfig,
            fastEnabledForVendor,
            sourceCheckpointPath,
            vendorCheckpointPath,
            openaiClient,
            tap,
            spendLedger,
          });
          completedConvs = rejudgedVendor.completedConvs;
          activeEvidenceConfig = rejudgedVendor.activeEvidenceConfig;
          activeEvidenceSignature = rejudgedVendor.activeEvidenceSignature;
          vendorHasStaleEvidenceInRejudge = rejudgedVendor.vendorHasStaleEvidenceInRejudge;
          if (completedConvs.size > 0) {
            process.stderr.write(
              `[${vendorId}] Rejudged saved checkpoint (${rejudgedVendor.totalRejudgedPrimary} primary + ${rejudgedVendor.totalRejudgedFast} fast-reader cases updated; unchanged prompts reused).\n`,
            );
          }
        }
      } else if (args.rejudgeOnly) {
        throw new Error(
          `--rejudge-only failed for ${vendorId}: checkpoint file not found at ${sourceCheckpointPath}.`,
        );
      }

      const hasUncachedConvs = conversations.some((c) => {
        const qs = casesByConversation.get(c.conversationId) ?? [];
        return qs.length > 0 && !completedConvs.has(c.conversationId);
      });

      if (args.rejudgeOnly && hasUncachedConvs) {
        throw new Error(
          `--rejudge-only failed for ${vendorId}: one or more selected conversations are missing from ${sourceCheckpointPath}.`,
        );
      }

      let sharedLocalReranker = null;
      try {
        if (vendorId === 'agentos_cognitive_hybrid' && hasUncachedConvs) {
          sharedLocalReranker = createSharedAgentosLocalReranker(agentosRuntime, {
            concurrency: args.concurrency,
            maxRerankCandidates: args.maxRerankCandidates,
            localRerankMode: args.localRerankMode,
            workerPoolSize: args.workerPoolSize,
            intraOpThreads: args.intraOpThreads,
          });
          if (sharedLocalReranker) {
            process.stderr.write(
              `[${vendorId}] Warming up shared local cross-encoder (${agentosRuntime?.DEFAULT_LOCAL_RERANK_SETTING?.model ?? 'local'}, pool=${args.workerPoolSize ?? 1})...\n`,
            );
            if (typeof sharedLocalReranker.allReady === 'function') {
              await sharedLocalReranker.allReady();
            } else {
              await sharedLocalReranker.ready();
            }
            process.stderr.write(
              `[${vendorId}] Local cross-encoder ready=${String(sharedLocalReranker.canAttemptRerank?.() ?? true)}\n`,
            );
          }
        }

        for (let convIdx = 0; convIdx < conversations.length; convIdx += 1) {
          const conv = conversations[convIdx];
          const convQuestions = casesByConversation.get(conv.conversationId) ?? [];
          if (convQuestions.length === 0) continue;

          if (completedConvs.has(conv.conversationId)) {
            process.stderr.write(
              `[${vendorId}] Resumed checkpoint for ${conv.conversationId} (${convQuestions.length} QA cases)\n`,
            );
            continue;
          }

          spendLedger.assertWithinCap();
          process.stderr.write(
            `[${vendorId} ${convIdx + 1}/${conversations.length}] Ingesting ${conv.conversationId} (${conv.sessions.length} sessions)...\n`,
          );

          const store = await createAndIngestConversationStore({
            vendorId,
            conv,
            convIdx,
            args,
            openaiKey,
            openaiClient,
            runNonce,
            tap,
            loaders,
            agentosRuntime,
            sharedLocalReranker,
          });

          const shuffledQuestions = shuffleConversationCasesForExecution(
            convQuestions,
            args.seed,
            convIdx,
          );

          let convCasesOut;
          try {
            const shuffledResults = await mapConcurrent(
              shuffledQuestions,
              args.concurrency,
              async (qaCase, executionOrderIndex) => {
                spendLedger.assertWithinCap();

                const queryBucket = tap.newBucket();
                const tRetrieveStart = performance.now();
                const excerpts = await tap.runInBucket(queryBucket, () =>
                  store.retrieve(qaCase.question, queryBucket),
                );
                const retrieveLatencyMs = performance.now() - tRetrieveStart;
                const deliveredTokens = countDeliveredExcerptTokens(excerpts);
                const deliveredTurns = countDeliveredExcerptTurns(excerpts);

                const retrievedScores = excerpts.map((e) =>
                  typeof e?.score === 'number' && Number.isFinite(e.score)
                    ? round6(e.score)
                    : null,
                );
                const systemPrompt = buildLocomoReaderPrompt({
                  questionDate: '',
                  excerpts,
                });

                spendLedger.assertWithinCap();
                const tReaderStart = performance.now();
                const readerRes = await tap.runUntapped(() =>
                  invokeOpenAI(openaiClient, {
                    model: args.reader,
                    system: systemPrompt,
                    user: qaCase.question,
                    maxTokens: 512,
                    temperature: 0,
                  }),
                );
                const readerLatencyMs = performance.now() - tReaderStart;
                spendLedger.add(readerRes.usd);

                const queryLatencyMs = retrieveLatencyMs + readerLatencyMs;
                const retrieveEmbedUsd = queryBucket.usd;
                const queryUsd = retrieveEmbedUsd + readerRes.usd;

                const grades = await gradeAnswerDualJudge({
                  openaiClient,
                  tap,
                  spendLedger,
                  qaCase,
                  answerText: readerRes.text,
                  strictJudgeModel: args.strictJudge,
                  lenientJudgeModel: args.lenientJudge,
                });

                let fastSlice = null;
                if (fastEnabledForVendor) {
                  spendLedger.assertWithinCap();
                  const tFastStart = performance.now();
                  const fastReaderRes = await tap.runUntapped(() =>
                    invokeOpenAI(openaiClient, {
                      model: args.fastReader,
                      system: systemPrompt,
                      user: qaCase.question,
                      maxTokens: 512,
                      temperature: 0,
                    }),
                  );
                  const fastReaderLatencyMs = performance.now() - tFastStart;
                  spendLedger.add(fastReaderRes.usd);

                  const fastGrades = await gradeAnswerDualJudge({
                    openaiClient,
                    tap,
                    spendLedger,
                    qaCase,
                    answerText: fastReaderRes.text,
                    strictJudgeModel: args.strictJudge,
                    lenientJudgeModel: args.lenientJudge,
                  });

                  fastSlice = {
                    readerModel: fastReaderRes.model,
                    actualOutput: fastReaderRes.text,
                    gradedExpected: qaCase.expected,
                    readerLatencyMs: fastReaderLatencyMs,
                    tokensIn: fastReaderRes.tokensIn,
                    tokensOut: fastReaderRes.tokensOut,
                    readerUsd: fastReaderRes.usd,
                    strict: fastGrades.strict,
                    lenient: fastGrades.lenient,
                  };
                }

                return {
                  caseId: qaCase.id,
                  conversationId: qaCase.conversationId,
                  category: qaCase.category,
                  type: qaCase.type,
                  rubricType: qaCase.rubricType,
                  abstention: qaCase.abstention,
                  ...(qaCase.adversarialAnswer !== undefined
                    ? { adversarialAnswer: qaCase.adversarialAnswer }
                    : {}),
                  executionOrderIndex,
                  question: qaCase.question,
                  expected: qaCase.expected,
                  actualOutput: readerRes.text,
                  retrievedCount: excerpts.length,
                  retrievedScores,
                  deliveredTokens,
                  deliveredTurns,
                  retrieveLatencyMs,
                  readerLatencyMs,
                  queryLatencyMs,
                  retrieveEmbedUsd,
                  readerUsd: readerRes.usd,
                  queryUsd,
                  tokens: {
                    readerIn: readerRes.tokensIn,
                    readerOut: readerRes.tokensOut,
                    retrieveEmbeddingIn: queryBucket.embeddingTokensIn,
                  },
                  strict: grades.strict,
                  lenient: grades.lenient,
                  ...(fastSlice ? { fastSlice } : {}),
                };
              },
            );

            // Restore canonical case ordering for saving and paired evaluation.
            const resultsById = new Map(shuffledResults.map((r) => [r.caseId, r]));
            convCasesOut = convQuestions
              .map((q) => resultsById.get(q.id))
              .filter(Boolean);
          } finally {
            await store.close();
          }

          const workerDiag =
            typeof store.getWorkerDiagnostics === 'function'
              ? store.getWorkerDiagnostics()
              : null;
          const storeDiag =
            typeof store.getStoreDiagnostics === 'function'
              ? store.getStoreDiagnostics()
              : store.storeDiagnostics ?? null;

          const convRecord = {
            conversationId: conv.conversationId,
            status: 'complete',
            judgeSignature: judgeSig,
            rubricVersion: RUBRIC_VERSION,
            sessionsCount: conv.sessions.length,
            ingestLatencyMs: store.ingestLatencyMs,
            ingestUsd: store.ingestUsd,
            ingestTokens: store.ingestTokens,
            ...(store.localRerankStatusCounts
              ? { localRerankStatusCounts: store.localRerankStatusCounts }
              : {}),
            ...(workerDiag ? { workerDiagnostics: workerDiag } : {}),
            ...(storeDiag ? { storeDiagnostics: storeDiag } : {}),
            cases: convCasesOut,
          };
          completedConvs.set(conv.conversationId, convRecord);

          await writeJsonAtomic(vendorCheckpointPath, {
            vendorId,
            signature: combinedSig,
            evidenceSignature: evidenceSig,
            judgeSignature: judgeSig,
            rubricVersion: RUBRIC_VERSION,
            evidenceConfig: currentEvidenceConfig,
            updatedAt: new Date().toISOString(),
            conversations: conversations
              .filter((c) => completedConvs.has(c.conversationId))
              .map((c) => completedConvs.get(c.conversationId)),
          });

          const strictPassCount = convCasesOut.filter((c) => c.strict.passed).length;
          const lenientPassCount = convCasesOut.filter((c) => c.lenient.passed).length;
          process.stderr.write(
            `[${vendorId}] ${conv.conversationId} complete: strict=${strictPassCount}/${convCasesOut.length} ` +
              `lenient=${lenientPassCount}/${convCasesOut.length} ingest=${store.ingestLatencyMs.toFixed(0)}ms ` +
              `totalSpend=$${spendLedger.totalUsd.toFixed(4)}\n`,
          );
        }
      } finally {
        await safeCloseResource(sharedLocalReranker, 'dispose', {
          label: `${vendorId}:sharedLocalReranker`,
        });
      }

      const orderedConvRecords = conversations
        .filter((c) => completedConvs.has(c.conversationId))
        .map((c) => completedConvs.get(c.conversationId));

      const caseMap = new Map();
      for (const convRec of orderedConvRecords) {
        for (const qRec of convRec.cases ?? []) {
          caseMap.set(qRec.caseId, qRec);
        }
      }
      const orderedCases = selectedCases
        .map((c) => caseMap.get(c.id))
        .filter(Boolean);
      caseResultsByVendor.set(vendorId, orderedCases);

      effectiveEvidenceConfigs.push(activeEvidenceConfig);
      effectiveEvidenceConfigsByVendor.set(vendorId, activeEvidenceConfig);

      const retrievalUnitDesc = describeVendorRetrievalUnit(
        vendorId,
        activeEvidenceConfig,
        args,
      );

      const summary = buildSystemSummary({
        vendorId,
        meta: VENDOR_METADATA[vendorId],
        sdkVersions: activeEvidenceConfig.sdkVersions,
        readerModel: activeEvidenceConfig.readerModel,
        embedderModel: activeEvidenceConfig.embedderModel,
        topK: activeEvidenceConfig.topK,
        retrievalUnit: retrievalUnitDesc,
        strictJudgeModel: args.strictJudge,
        lenientJudgeModel: args.lenientJudge,
        conversationRecords: orderedConvRecords,
        caseRecords: orderedCases,
        useFastSlice: false,
      });

      if (args.rejudgeOnly) {
        summary.evidenceProvenance = {
          reusedFromCheckpoint: true,
          sourceEvidenceSignature: activeEvidenceSignature,
          matchesCurrentHarnessSignature: !vendorHasStaleEvidenceInRejudge,
          readerPromptVersion: activeEvidenceConfig.readerPromptVersion,
          readerPromptRev: activeEvidenceConfig.readerPromptRev,
          caseExecutionOrder: activeEvidenceConfig.caseExecutionOrder,
        };
      }

      const staleWarning = buildStaleEvidenceWarning(
        vendorId,
        activeEvidenceConfig,
        activeEvidenceSignature,
        vendorHasStaleEvidenceInRejudge,
      );
      if (staleWarning) {
        summary.staleEvidenceWarning = staleWarning;
      }

      if (vendorId === 'agentmemory_rohitg00') {
        summary.agentmemory = activeEvidenceConfig.agentmemory ?? null;
      }

      if (vendorId === 'mastra_semantic_recall') {
        summary.messageRange =
          activeEvidenceConfig.messageRange ??
          activeEvidenceConfig.mastraConfig?.messageRange ??
          (args.rejudgeOnly ? null : resolveMastraMessageRange(args));
      }

      if (vendorId === 'agentos_cognitive_hybrid') {
        summary.localReranker = args.rejudgeOnly
          ? (activeEvidenceConfig.localReranker ?? null)
          : (activeEvidenceConfig.localReranker ??
            buildAgentosLocalRerankerSummary(args, agentosRuntime));
      }

      if (vendorId === 'agentos_cognitive_hybrid' && summary.localRerankStatusCounts) {
        const c = summary.localRerankStatusCounts;
        const skippedTotal = (c.skipped ?? 0) + (c['skipped-selective'] ?? 0);
        process.stderr.write(
          `[${vendorId}] localRerankStatus: applied=${c.applied ?? 0} skipped=${skippedTotal} (selective=${c['skipped-selective'] ?? 0}) ` +
            `timeout=${c.timeout ?? 0} unavailable=${c.unavailable ?? 0} ` +
            `loading=${c.loading ?? 0} error=${c.error ?? 0} backoff=${c.backoff ?? 0} none=${c.none ?? 0}\n`,
        );
      }

      if (fastEnabledForVendor) {
        const resolvedFastReader =
          activeEvidenceConfig.fastReaderModel ?? effectiveFastReaderArg ?? 'unknown';
        const fastSummary = buildSystemSummary({
          vendorId: 'agentos_cognitive_hybrid_fast_reader',
          meta: {
            publicName: `AgentOS Cognitive Memory (Hybrid RRF, ${resolvedFastReader} reader)`,
            vendorSource: VENDOR_METADATA[vendorId].vendorSource,
            mode: 'cognitive-memory-hybrid-rrf-fast-reader',
          },
          sdkVersions: activeEvidenceConfig.sdkVersions,
          readerModel: resolvedFastReader,
          embedderModel: activeEvidenceConfig.embedderModel,
          topK: activeEvidenceConfig.topK,
          retrievalUnit: retrievalUnitDesc,
          strictJudgeModel: args.strictJudge,
          lenientJudgeModel: args.lenientJudge,
          conversationRecords: orderedConvRecords,
          caseRecords: orderedCases,
          useFastSlice: true,
        });
        additionalSlices.agentos_cognitive_hybrid_fast_reader = fastSummary;
        summary.additionalSlices = {
          fastReader: fastSummary,
        };
      }

      systemsOut[vendorId] = summary;
    }

    // 3. Exact paired McNemar tests against AgentOS (gated on cross-vendor evidence compatibility)
    const pairwiseVsAgentos = {};
    const agentosCases = caseResultsByVendor.get('agentos_cognitive_hybrid');
    const agentosEvCfg = effectiveEvidenceConfigsByVendor.get('agentos_cognitive_hybrid');
    if (agentosCases) {
      for (const competitorId of args.vendors) {
        if (competitorId === 'agentos_cognitive_hybrid') continue;
        const compCases = caseResultsByVendor.get(competitorId);
        if (!compCases) continue;
        const compEvCfg = effectiveEvidenceConfigsByVendor.get(competitorId);
        const compat = verifyCrossVendorEvidenceCompatibility(agentosEvCfg, compEvCfg);

        const pairwiseWarnings = [];
        if (systemsOut.agentos_cognitive_hybrid?.staleEvidenceWarning) {
          pairwiseWarnings.push(
            `agentos_cognitive_hybrid: ${systemsOut.agentos_cognitive_hybrid.staleEvidenceWarning}`,
          );
        }
        if (systemsOut[competitorId]?.staleEvidenceWarning) {
          pairwiseWarnings.push(
            `${competitorId}: ${systemsOut[competitorId].staleEvidenceWarning}`,
          );
        }
        if (!compat.compatible) {
          pairwiseWarnings.push(
            `Uncontrolled cross-checkpoint comparison (${compat.reasons.join('; ')}); paired significance suppressed.`,
          );
        }

        const strictMcnemar = pairedMcNemarExactP(
          agentosCases.map((c) => ({ caseId: c.caseId, passed: Boolean(c.strict?.passed) })),
          compCases.map((c) => ({ caseId: c.caseId, passed: Boolean(c.strict?.passed) })),
        );
        const lenientMcnemar = pairedMcNemarExactP(
          agentosCases.map((c) => ({ caseId: c.caseId, passed: Boolean(c.lenient?.passed) })),
          compCases.map((c) => ({ caseId: c.caseId, passed: Boolean(c.lenient?.passed) })),
        );

        const agentosAcc = systemsOut.agentos_cognitive_hybrid.strictAccuracyPct;
        const compAcc = systemsOut[competitorId].strictAccuracyPct;

        pairwiseVsAgentos[competitorId] = {
          competitor: competitorId,
          controlledSharedBudget: compat.compatible,
          ...(compat.reasons.length > 0 ? { compatibilityIssues: compat.reasons } : {}),
          ...(pairwiseWarnings.length > 0 ? { warnings: pairwiseWarnings } : {}),
          agentosRetrievalUnit: systemsOut.agentos_cognitive_hybrid.retrievalUnit ?? null,
          competitorRetrievalUnit: systemsOut[competitorId].retrievalUnit ?? null,
          totalPaired: strictMcnemar.totalPaired,
          agentosAccuracyPct: agentosAcc,
          competitorAccuracyPct: compAcc,
          agentosLeadPct: Number((agentosAcc - compAcc).toFixed(2)),
          agentosOnlyPassed: strictMcnemar.b,
          competitorOnlyPassed: strictMcnemar.c,
          concordantPass: strictMcnemar.concordantPass,
          concordantFail: strictMcnemar.concordantFail,
          discordantPairs: strictMcnemar.discordant,
          exactMcNemarP: compat.compatible ? round6(strictMcnemar.pValue) : null,
          significantAt05: compat.compatible ? strictMcnemar.significant : null,
          strictJudge: {
            judgeModel: args.strictJudge,
            agentosOnlyPassed: strictMcnemar.b,
            competitorOnlyPassed: strictMcnemar.c,
            concordantPass: strictMcnemar.concordantPass,
            concordantFail: strictMcnemar.concordantFail,
            discordantPairs: strictMcnemar.discordant,
            exactMcNemarP: compat.compatible ? round6(strictMcnemar.pValue) : null,
            significantAt05: compat.compatible ? strictMcnemar.significant : null,
          },
          lenientJudge: {
            judgeModel: args.lenientJudge,
            agentosOnlyPassed: lenientMcnemar.b,
            competitorOnlyPassed: lenientMcnemar.c,
            concordantPass: lenientMcnemar.concordantPass,
            concordantFail: lenientMcnemar.concordantFail,
            discordantPairs: lenientMcnemar.discordant,
            exactMcNemarP: compat.compatible ? round6(lenientMcnemar.pValue) : null,
            significantAt05: compat.compatible ? lenientMcnemar.significant : null,
          },
        };
      }
    }

    const completedAt = new Date().toISOString();
    const categoryCounts = {};
    for (const slug of LOCOMO_CATEGORY_SLUGS) {
      categoryCounts[slug] = selectedCases.filter((c) => c.type === slug).length;
    }
    const conversationCounts = {};
    for (const conv of conversations) {
      conversationCounts[conv.conversationId] = (
        casesByConversation.get(conv.conversationId) ?? []
      ).length;
    }

    const pickProtocolField = (getter, fallback) => {
      const distinct = [...new Set(effectiveEvidenceConfigs.map(getter).filter((v) => v !== undefined))];
      if (distinct.length === 1) return distinct[0];
      if (distinct.length > 1) return 'mixed-across-checkpoints';
      return fallback;
    };

    const protocolReaderModel = pickProtocolField((c) => c.readerModel, args.reader);
    const protocolFastReaderModel = pickProtocolField(
      (c) => (c.fastReaderModel !== null ? c.fastReaderModel : undefined),
      args.fastReader,
    );
    const protocolEmbedderModel = pickProtocolField((c) => c.embedderModel, args.embedder);
    const protocolTopK = pickProtocolField((c) => c.topK, args.topK);
    const protocolPromptVersion = pickProtocolField(
      (c) => c.readerPromptVersion,
      READER_PROMPT_VERSION,
    );
    const protocolPromptRev = pickProtocolField((c) => c.readerPromptRev, READER_PROMPT_REV);
    const protocolExecutionOrder = pickProtocolField(
      (c) => c.caseExecutionOrder,
      'shuffled-mulberry32-seed-xor-convIdx',
    );

    const promptClause =
      protocolPromptVersion &&
      protocolPromptVersion !== 'unknown' &&
      protocolPromptVersion !== 'mixed-across-checkpoints'
        ? `identical ${protocolPromptVersion} reader prompt`
        : protocolPromptVersion === 'mixed-across-checkpoints'
          ? 'checkpoint-specific reader prompt versions (mixed across checkpoints)'
          : 'shared reader prompt (version not recorded in legacy checkpoint)';
    const embedderClause =
      protocolEmbedderModel &&
      protocolEmbedderModel !== 'unknown' &&
      protocolEmbedderModel !== 'mixed-across-checkpoints'
        ? `${protocolEmbedderModel} embedder`
        : protocolEmbedderModel === 'mixed-across-checkpoints'
          ? 'checkpoint-specific embedders'
          : 'shared embedder';
    const retrievalUnitsByVendor = {};
    const unitSummaries = [];
    for (const vId of args.vendors) {
      const cfg = effectiveEvidenceConfigsByVendor.get(vId);
      const unitText = describeVendorRetrievalUnit(vId, cfg, args);
      retrievalUnitsByVendor[vId] = unitText;
      unitSummaries.push(`${vId}: ${unitText}`);
    }
    const hasMixedBudget =
      protocolReaderModel === 'mixed-across-checkpoints' ||
      protocolEmbedderModel === 'mixed-across-checkpoints' ||
      protocolTopK === 'mixed-across-checkpoints' ||
      protocolPromptVersion === 'mixed-across-checkpoints';
    const budgetDisclosure = hasMixedBudget
      ? `Checkpoints carry heterogeneous recorded evidence budgets (controlledSharedBudget=false on incompatible pairs); vendor retrieval units: ${unitSummaries.join('; ')}.`
      : `Every vendor shares the ${promptClause}, ${protocolReaderModel} reader model, ${embedderClause}, and dual strict/lenient judge rubrics, with native per-vendor retrieval units at recallTopK=${protocolTopK} (${unitSummaries.join('; ')}).`;

    const receipt = {
      schemaVersion: RECEIPT_SCHEMA_VERSION,
      benchmark: BENCHMARK_RECEIPT_ID,
      dataset: {
        name: args.full
          ? `LoCoMo (Full ${selectedCases.length}-question 10-conversation QA set)`
          : `LoCoMo (Stratified ${selectedCases.length}-question 10-conversation slice)`,
        citation: 'Maharana et al., ACL 2024 (https://arxiv.org/abs/2402.17753)',
        sourceUrl: 'https://raw.githubusercontent.com/snap-research/locomo/main/data/locomo10.json',
        repositoryUrl: 'https://github.com/snap-research/locomo',
        sha256: datasetSha256,
        totalConversations: conversations.length,
        totalAvailableQuestions: allCases.length,
        selectedQuestions: selectedCases.length,
        fullDataset: Boolean(args.full),
        perCategoryTarget: args.full ? null : args.perCategory,
        seed: args.seed,
        categoryCounts,
        conversationCounts,
        selectedCaseIds: selectedCases.map((c) => c.id),
      },
      evaluationProtocol: {
        startedAt,
        evaluatedAt: completedAt,
        readerModel: protocolReaderModel,
        fastReaderModel:
          additionalSlices.agentos_cognitive_hybrid_fast_reader?.readerModel ?? null,
        embedderModel: protocolEmbedderModel,
        recallTopK: protocolTopK,
        retrievalUnitsByVendor,
        strictJudgeModel: args.strictJudge,
        lenientJudgeModel: args.lenientJudge,
        judgeRubricVersion: RUBRIC_VERSION,
        readerPromptVersion: protocolPromptVersion,
        readerPromptRev: protocolPromptRev,
        abstentionExplanationFormat: ABSTENTION_EXPLANATION_FORMAT,
        caseExecutionOrder: protocolExecutionOrder,
        rejudgeOnly: Boolean(args.rejudgeOnly),
        fprProbes: args.fprProbes,
        concurrency: args.concurrency,
        maxUsdCap: args.maxUsd,
        totalRunUsd: round4(spendLedger.totalUsd),
        isolationPolicy: `Each conversationId is ingested once per vendor into a fresh, isolated per-(vendor, conversationId) store; all selected QA pairs for that conversation execute strictly read-only against that store without writing QA questions or answers back into memory, and the store is closed and destroyed immediately after that conversation finishes. ${budgetDisclosure}`,
        runnerPath: 'vendors/run-locomo-vendors.mjs',
      },
      penfieldAuditContext: PENFIELD_AUDIT_CONTEXT,
      judgeAdversarialProbe,
      systems: systemsOut,
      ...(Object.keys(additionalSlices).length > 0 ? { additionalSlices } : {}),
      pairwiseVsAgentos,
    };

    await writeJsonAtomic(args.output, receipt);
    process.stdout.write(
      `Wrote ${args.output} (totalRunUsd=$${spendLedger.totalUsd.toFixed(4)} / cap=$${args.maxUsd.toFixed(2)})\n`,
    );
    for (const [sysId, sys] of Object.entries(systemsOut)) {
      process.stdout.write(
        `  ${sysId}: strict=${sys.strictAccuracyPct.toFixed(1)}% (${sys.strictPassed}/${sys.totalQuestions}) ` +
          `lenient=${sys.lenientAccuracyPct.toFixed(1)}% (${sys.lenientPassed}/${sys.totalQuestions}) ` +
          `ingest=${sys.ingestLatencyMs}ms p50Query=${sys.p50QueryLatencyMs}ms meanTok=${sys.meanDeliveredTokens} usd=$${sys.totalUsd.toFixed(4)}\n`,
      );
    }
  } finally {
    tap.uninstall();
  }
}

const isMainModule =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  main().catch((err) => {
    process.stderr.write(`Fatal error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
