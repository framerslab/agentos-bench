/**
 * @file vendorContract.ts
 * @description Shared CLI, manifest, and run-JSON contract for external vendor
 * reproduction adapters under `vendors/`.
 *
 * Ensures every vendor adapter (Mem0, Mastra, Zep/Graphiti, and future additions)
 * exposes identical CLI flags, reads `--ids-file` identically, and emits run JSON
 * directly consumable by {@link compareRuns} and cross-grading scripts.
 *
 * @module agentos-bench/vendors/vendorContract
 */

import type { BenchResult } from '../core/IBenchmark.js';

/** Default models shared across vendor adapters for apples-to-apples runs. */
export const VENDOR_DEFAULT_MODELS = {
  reader: 'gpt-6.2-sol',
  embedder: 'text-embedding-3-small',
  judge: 'gpt-6.2-sol',
} as const;

/** CLI flags every LongMemEval-S vendor adapter must accept. */
export const REQUIRED_VENDOR_CLI_FLAGS = [
  '--dataset',
  '--ids-file',
  '--limit',
  '--reader',
  '--embedder',
  '--judge-model',
  '--skip-judge',
  '--output',
] as const;

/** Static manifest descriptor for a vendor reproduction adapter. */
export interface VendorAdapterDescriptor {
  id: 'mem0' | 'mastra' | 'zep-graphiti';
  dir: string;
  runtime: 'node' | 'python';
  entrypoint: string;
  manifest: string;
  readme: string;
  requiredPackages: readonly string[];
  requiredEnvVars: readonly string[];
  optionalEnvVars: readonly string[];
}

/** Canonical registry of the three vendor reproduction adapters. */
export const VENDOR_ADAPTERS: readonly VendorAdapterDescriptor[] = [
  {
    id: 'mem0',
    dir: 'vendors/mem0',
    runtime: 'node',
    entrypoint: 'vendors/mem0/run-mem0.mjs',
    manifest: 'vendors/mem0/package.json',
    readme: 'vendors/mem0/README.md',
    requiredPackages: ['mem0ai', 'openai'],
    requiredEnvVars: ['OPENAI_API_KEY'],
    optionalEnvVars: ['MEM0_API_KEY'],
  },
  {
    id: 'mastra',
    dir: 'vendors/mastra',
    runtime: 'node',
    entrypoint: 'vendors/mastra/run-mastra.mjs',
    manifest: 'vendors/mastra/package.json',
    readme: 'vendors/mastra/README.md',
    requiredPackages: ['@mastra/core', '@mastra/memory', '@mastra/libsql', 'openai'],
    requiredEnvVars: ['OPENAI_API_KEY'],
    optionalEnvVars: [],
  },
  {
    id: 'zep-graphiti',
    dir: 'vendors/zep-graphiti',
    runtime: 'python',
    entrypoint: 'vendors/zep-graphiti/run_graphiti.py',
    manifest: 'vendors/zep-graphiti/requirements.txt',
    readme: 'vendors/zep-graphiti/README.md',
    requiredPackages: ['graphiti-core', 'openai'],
    requiredEnvVars: ['OPENAI_API_KEY'],
    optionalEnvVars: ['NEO4J_URI', 'NEO4J_USER', 'NEO4J_PASSWORD', 'FALKORDB_HOST', 'FALKORDB_PORT'],
  },
] as const;

/** Per-case output emitted by every vendor adapter. */
export interface VendorCaseOutput {
  caseId: string;
  type: string;
  question: string;
  expected: string;
  actualOutput: string;
  score: number;
  passed: boolean;
  latencyMs: number;
  ingestLatencyMs: number;
  queryLatencyMs: number;
  tokensIn: number;
  tokensOut: number;
  usd: number;
  judgeUsd: number;
  judgeTokens: number;
  metadata?: Record<string, unknown>;
}

/** Run JSON shape emitted by every vendor adapter (structurally compatible with {@link BenchResult}). */
export interface VendorRunOutput {
  benchmarkId: string;
  benchmarkVersion: string;
  vendor: string;
  vendorSource: string;
  config: Record<string, unknown>;
  totalCases: number;
  passedCases: number;
  accuracy: number;
  avgScore: number;
  scoreStdDev: number;
  totalReaderTokens: number;
  totalUsd: number;
  totalJudgeUsd?: number;
  costPerCorrect: number;
  avgLatencyMs: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  avgIngestLatencyMs?: number;
  p50IngestLatencyMs?: number;
  p95IngestLatencyMs?: number;
  byType: Record<string, { n: number; accuracy: number; avgScore: number }>;
  cases: VendorCaseOutput[];
  startedAt: string;
  completedAt: string;
}

/**
 * Parse an `--ids-file` body (JSON array, `{ tuning: [...] }`, `{ ids: [...] }`,
 * or newline-separated IDs with optional `#` comments). Deduplicates while
 * preserving order.
 */
export function parseIdsContent(rawText: string, sourceLabel = '--ids-file'): string[] {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error(`${sourceLabel}: file is empty.`);
  }

  let ids: unknown;
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      ids = parsed;
    } else if (parsed && typeof parsed === 'object') {
      const obj = parsed as { tuning?: unknown; ids?: unknown };
      ids = Array.isArray(obj.tuning) ? obj.tuning : obj.ids;
    }
    if (
      !Array.isArray(ids) ||
      ids.length === 0 ||
      !ids.every((id) => typeof id === 'string' && id.trim().length > 0)
    ) {
      throw new Error(
        `${sourceLabel}: expected a non-empty JSON array of case IDs, or an object with a "tuning" or "ids" array.`,
      );
    }
    return [...new Set((ids as string[]).map((id) => id.trim()))];
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));

  if (lines.length === 0) {
    throw new Error(`${sourceLabel}: no case IDs found.`);
  }
  return [...new Set(lines)];
}

/**
 * Validate that a parsed run JSON satisfies the shared `agentos-bench` vendor
 * contract so it can be diffed with `compareRuns` and cross-graded.
 * Returns a list of human-readable error strings (empty array = valid).
 */
export function validateVendorRunOutput(run: unknown): string[] {
  const errors: string[] = [];
  if (!run || typeof run !== 'object') {
    return ['Run output must be a non-null JSON object.'];
  }

  const r = run as Record<string, unknown>;
  const numericFields = [
    'totalCases',
    'passedCases',
    'accuracy',
    'avgScore',
    'totalUsd',
    'costPerCorrect',
    'avgLatencyMs',
    'p50LatencyMs',
    'p95LatencyMs',
  ] as const;

  for (const field of numericFields) {
    if (typeof r[field] !== 'number' || !Number.isFinite(r[field] as number)) {
      errors.push(`Field "${field}" must be a finite number.`);
    }
  }

  if (typeof r.benchmarkId !== 'string' || r.benchmarkId.length === 0) {
    errors.push('Field "benchmarkId" must be a non-empty string.');
  }
  if (typeof r.vendor !== 'string' || r.vendor.length === 0) {
    errors.push('Field "vendor" must be a non-empty string.');
  }
  if (!r.byType || typeof r.byType !== 'object' || Array.isArray(r.byType)) {
    errors.push('Field "byType" must be a plain object.');
  }
  if (!Array.isArray(r.cases)) {
    errors.push('Field "cases" must be an array.');
    return errors;
  }

  const cases = r.cases as Array<Record<string, unknown>>;
  if (typeof r.totalCases === 'number' && r.totalCases !== cases.length) {
    errors.push(`totalCases (${r.totalCases}) does not match cases.length (${cases.length}).`);
  }

  const seenIds = new Set<string>();
  let passedCount = 0;
  for (let i = 0; i < cases.length; i += 1) {
    const c = cases[i];
    if (!c || typeof c !== 'object') {
      errors.push(`cases[${i}] must be an object.`);
      continue;
    }
    if (typeof c.caseId !== 'string' || !c.caseId) {
      errors.push(`cases[${i}].caseId must be a non-empty string.`);
    } else if (seenIds.has(c.caseId)) {
      errors.push(`Duplicate caseId "${c.caseId}" in cases array.`);
    } else {
      seenIds.add(c.caseId);
    }
    if (typeof c.actualOutput !== 'string') {
      errors.push(`cases[${i}].actualOutput must be a string.`);
    }
    if (typeof c.passed !== 'boolean') {
      errors.push(`cases[${i}].passed must be a boolean.`);
    } else if (c.passed) {
      passedCount += 1;
    }
    for (const numField of ['latencyMs', 'ingestLatencyMs', 'queryLatencyMs', 'tokensIn', 'tokensOut', 'usd'] as const) {
      if (typeof c[numField] !== 'number' || !Number.isFinite(c[numField] as number) || (c[numField] as number) < 0) {
        errors.push(`cases[${i}].${numField} must be a non-negative finite number.`);
      }
    }
  }

  if (typeof r.passedCases === 'number' && r.passedCases !== passedCount) {
    errors.push(`passedCases (${r.passedCases}) does not match count of passed cases (${passedCount}).`);
  }
  if (
    typeof r.totalCases === 'number' &&
    r.totalCases > 0 &&
    typeof r.accuracy === 'number' &&
    Math.abs(r.accuracy - passedCount / r.totalCases) > 1e-9
  ) {
    errors.push(`accuracy (${r.accuracy}) does not match passedCases / totalCases (${passedCount / r.totalCases}).`);
  }

  return errors;
}

/**
 * Narrow a validated {@link VendorRunOutput} into a {@link BenchResult} for
 * direct comparison via `compareRuns(baseline, challenger)`.
 */
export function asBenchResult(run: VendorRunOutput): BenchResult {
  const errors = validateVendorRunOutput(run);
  if (errors.length > 0) {
    throw new Error(`Invalid vendor run output: ${errors.join('; ')}`);
  }
  return run as unknown as BenchResult;
}
