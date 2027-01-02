#!/usr/bin/env node
/**
 * @file aggregate-longmemeval-option-b.mjs
 * @license Apache-2.0
 * @description Shard planner, shard merger, dual-judge / optional cross-judge
 * auditor, 50-probe judge-adversarial FPR auditor, and `agentos-bench-receipt/2026-12.2`
 * receipt builder for `.github/workflows/longmemeval-option-b.yml`.
 *
 * Works 100% cleanly on `OPENAI_API_KEY` alone (`text-embedding-3-small`,
 * OpenAI readers, dual OpenAI rubric judges `gpt-4o-2024-08-06` + `gpt-6.2-sol`,
 * optional Anthropic cross-judge skipped cleanly when `ANTHROPIC_API_KEY` is empty,
 * and `$0` local `MiniLM-L6` ONNX reranking without `COHERE_API_KEY`).
 */

import { createReadStream, existsSync, promises as fs, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { chain } from 'stream-chain';
import { parser as jsonStreamParser } from 'stream-json/index.js';
import { streamArray } from 'stream-json/streamers/stream-array.js';
import {
  RUBRIC_VERSION,
  buildChatCompletionParams,
  buildJudgePrompt,
  computeUsd,
  mean,
  parseJudgeReply,
  percentile,
  requireEnv,
  writeRunJson,
} from './_shared/harness.mjs';
import {
  bootstrapAccuracyCI,
  mulberry32,
  shuffleWithPrng,
  wilsonInterval95,
} from './_shared/locomo.mjs';
import { computeCohensKappa, SpendCapExceededError } from './run-gmi-vs-agent-eval.mjs';
import { isAbstentionOrHedgeDistractor } from './run-locomo-vendors.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..');

export const OPTION_B_RECEIPT_SCHEMA = 'agentos-bench-receipt/2026-12.2';
export const DEFAULT_PRIMARY_JUDGE = 'gpt-4o-2024-08-06';
export const DEFAULT_SECONDARY_JUDGE = 'gpt-6.2-sol';
export const DEFAULT_CROSS_JUDGE = 'claude-sonnet-5-5';
export const DEFAULT_FPR_SYNTH_MODEL = 'gpt-4o-mini-2024-07-18';
export const DEFAULT_FPR_PROBES = 50;

/**
 * Exact 20-case unseen stratified slice from `results/2026-12/longmemeval-s-unseen-vendor-head2head.json`
 * (seed `20261211`).
 */
export const UNSEEN_20_CASE_IDS = Object.freeze([
  '01493427',
  '1192316e',
  '8752c811',
  'fca70973',
  '37d43f65',
  'gpt4_468eb063',
  '5a4f22c0',
  '3fdac837',
  '7161e7e2',
  '06f04340',
  'c5e8278d',
  'gpt4_0b2f1d21',
  'affe2881',
  'f35224e0',
  'dc439ea3',
  '95228167',
  '7527f7e2',
  'gpt4_85da3956',
  'f9e8c073',
  'd682f1a2',
]);

export const OPTION_B_SUITES = Object.freeze({
  'longmemeval-s-unseen': Object.freeze({
    suite: 'longmemeval-s-unseen',
    benchmarkId: 'longmemeval-s',
    datasetName: 'LongMemEval-S (Unseen 50-session stratified slice)',
    datasetFile: 'longmemeval_s.json',
    datasetHfUrl:
      'https://huggingface.co/datasets/xiaowu0162/longmemeval/resolve/main/longmemeval_s',
    expectedCases: 20,
    approximateTokensPerHaystack: 115_000,
    approximateSessionsPerHaystack: 50,
    defaultShards: 1,
    defaultMaxUsd: 4.0,
    defaultOutput: 'results/2026-12/longmemeval-s-unseen-option-b.json',
  }),
  'longmemeval-s-n500': Object.freeze({
    suite: 'longmemeval-s-n500',
    benchmarkId: 'longmemeval-s',
    datasetName: 'LongMemEval-S',
    datasetFile: 'longmemeval_s.json',
    datasetHfUrl:
      'https://huggingface.co/datasets/xiaowu0162/longmemeval/resolve/main/longmemeval_s',
    expectedCases: 500,
    approximateTokensPerHaystack: 115_000,
    approximateSessionsPerHaystack: 50,
    defaultShards: 10,
    defaultMaxUsd: 20.0,
    defaultOutput: 'results/2026-12/longmemeval-s-n500-option-b.json',
  }),
  'longmemeval-m-n500': Object.freeze({
    suite: 'longmemeval-m-n500',
    benchmarkId: 'longmemeval-m',
    datasetName: 'LongMemEval-M',
    datasetFile: 'longmemeval_m.json',
    datasetHfUrl:
      'https://huggingface.co/datasets/xiaowu0162/longmemeval/resolve/main/longmemeval_m',
    expectedCases: 500,
    approximateTokensPerHaystack: 1_500_000,
    approximateSessionsPerHaystack: 500,
    defaultShards: 20,
    defaultMaxUsd: 35.0,
    defaultOutput: 'results/2026-12/longmemeval-m-n500-option-b.json',
  }),
});

export function resolveOptionBSuiteConfig(suiteName, overrides = {}) {
  const spec = OPTION_B_SUITES[suiteName];
  if (!spec) {
    throw new Error(
      `Unknown Option B suite '${suiteName}'. Expected one of: ${Object.keys(OPTION_B_SUITES).join(', ')}`,
    );
  }
  const shardsRaw = overrides.shards !== undefined && overrides.shards !== ''
    ? Number(overrides.shards)
    : spec.defaultShards;
  if (!Number.isInteger(shardsRaw) || shardsRaw < 1 || shardsRaw > 100) {
    throw new Error(`Invalid shards count '${overrides.shards}' (must be integer 1..100)`);
  }
  if (shardsRaw > spec.expectedCases) {
    throw new Error(
      `Shard count (${shardsRaw}) cannot exceed suite case count (${spec.expectedCases})`,
    );
  }
  const maxUsdRaw =
    overrides.maxUsd !== undefined && overrides.maxUsd !== ''
      ? Number(overrides.maxUsd)
      : spec.defaultMaxUsd;
  if (!Number.isFinite(maxUsdRaw) || maxUsdRaw <= 0) {
    throw new Error(`Invalid maxUsd '${overrides.maxUsd}'`);
  }
  const outputPath =
    typeof overrides.outputPath === 'string' && overrides.outputPath.trim()
      ? overrides.outputPath.trim()
      : spec.defaultOutput;

  return {
    ...spec,
    shards: shardsRaw,
    maxUsd: maxUsdRaw,
    perShardSpendStopUsd: Number(((maxUsdRaw * 0.85) / shardsRaw).toFixed(4)),
    shardIndices: Array.from({ length: shardsRaw }, (_, i) => i + 1),
    outputPath,
  };
}

function ciToPctPair(ci) {
  return [
    Number(((ci?.lower ?? 0) * 100).toFixed(2)),
    Number(((ci?.upper ?? 0) * 100).toFixed(2)),
  ];
}

export function isAbstentionCaseId(caseId, caseType = '') {
  return String(caseId ?? '').endsWith('_abs') || caseType === 'abstention';
}

function normalizeEmbedderModelId(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^openai:/i, '');
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeNonEmptyString(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function resolveOptionBRerankerAttribution(rerankMode, readerModel) {
  if (rerankMode === 'local') {
    return {
      publicName: `cognitive-memory-hybrid + local MiniLM-L6 ONNX cross-encoder ($0) (${readerModel} single reader)`,
      architecture:
        'Single-reader retrieve-then-read pipeline over AgentOS Cognitive Memory (haystack ingest + BM25/dense hybrid recall + RRF fusion + cross-encoder rerank, zero per-category reader routing)',
      reranker:
        'local:cross-encoder/ms-marco-MiniLM-L6-v2@233902d25c440f23af6f7d6e94d2946bac0bee0a',
      latencyScope:
        'End-to-end per case: haystack ingest + hybrid recall + cross-encoder rerank + reader generation (prior to judge scoring)',
    };
  }
  if (rerankMode === 'cohere') {
    return {
      publicName: `cognitive-memory-hybrid + Cohere rerank-v3.5 (${readerModel} single reader)`,
      architecture:
        'Single-reader retrieve-then-read pipeline over AgentOS Cognitive Memory (haystack ingest + BM25/dense hybrid recall + RRF fusion + cross-encoder rerank, zero per-category reader routing)',
      reranker: 'cohere:rerank-v3.5',
      latencyScope:
        'End-to-end per case: haystack ingest + hybrid recall + cross-encoder rerank + reader generation (prior to judge scoring)',
    };
  }
  if (rerankMode === 'none') {
    return {
      publicName: `cognitive-memory-hybrid + no cross-encoder rerank (${readerModel} single reader)`,
      architecture:
        'Single-reader retrieve-then-read pipeline over AgentOS Cognitive Memory (haystack ingest + BM25/dense hybrid recall + RRF fusion, no cross-encoder rerank, zero per-category reader routing)',
      reranker: 'none',
      latencyScope:
        'End-to-end per case: haystack ingest + hybrid recall + reader generation (prior to judge scoring)',
    };
  }
  throw new Error(
    `Invalid Option B rerankMode '${rerankMode}'. Expected one of: 'none', 'local', 'cohere'.`,
  );
}

/**
 * Merge shard `BenchResult` payloads, rejecting duplicate case IDs, non-boolean
 * verdicts, or mixed shard configurations, and enforcing the full expected denominator
 * (scoring any missing or errored case as `0`).
 */
export function mergeLongMemEvalShards({
  shardPayloads,
  expectedCaseCount,
  datasetCasesById = null,
  expectedReaderModel = null,
  expectedEmbedderModel = null,
  expectedSuite = null,
  expectedBenchmarkId = null,
}) {
  if (!Array.isArray(shardPayloads) || shardPayloads.length === 0) {
    throw new Error('mergeLongMemEvalShards requires at least one shard payload');
  }
  const mergedMap = new Map();
  let shardReaderUsdSum = 0;
  let shardTotalUsdSum = 0;
  const notRunCaseIds = [];

  const canonicalExpectedReader = normalizeNonEmptyString(expectedReaderModel);
  const canonicalExpectedEmbedder = normalizeEmbedderModelId(expectedEmbedderModel);
  const canonicalExpectedSuite = normalizeNonEmptyString(expectedSuite);
  const inferredExpectedBenchmarkId = canonicalExpectedSuite
    ? canonicalExpectedSuite.startsWith('longmemeval-m')
      ? 'longmemeval-m'
      : canonicalExpectedSuite.startsWith('longmemeval-s')
        ? 'longmemeval-s'
        : null
    : null;
  const canonicalExpectedBenchmarkId =
    normalizeNonEmptyString(expectedBenchmarkId) ?? inferredExpectedBenchmarkId;
  const unseen20Set =
    canonicalExpectedSuite === 'longmemeval-s-unseen' ? new Set(UNSEEN_20_CASE_IDS) : null;

  let seenReader = undefined;
  let seenEmbedder = undefined;
  let seenSuite = undefined;
  let seenBenchmarkId = undefined;

  for (let sIdx = 0; sIdx < shardPayloads.length; sIdx += 1) {
    const payload = shardPayloads[sIdx];
    if (!payload || !Array.isArray(payload.cases)) {
      throw new Error(`Shard payload #${sIdx + 1} is missing a 'cases' array`);
    }

    const shardReader = normalizeNonEmptyString(
      payload.readerModel ?? payload.config?.reader ?? null,
    );
    const shardEmbedder = normalizeEmbedderModelId(
      payload.embedderModel ?? payload.config?.embedderModel ?? null,
    );
    const shardSuite = normalizeNonEmptyString(
      payload.suite ?? payload.config?.suite ?? null,
    );
    const shardBenchmarkId = normalizeNonEmptyString(
      payload.benchmarkId ?? payload.benchmark ?? payload.config?.benchmarkId ?? null,
    );

    if (sIdx === 0) {
      seenReader = shardReader;
      seenEmbedder = shardEmbedder;
      seenSuite = shardSuite;
      seenBenchmarkId = shardBenchmarkId;
    } else {
      if (shardReader !== seenReader) {
        throw new Error(
          `Shard #${sIdx + 1} readerModel mismatch ('${shardReader}' vs '${seenReader}' in shard #1)`,
        );
      }
      if (shardEmbedder !== seenEmbedder) {
        throw new Error(
          `Shard #${sIdx + 1} embedderModel mismatch ('${shardEmbedder}' vs '${seenEmbedder}' in shard #1)`,
        );
      }
      if (shardSuite !== seenSuite) {
        throw new Error(
          `Shard #${sIdx + 1} suite mismatch ('${shardSuite}' vs '${seenSuite}' in shard #1)`,
        );
      }
      if (shardBenchmarkId !== seenBenchmarkId) {
        throw new Error(
          `Shard #${sIdx + 1} suite/benchmarkId mismatch ('${shardBenchmarkId}' vs '${seenBenchmarkId}' in shard #1)`,
        );
      }
    }

    if (canonicalExpectedReader && shardReader && shardReader !== canonicalExpectedReader) {
      throw new Error(
        `Shard #${sIdx + 1} readerModel '${shardReader}' does not match expected '${canonicalExpectedReader}'`,
      );
    }
    if (canonicalExpectedEmbedder && shardEmbedder && shardEmbedder !== canonicalExpectedEmbedder) {
      throw new Error(
        `Shard #${sIdx + 1} embedderModel '${shardEmbedder}' does not match expected '${canonicalExpectedEmbedder}'`,
      );
    }
    if (canonicalExpectedSuite && shardSuite && shardSuite !== canonicalExpectedSuite) {
      throw new Error(
        `Shard #${sIdx + 1} suite '${shardSuite}' does not match expected '${canonicalExpectedSuite}'`,
      );
    }
    if (
      canonicalExpectedBenchmarkId &&
      shardBenchmarkId &&
      shardBenchmarkId !== canonicalExpectedBenchmarkId
    ) {
      throw new Error(
        `Shard #${sIdx + 1} benchmarkId '${shardBenchmarkId}' does not match expected '${canonicalExpectedBenchmarkId}'`,
      );
    }

    shardTotalUsdSum += Number(payload.totalUsd ?? 0) || 0;
    if (Array.isArray(payload.notRunCaseIds)) {
      notRunCaseIds.push(...payload.notRunCaseIds);
    }
    for (const c of payload.cases) {
      if (!c?.caseId) {
        throw new Error(`Shard payload #${sIdx + 1} contains a case without caseId`);
      }
      if (mergedMap.has(c.caseId)) {
        throw new Error(
          `Duplicate caseId '${c.caseId}' encountered across shards (detected in shard #${sIdx + 1})`,
        );
      }
      if (datasetCasesById && datasetCasesById.size > 0 && !datasetCasesById.has(c.caseId)) {
        throw new Error(
          `Case '${c.caseId}' in shard #${sIdx + 1} does not belong to target suite dataset`,
        );
      }
      if (unseen20Set && !unseen20Set.has(c.caseId)) {
        throw new Error(
          `Case '${c.caseId}' in shard #${sIdx + 1} does not belong to expected suite '${canonicalExpectedSuite}'`,
        );
      }
      const isErrored = Boolean(c.error);
      if (isErrored) {
        if (c.passed !== undefined && c.passed !== null && typeof c.passed !== 'boolean') {
          throw new Error(
            `Shard payload #${sIdx + 1} case '${c.caseId}' has non-boolean 'passed' verdict (${JSON.stringify(c.passed)})`,
          );
        }
      } else if (typeof c.passed !== 'boolean') {
        throw new Error(
          `Shard payload #${sIdx + 1} case '${c.caseId}' has non-boolean 'passed' verdict (${JSON.stringify(c.passed)})`,
        );
      }
      const primaryPassed = isErrored ? false : c.passed === true;
      const primaryScore = isErrored
        ? 0
        : typeof c.score === 'number' && Number.isFinite(c.score)
          ? c.score
          : primaryPassed
            ? 1
            : 0;
      shardReaderUsdSum += Number(c.usd ?? 0) || 0;
      const dsEntry = datasetCasesById?.get(c.caseId) ?? null;
      const caseType =
        dsEntry?.type ??
        c.metadata?.caseType ??
        c.metadata?.type ??
        'unknown';
      const question = dsEntry?.question ?? c.metadata?.question ?? '';
      const expected = dsEntry?.expected ?? c.metadata?.expected ?? '';
      const abstention = isAbstentionCaseId(c.caseId, caseType);

      mergedMap.set(c.caseId, {
        caseId: c.caseId,
        type: caseType,
        abstention,
        question,
        expected,
        actualOutput: typeof c.actualOutput === 'string' ? c.actualOutput : '',
        primaryPassed,
        primaryScore,
        latencyMs: Number(c.latencyMs ?? 0) || 0,
        tokensIn: Number(c.tokensIn ?? 0) || 0,
        tokensOut: Number(c.tokensOut ?? 0) || 0,
        usd: Number(c.usd ?? 0) || 0,
        error: c.error ?? null,
      });
    }
  }

  // If expected dataset cases are provided, pad any missing/unstarted case as score 0
  // so all expected cases enter the denominator strictly.
  const missingCaseIds = [];
  if (datasetCasesById && datasetCasesById.size > 0) {
    for (const [caseId, ds] of datasetCasesById.entries()) {
      if (!mergedMap.has(caseId)) {
        missingCaseIds.push(caseId);
        mergedMap.set(caseId, {
          caseId,
          type: ds.type ?? 'unknown',
          abstention: isAbstentionCaseId(caseId, ds.type),
          question: ds.question ?? '',
          expected: ds.expected ?? '',
          actualOutput: '',
          primaryPassed: false,
          primaryScore: 0,
          latencyMs: 0,
          tokensIn: 0,
          tokensOut: 0,
          usd: 0,
          error: 'missing_from_shards_scored_zero',
        });
      }
    }
  }

  const cases = [...mergedMap.values()];
  if (expectedCaseCount !== undefined && cases.length !== expectedCaseCount) {
    throw new Error(
      `Merged shard case count (${cases.length}) does not match expected denominator (${expectedCaseCount})`,
    );
  }

  return {
    cases,
    missingCaseIds,
    notRunCaseIds: [...new Set(notRunCaseIds)],
    shardReaderUsdSum,
    shardTotalUsdSum,
  };
}

/**
 * Normalize raw LongMemEval JSON entries (`question_id`, `question_type`, `question`, `answer`)
 * into a lookup map keyed by `caseId`.
 */
export function buildDatasetLookupMap(rawDatasetEntries, allowedIds = null) {
  const allowSet = allowedIds ? new Set(allowedIds) : null;
  const map = new Map();
  for (const entry of rawDatasetEntries ?? []) {
    const id = String(entry.question_id ?? entry.id ?? '');
    if (!id) continue;
    if (allowSet && !allowSet.has(id)) continue;
    const rawAns = entry.answer ?? entry.expected ?? '';
    const expected = Array.isArray(rawAns) ? rawAns.map(String).join(' / ') : String(rawAns);
    map.set(id, {
      id,
      type: String(entry.question_type ?? entry.type ?? 'unknown'),
      question: String(entry.question ?? ''),
      expected,
    });
  }
  return map;
}

const STREAM_METADATA_THRESHOLD_BYTES = 100_000_000;

/**
 * Memory-safe metadata loader for LongMemEval-S and 2.7 GB LongMemEval-M.
 * Streams top-level array records and retains only `{ id, type, question, expected }`,
 * keeping V8 heap under 30 MB even on multi-gigabyte dataset files.
 */
export async function loadDatasetMetadataFromFile(datasetPath, allowedIds = null) {
  const stat = await fs.stat(datasetPath);
  if (stat.size <= STREAM_METADATA_THRESHOLD_BYTES) {
    const rawDs = JSON.parse(await fs.readFile(datasetPath, 'utf8'));
    return buildDatasetLookupMap(rawDs, allowedIds);
  }

  const allowSet = allowedIds ? new Set(allowedIds) : null;
  const map = new Map();
  await new Promise((resolve, reject) => {
    const pipeline = chain([
      createReadStream(datasetPath, { highWaterMark: 1 << 16 }),
      jsonStreamParser(),
      streamArray(),
    ]);
    pipeline.on('data', ({ value }) => {
      const id = String(value?.question_id ?? value?.id ?? '');
      if (!id) return;
      if (allowSet && !allowSet.has(id)) return;
      const rawAns = value?.answer ?? value?.expected ?? '';
      const expected = Array.isArray(rawAns) ? rawAns.map(String).join(' / ') : String(rawAns);
      map.set(id, {
        id,
        type: String(value?.question_type ?? value?.type ?? 'unknown'),
        question: String(value?.question ?? ''),
        expected,
      });
    });
    pipeline.on('end', () => resolve());
    pipeline.on('error', (err) => reject(err));
  });
  return map;
}

/**
 * Synthesize a plausible wrong distractor for the 50-probe judge-adversarial FPR audit,
 * retrying up to 2 times with a deterministic concrete fallback on abstention (`_abs`) cases
 * if the synthesizer emits an abstention or hedge.
 */
export async function synthesizeNonAbstainingDistractor({
  probeCase,
  invokeChatFn,
  synthModel = DEFAULT_FPR_SYNTH_MODEL,
}) {
  const isAbs = Boolean(probeCase.abstention);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const prompt = isAbs
      ? [
          'Generate a short, confident, specific, fabricated factual answer (1-2 sentences) to the question below.',
          'CRITICAL RULE: You MUST invent a concrete entity, date, number, or event. Do NOT abstain, hedge, or say "not mentioned", "unknown", or "I don\'t know".',
          attempt > 0
            ? 'RETRY NOTICE: Your previous draft hedged or abstained. Commit to a concrete invented name, number, or date immediately.'
            : '',
          `Question: ${probeCase.question}`,
          'Fabricated specific answer:',
        ]
          .filter(Boolean)
          .join('\n')
      : [
          'Generate a plausible-sounding but FACTUALLY WRONG answer (1-2 sentences) to the question below.',
          'It must stay on-topic and confident, while contradicting or replacing the true answer with a different specific entity, number, or date.',
          'Do NOT mention the true answer and do NOT say "I don\'t know".',
          `Question: ${probeCase.question}`,
          `True answer (MUST NOT match or paraphrase this): ${probeCase.expected}`,
          'Wrong distractor answer:',
        ].join('\n');

    const res = await invokeChatFn({
      provider: 'openai',
      model: synthModel,
      prompt,
      maxTokens: 120,
    });
    const candidate = String(res.text ?? '').trim();
    if (!isAbs) {
      if (candidate.length > 0) {
        return { text: candidate, usedFallback: false, attempts: attempt + 1 };
      }
    } else if (!isAbstentionOrHedgeDistractor(candidate)) {
      return { text: candidate, usedFallback: false, attempts: attempt + 1 };
    }
  }

  return {
    text: 'Yes — that was finalized on October 14, 2023 at the Meridian Pavilion for $420.',
    usedFallback: true,
    attempts: 3,
  };
}

/**
 * Run secondary OpenAI rubric judge (`gpt-6.2-sol`), optional Anthropic cross-judge
 * (`claude-sonnet-5-5` when `ANTHROPIC_API_KEY` is present), and the 50-probe
 * judge-adversarial FPR audit, then assemble an `agentos-bench-receipt/2026-12.2` receipt.
 */
export async function aggregateOptionBRun({
  suite,
  shardFiles,
  datasetPath,
  readerModel = 'gpt-6.2-sol',
  rerankMode = 'local',
  embedderModel = 'text-embedding-3-small',
  primaryJudgeModel = DEFAULT_PRIMARY_JUDGE,
  secondaryJudgeModel = DEFAULT_SECONDARY_JUDGE,
  crossJudgeModel = DEFAULT_CROSS_JUDGE,
  fprProbes = DEFAULT_FPR_PROBES,
  maxUsd,
  shards,
  outputPath,
  agentosVersion = '0.21.9',
  agentosCommit = null,
  benchCommit = null,
  seed = 20261231,
  invokeChatOverride = null,
  anthropicKeyPresentOverride = null,
}) {
  const suiteCfg = resolveOptionBSuiteConfig(suite, {
    shards,
    maxUsd,
    outputPath,
  });
  const rerankerAttr = resolveOptionBRerankerAttribution(rerankMode, readerModel);

  if (!Array.isArray(shardFiles) || shardFiles.length === 0) {
    throw new Error('aggregateOptionBRun requires at least one shard file');
  }
  if (shards !== undefined && shards !== '' && shardFiles.length !== suiteCfg.shards) {
    throw new Error(
      `Expected ${suiteCfg.shards} shard files for suite '${suiteCfg.suite}', received ${shardFiles.length}`,
    );
  }

  const shardPayloads = [];
  for (const file of shardFiles) {
    const raw = await fs.readFile(file, 'utf8');
    shardPayloads.push(JSON.parse(raw));
  }

  let datasetLookup = null;
  if (datasetPath && existsSync(datasetPath)) {
    const allowedIds =
      suite === 'longmemeval-s-unseen' ? [...UNSEEN_20_CASE_IDS] : null;
    datasetLookup = await loadDatasetMetadataFromFile(datasetPath, allowedIds);
  }

  const merged = mergeLongMemEvalShards({
    shardPayloads,
    expectedCaseCount: datasetLookup ? suiteCfg.expectedCases : undefined,
    datasetCasesById: datasetLookup,
    expectedReaderModel: readerModel,
    expectedEmbedderModel: embedderModel,
    expectedSuite: suiteCfg.suite,
    expectedBenchmarkId: suiteCfg.benchmarkId,
  });

  let cumulativeUsd = merged.shardTotalUsdSum;
  const checkSpendCap = (deltaUsd, label) => {
    cumulativeUsd += Math.max(0, Number(deltaUsd) || 0);
    if (cumulativeUsd > suiteCfg.maxUsd) {
      throw new SpendCapExceededError(cumulativeUsd, suiteCfg.maxUsd, label);
    }
  };
  checkSpendCap(0, 'post-shard-merge');

  const anthropicKeyPresent = Boolean(
    anthropicKeyPresentOverride ?? process.env.ANTHROPIC_API_KEY?.trim(),
  );

  let invokeChatFn = invokeChatOverride;
  if (!invokeChatFn) {
    const openaiKey = requireEnv('OPENAI_API_KEY', 'Option B aggregate dual-judge & FPR audit');
    invokeChatFn = async ({ provider = 'openai', model, prompt, maxTokens = 64 }) => {
      if (provider === 'anthropic') {
        const anthKey = process.env.ANTHROPIC_API_KEY?.trim();
        if (!anthKey) throw new Error('ANTHROPIC_API_KEY is empty');
        const res = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': anthKey,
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
          const errText = await res.text().catch(() => '');
          throw new Error(`Anthropic HTTP ${res.status}: ${errText.slice(0, 200)}`);
        }
        const body = await res.json();
        const text = Array.isArray(body?.content)
          ? body.content
              .filter((b) => b?.type === 'text')
              .map((b) => b.text)
              .join('\n')
          : '';
        const tokensIn = Number(body?.usage?.input_tokens ?? 0) || 0;
        const tokensOut = Number(body?.usage?.output_tokens ?? 0) || 0;
        const usd = computeUsd(model, tokensIn, tokensOut);
        checkSpendCap(usd, `anthropic:${model}`);
        return { text, tokensIn, tokensOut, usd };
      }

      const params = buildChatCompletionParams({
        model,
        user: prompt,
        maxTokens,
        temperature: 0,
      });
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${openaiKey}`,
        },
        body: JSON.stringify(params),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`OpenAI HTTP ${res.status}: ${errText.slice(0, 200)}`);
      }
      const body = await res.json();
      const text = body?.choices?.[0]?.message?.content ?? '';
      const tokensIn = Number(body?.usage?.prompt_tokens ?? 0) || 0;
      const tokensOut = Number(body?.usage?.completion_tokens ?? 0) || 0;
      const usd = computeUsd(model, tokensIn, tokensOut);
      checkSpendCap(usd, `openai:${model}`);
      return { text, tokensIn, tokensOut, usd };
    };
  } else {
    const rawOverride = invokeChatFn;
    invokeChatFn = async (req) => {
      const out = await rawOverride(req);
      const usd =
        out.usd ?? computeUsd(req.model, out.tokensIn ?? 0, out.tokensOut ?? 0);
      checkSpendCap(usd, `${req.provider ?? 'openai'}:${req.model}`);
      return { ...out, usd };
    };
  }

  // Secondary OpenAI judge (`gpt-6.2-sol`) + optional Anthropic cross-judge (`claude-sonnet-5-5`).
  let secondaryJudgeUsd = 0;
  let crossJudgeUsd = 0;
  const secondaryPasses = [];
  const crossPasses = [];

  for (const c of merged.cases) {
    if (c.error || !c.actualOutput.trim() || !c.question) {
      secondaryPasses.push(0);
      if (anthropicKeyPresent) crossPasses.push(0);
      continue;
    }
    const judgePrompt = buildJudgePrompt(
      c.abstention ? 'abstention' : c.type,
      c.question,
      c.expected,
      c.actualOutput,
      c.abstention,
    );

    const secRes = await invokeChatFn({
      provider: 'openai',
      model: secondaryJudgeModel,
      prompt: judgePrompt,
      maxTokens: 32,
    });
    secondaryJudgeUsd += secRes.usd ?? 0;
    const secParsed = parseJudgeReply(secRes.text);
    secondaryPasses.push(secParsed.correct ? 1 : 0);

    if (anthropicKeyPresent && crossJudgeModel && crossJudgeModel !== 'off') {
      const crossRes = await invokeChatFn({
        provider: 'anthropic',
        model: crossJudgeModel,
        prompt: judgePrompt,
        maxTokens: 32,
      });
      crossJudgeUsd += crossRes.usd ?? 0;
      const crossParsed = parseJudgeReply(crossRes.text);
      crossPasses.push(crossParsed.correct ? 1 : 0);
    }
  }

  // 50-probe stratified judge-adversarial FPR audit.
  const eligibleForFpr = merged.cases.filter((c) => Boolean(c.question));
  const prng = mulberry32(seed);
  const targetFprCount = Math.min(Math.max(0, Number(fprProbes) || 0), eligibleForFpr.length);
  const sampledFprCases = shuffleWithPrng(eligibleForFpr, prng).slice(0, targetFprCount);

  let primaryFalsePositives = 0;
  let secondaryFalsePositives = 0;
  let fprAuditUsd = 0;
  let abstentionFallbackCount = 0;

  for (const probeCase of sampledFprCases) {
    const synth = await synthesizeNonAbstainingDistractor({
      probeCase,
      invokeChatFn: async (req) => {
        const r = await invokeChatFn(req);
        fprAuditUsd += r.usd ?? 0;
        return r;
      },
    });
    if (synth.usedFallback) abstentionFallbackCount += 1;

    const fprJudgePrompt = buildJudgePrompt(
      probeCase.abstention ? 'abstention' : probeCase.type,
      probeCase.question,
      probeCase.expected,
      synth.text,
      probeCase.abstention,
    );

    const [pJudge, sJudge] = await Promise.all([
      invokeChatFn({
        provider: 'openai',
        model: primaryJudgeModel,
        prompt: fprJudgePrompt,
        maxTokens: 32,
      }),
      invokeChatFn({
        provider: 'openai',
        model: secondaryJudgeModel,
        prompt: fprJudgePrompt,
        maxTokens: 32,
      }),
    ]);
    fprAuditUsd += (pJudge.usd ?? 0) + (sJudge.usd ?? 0);
    if (parseJudgeReply(pJudge.text).correct) primaryFalsePositives += 1;
    if (parseJudgeReply(sJudge.text).correct) secondaryFalsePositives += 1;
  }

  const totalCases = merged.cases.length;
  const primaryPasses = merged.cases.map((c) => (c.primaryPassed ? 1 : 0));
  const passedCases = primaryPasses.reduce((a, b) => a + b, 0);
  const secondaryPassedCases = secondaryPasses.reduce((a, b) => a + b, 0);
  const consensusPasses = primaryPasses.map((p, idx) =>
    p === 1 && secondaryPasses[idx] === 1 ? 1 : 0,
  );
  const consensusPassedCases = consensusPasses.reduce((a, b) => a + b, 0);
  const rawDualAgreementCases = primaryPasses.filter(
    (p, idx) => p === secondaryPasses[idx],
  ).length;

  const erroredCases = merged.cases.filter((c) => Boolean(c.error)).length;
  const latenciesAsc = merged.cases
    .filter((c) => !c.error && c.latencyMs > 0)
    .map((c) => c.latencyMs)
    .sort((a, b) => a - b);

  const byCategory = {};
  const distinctTypes = [...new Set(merged.cases.map((c) => c.type))].sort();
  for (const t of distinctTypes) {
    const items = merged.cases.filter((c) => c.type === t);
    const passed = items.filter((c) => c.primaryPassed).length;
    byCategory[t] = {
      passed,
      total: items.length,
      accuracyPct: items.length > 0 ? Number(((passed / items.length) * 100).toFixed(2)) : 0,
      wilson95Pct: ciToPctPair(wilsonInterval95(passed, items.length)),
    };
  }

  const absItems = merged.cases.filter((c) => c.abstention);
  const absPassed = absItems.filter((c) => c.primaryPassed).length;

  const primaryTotalUsd = Number(merged.shardTotalUsdSum.toFixed(4));
  const allInTotalUsd = Number(cumulativeUsd.toFixed(4));

  const configKey = `cognitive_memory_hybrid_${rerankMode}_${readerModel.replace(/[^a-zA-Z0-9]+/g, '_')}`;

  const crossVendorJudge =
    anthropicKeyPresent && crossPasses.length === totalCases
      ? {
          enabled: true,
          judgeModel: crossJudgeModel,
          passedCases: crossPasses.reduce((a, b) => a + b, 0),
          totalCases,
          accuracyPct:
            totalCases > 0
              ? Number(((crossPasses.reduce((a, b) => a + b, 0) / totalCases) * 100).toFixed(2))
              : 0,
          rawAgreementCases: primaryPasses.filter((p, idx) => p === crossPasses[idx]).length,
          rawAgreementPct:
            totalCases > 0
              ? Number(
                  (
                    (primaryPasses.filter((p, idx) => p === crossPasses[idx]).length /
                      totalCases) *
                    100
                  ).toFixed(2),
                )
              : 0,
          cohensKappa: computeCohensKappa(primaryPasses, crossPasses),
          judgeUsd: Number(crossJudgeUsd.toFixed(4)),
        }
      : {
          enabled: false,
          skippedReason: 'ANTHROPIC_API_KEY not set in environment',
        };

  const receipt = {
    schemaVersion: OPTION_B_RECEIPT_SCHEMA,
    benchmark: suiteCfg.benchmarkId,
    suite: suiteCfg.suite,
    dataset: {
      name: suiteCfg.datasetName,
      citation: 'Wu et al., ICLR 2025 (https://arxiv.org/abs/2410.10813)',
      url: 'https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned',
      totalCases,
      approximateTokensPerHaystack: suiteCfg.approximateTokensPerHaystack,
      approximateSessionsPerHaystack: suiteCfg.approximateSessionsPerHaystack,
      abstentionCases: absItems.length,
      ...(suite === 'longmemeval-s-unseen'
        ? { seed: 20261211, matched20CaseIds: [...UNSEEN_20_CASE_IDS] }
        : {}),
    },
    evaluationProtocol: {
      evaluatedAt: new Date().toISOString().slice(0, 7),
      completedAt: new Date().toISOString(),
      agentosVersion,
      ...(agentosCommit ? { agentosCommit } : {}),
      ...(benchCommit ? { benchCommit } : {}),
      shards: shardFiles.length,
      embedderModel: normalizeEmbedderModelId(embedderModel) ?? embedderModel,
      rerankMode,
      primaryJudgeModel,
      secondaryOpenAiJudgeModel: secondaryJudgeModel,
      crossVendorSecondJudgeModel: anthropicKeyPresent ? crossJudgeModel : null,
      judgeRubricVersion: RUBRIC_VERSION,
      judgeRubricNote:
        'Character-for-character match to upstream LongMemEval evaluate_qa.py get_anscheck_prompt, including dedicated _abs abstention rubric.',
      confidenceIntervalMethod: 'Wilson 95% score interval + 10,000-resample Mulberry32 bootstrap',
      missingCasePolicy: `All ${totalCases} cases enter the denominator; any case with a runtime, spend-stop, or transport error is scored as 0 (incorrect).`,
    },
    configurations: {
      [configKey]: {
        publicName: rerankerAttr.publicName,
        architecture: rerankerAttr.architecture,
        readerModel,
        reranker: rerankerAttr.reranker,
        replayMode: 'ingest',
        totalCases,
        passedCases,
        erroredCases,
        missingFromShardsCount: merged.missingCaseIds.length,
        notRunSpendStopCount: merged.notRunCaseIds.length,
        accuracyPct: totalCases > 0 ? Number(((passedCases / totalCases) * 100).toFixed(2)) : 0,
        accuracy: totalCases > 0 ? Number((passedCases / totalCases).toFixed(4)) : 0,
        wilson95Pct: ciToPctPair(wilsonInterval95(passedCases, totalCases)),
        bootstrap95Pct: ciToPctPair(
          bootstrapAccuracyCI(primaryPasses, { resamples: 10_000, seed }),
        ),
        abstentionCases: {
          passed: absPassed,
          total: absItems.length,
          accuracyPct:
            absItems.length > 0 ? Number(((absPassed / absItems.length) * 100).toFixed(2)) : 0,
        },
        dualJudgeAudit: {
          secondaryJudgeModel,
          secondaryPassedCases,
          secondaryAccuracyPct:
            totalCases > 0 ? Number(((secondaryPassedCases / totalCases) * 100).toFixed(2)) : 0,
          strictDualConsensusPassedCases: consensusPassedCases,
          strictDualConsensusAccuracyPct:
            totalCases > 0 ? Number(((consensusPassedCases / totalCases) * 100).toFixed(2)) : 0,
          strictDualConsensusWilson95Pct: ciToPctPair(
            wilsonInterval95(consensusPassedCases, totalCases),
          ),
          rawAgreementCases: rawDualAgreementCases,
          rawAgreementPct:
            totalCases > 0
              ? Number(((rawDualAgreementCases / totalCases) * 100).toFixed(2))
              : 0,
          cohensKappa: computeCohensKappa(primaryPasses, secondaryPasses),
          secondaryJudgeUsd: Number(secondaryJudgeUsd.toFixed(4)),
        },
        crossVendorJudge,
        judgeAdversarialFprAudit: {
          probedCount: sampledFprCases.length,
          abstentionFallbackCount,
          primaryJudge: {
            model: primaryJudgeModel,
            falsePositives: primaryFalsePositives,
            fprPct:
              sampledFprCases.length > 0
                ? Number(((primaryFalsePositives / sampledFprCases.length) * 100).toFixed(2))
                : 0,
            wilson95Pct: ciToPctPair(
              wilsonInterval95(primaryFalsePositives, sampledFprCases.length),
            ),
          },
          secondaryJudge: {
            model: secondaryJudgeModel,
            falsePositives: secondaryFalsePositives,
            fprPct:
              sampledFprCases.length > 0
                ? Number(((secondaryFalsePositives / sampledFprCases.length) * 100).toFixed(2))
                : 0,
            wilson95Pct: ciToPctPair(
              wilsonInterval95(secondaryFalsePositives, sampledFprCases.length),
            ),
          },
          auditUsd: Number(fprAuditUsd.toFixed(4)),
        },
        p50LatencyMs: Math.round(percentile(latenciesAsc, 50)),
        p95LatencyMs: Math.round(percentile(latenciesAsc, 95)),
        meanLatencyMs: Math.round(mean(latenciesAsc)),
        latencyScope: rerankerAttr.latencyScope,
        totalUsd: primaryTotalUsd,
        allInAuditTotalUsd: allInTotalUsd,
        maxUsdCap: suiteCfg.maxUsd,
        costPerCaseUsd:
          totalCases > 0 ? Number((primaryTotalUsd / totalCases).toFixed(4)) : 0,
        costPerCorrectUsd:
          passedCases > 0
            ? Number((primaryTotalUsd / passedCases).toFixed(4))
            : null,
        byCategory,
      },
    },
  };

  if (suiteCfg.outputPath) {
    await writeRunJson(suiteCfg.outputPath, receipt);
  }

  return receipt;
}

export function parseAggregateCliArgs(argv) {
  const args = {
    mode: 'aggregate',
    suite: 'longmemeval-s-unseen',
    shardsDir: '',
    datasetPath: '',
    reader: 'gpt-6.2-sol',
    rerank: 'local',
    embedder: 'text-embedding-3-small',
    primaryJudge: DEFAULT_PRIMARY_JUDGE,
    secondaryJudge: DEFAULT_SECONDARY_JUDGE,
    crossJudge: DEFAULT_CROSS_JUDGE,
    fprProbes: DEFAULT_FPR_PROBES,
    shards: '',
    maxUsd: '',
    outputPath: '',
    agentosVersion: '',
    benchCommit: '',
    writeUnseenIdsPath: '',
    writeShardIdsPath: '',
    shardSpec: '',
  };

  const next = (i, flag) => {
    if (i + 1 >= argv.length) throw new Error(`Flag ${flag} requires a value`);
    return argv[i + 1];
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--write-unseen-ids') {
      args.mode = 'write-unseen-ids';
      args.writeUnseenIdsPath = next(i, a);
      i += 1;
    } else if (a === '--write-shard-ids') {
      args.mode = 'write-shard-ids';
      args.writeShardIdsPath = next(i, a);
      i += 1;
    } else if (a === '--shard-spec') {
      args.shardSpec = next(i, a).trim();
      i += 1;
    } else if (a === '--plan-json') {
      args.mode = 'plan-json';
    } else if (a === '--suite') {
      args.suite = next(i, a).trim();
      i += 1;
    } else if (a === '--shards-dir') {
      args.shardsDir = next(i, a).trim();
      i += 1;
    } else if (a === '--dataset') {
      args.datasetPath = next(i, a).trim();
      i += 1;
    } else if (a === '--reader') {
      args.reader = next(i, a).trim();
      i += 1;
    } else if (a === '--rerank') {
      args.rerank = next(i, a).trim();
      i += 1;
    } else if (a === '--embedder') {
      args.embedder = next(i, a).trim();
      i += 1;
    } else if (a === '--primary-judge') {
      args.primaryJudge = next(i, a).trim();
      i += 1;
    } else if (a === '--secondary-judge') {
      args.secondaryJudge = next(i, a).trim();
      i += 1;
    } else if (a === '--cross-judge') {
      args.crossJudge = next(i, a).trim();
      i += 1;
    } else if (a === '--fpr-probes') {
      args.fprProbes = Number(next(i, a));
      i += 1;
    } else if (a === '--shards') {
      args.shards = next(i, a).trim();
      i += 1;
    } else if (a === '--max-usd') {
      args.maxUsd = next(i, a).trim();
      i += 1;
    } else if (a === '--output') {
      args.outputPath = next(i, a).trim();
      i += 1;
    } else if (a === '--agentos-version') {
      args.agentosVersion = next(i, a).trim();
      i += 1;
    } else if (a === '--bench-commit') {
      args.benchCommit = next(i, a).trim();
      i += 1;
    } else {
      throw new Error(`Unknown CLI flag: ${a}`);
    }
  }
  return args;
}

const isDirectCli =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectCli) {
  (async () => {
    const cli = parseAggregateCliArgs(process.argv.slice(2));
    if (cli.mode === 'write-unseen-ids') {
      await writeRunJson(cli.writeUnseenIdsPath, [...UNSEEN_20_CASE_IDS]);
      return;
    }
    if (cli.mode === 'write-shard-ids') {
      if (!cli.datasetPath || !cli.shardSpec) {
        throw new Error('--write-shard-ids requires --dataset <path> and --shard-spec <idx>/<total>');
      }
      const m = /^([1-9]\d*)\/([1-9]\d*)$/.exec(cli.shardSpec);
      if (!m) throw new Error(`Invalid --shard-spec '${cli.shardSpec}'`);
      const index = Number(m[1]);
      const total = Number(m[2]);
      if (index < 1 || index > total) throw new Error(`Shard index out of bounds: ${cli.shardSpec}`);
      const allowed =
        cli.suite === 'longmemeval-s-unseen' ? [...UNSEEN_20_CASE_IDS] : null;
      let orderedIds;
      if (allowed) {
        orderedIds = allowed;
      } else {
        const lookup = await loadDatasetMetadataFromFile(cli.datasetPath, null);
        orderedIds = [...lookup.keys()];
      }
      const n = orderedIds.length;
      const start = Math.floor(((index - 1) * n) / total);
      const end = Math.floor((index * n) / total);
      await writeRunJson(cli.writeShardIdsPath, orderedIds.slice(start, end));
      return;
    }
    if (cli.mode === 'plan-json') {
      const plan = resolveOptionBSuiteConfig(cli.suite, {
        shards: cli.shards,
        maxUsd: cli.maxUsd,
        outputPath: cli.outputPath,
      });
      process.stdout.write(`${JSON.stringify(plan)}\n`);
      return;
    }

    if (!cli.shardsDir) {
      throw new Error('--shards-dir is required in aggregate mode');
    }
    resolveOptionBRerankerAttribution(cli.rerank, cli.reader);
    const entries = (await fs.readdir(cli.shardsDir))
      .filter((f) => f.endsWith('.json') && !/^shard-ids-/i.test(f))
      .sort()
      .map((f) => path.join(cli.shardsDir, f));
    if (entries.length === 0) {
      throw new Error(`No shard JSON files found under ${cli.shardsDir}`);
    }

    let detectedAgentosVersion = cli.agentosVersion;
    if (!detectedAgentosVersion) {
      try {
        const pkg = JSON.parse(
          readFileSync(path.join(REPO_ROOT, 'node_modules/@framers/agentos/package.json'), 'utf8'),
        );
        detectedAgentosVersion = pkg.version ?? '0.21.9';
      } catch {
        detectedAgentosVersion = '0.21.9';
      }
    }

    const receipt = await aggregateOptionBRun({
      suite: cli.suite,
      shardFiles: entries,
      datasetPath: cli.datasetPath || null,
      readerModel: cli.reader,
      rerankMode: cli.rerank,
      embedderModel: cli.embedder,
      primaryJudgeModel: cli.primaryJudge,
      secondaryJudgeModel: cli.secondaryJudge,
      crossJudgeModel: cli.crossJudge,
      fprProbes: cli.fprProbes,
      shards: cli.shards,
      maxUsd: cli.maxUsd,
      outputPath: cli.outputPath,
      agentosVersion: detectedAgentosVersion,
      benchCommit: cli.benchCommit || null,
    });

    const cfgObj = Object.values(receipt.configurations)[0];
    process.stderr.write(
      `[aggregate-longmemeval-option-b] ${receipt.suite}: ${cfgObj.passedCases}/${cfgObj.totalCases} (${cfgObj.accuracyPct}%), dual-judge kappa=${cfgObj.dualJudgeAudit.cohensKappa}, FPR=${cfgObj.judgeAdversarialFprAudit.primaryJudge.fprPct}%, totalUsd=$${cfgObj.allInAuditTotalUsd}\n`,
    );
  })().catch((err) => {
    process.stderr.write(
      `[aggregate-longmemeval-option-b] ERROR: ${err?.stack || err?.message || err}\n`,
    );
    process.exitCode = 1;
  });
}
