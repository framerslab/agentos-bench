/**
 * @file vendorContract.ts
 * @description Shared CLI, manifest, and run-JSON contract for external vendor
 * reproduction adapters under `vendors/`.
 *
 * Ensures every vendor adapter (Mem0, Mastra, Zep/Graphiti, ElizaOS, Letta, and future additions)
 * exposes identical CLI flags, reads `--ids-file` identically, and emits run JSON
 * directly consumable by {@link compareRuns} and cross-grading scripts.
 *
 * @module agentos-bench/vendors/vendorContract
 */

import type { BenchResult } from '../core/IBenchmark.js';

/** Default models shared across vendor adapters for apples-to-apples runs. */
export const VENDOR_DEFAULT_MODELS = {
  reader: 'gpt-6.3-astra',
  embedder: 'text-embedding-3-small',
  judge: 'gpt-6.3-astra',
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
  id: 'mem0' | 'mastra' | 'zep-graphiti' | 'elizaos' | 'letta';
  dir: string;
  runtime: 'node' | 'python';
  entrypoint: string;
  manifest: string;
  readme: string;
  requiredPackages: readonly string[];
  requiredEnvVars: readonly string[];
  optionalEnvVars: readonly string[];
}

/** Canonical registry of the vendor reproduction adapters. */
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
  {
    id: 'elizaos',
    dir: 'vendors/elizaos',
    runtime: 'node',
    entrypoint: 'vendors/elizaos/run-elizaos.mjs',
    manifest: 'vendors/elizaos/package.json',
    readme: 'vendors/elizaos/README.md',
    requiredPackages: ['@elizaos/core', 'openai'],
    requiredEnvVars: ['OPENAI_API_KEY'],
    optionalEnvVars: [],
  },
  {
    id: 'letta',
    dir: 'vendors/letta',
    runtime: 'node',
    entrypoint: 'vendors/letta/run-letta.mjs',
    manifest: 'vendors/letta/package.json',
    readme: 'vendors/letta/README.md',
    requiredPackages: ['@letta-ai/letta-client', 'openai'],
    requiredEnvVars: ['OPENAI_API_KEY'],
    optionalEnvVars: ['LETTA_BASE_URL', 'LETTA_API_KEY'],
  },
] as const;

/** Per-case output emitted by every vendor adapter. */
export interface VendorCaseOutput {
  caseId: string;
  type: string;
  question: string;
  expected: string;
  actualOutput: string;
  dry?: boolean;
  score: number | null;
  passed: boolean | null;
  graded?: boolean;
  latencyMs: number;
  ingestLatencyMs: number | null;
  queryLatencyMs: number | null;
  tokensIn: number;
  tokensOut: number;
  usd: number;
  vendorSdkUsd?: number;
  judgeUsd: number;
  judgeTokens: number;
  error?: string;
  judgeError?: string;
  metadata?: Record<string, unknown>;
}

/** Run JSON shape emitted by every vendor adapter (structurally compatible with {@link BenchResult} when graded). */
export interface VendorRunOutput {
  benchmarkId: string;
  benchmarkVersion: string;
  vendor: string;
  vendorSource: string;
  gradingStatus?: 'graded' | 'partial' | 'ungraded';
  runStatus?: 'partial' | 'complete';
  costCompleteness?: 'complete' | 'partial';
  config: Record<string, unknown>;
  totalCases: number;
  scoredCases?: number;
  dryCases?: number;
  passedCases: number | null;
  ungradedCases?: number;
  errorCases?: number;
  accuracy: number | null;
  avgScore: number | null;
  scoreStdDev: number | null;
  totalReaderTokens: number;
  totalVendorSdkTokens?: number;
  totalUsd: number;
  totalAdapterUsd?: number;
  totalJudgeUsd?: number;
  costPerCorrect: number | null;
  avgLatencyMs: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  avgIngestLatencyMs?: number | null;
  p50IngestLatencyMs?: number | null;
  p95IngestLatencyMs?: number | null;
  avgQueryLatencyMs?: number | null;
  p50QueryLatencyMs?: number | null;
  p95QueryLatencyMs?: number | null;
  byType: Record<string, { n: number; accuracy: number | null; avgScore: number | null }>;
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
 * contract so it can be diffed with `compareRuns` (when graded) and cross-graded.
 * Returns a list of human-readable error strings (empty array = valid).
 */
export function validateVendorRunOutput(run: unknown): string[] {
  const errors: string[] = [];
  if (!run || typeof run !== 'object' || Array.isArray(run)) {
    return ['Run output must be a non-null JSON object.'];
  }

  const r = run as Record<string, unknown>;
  const gradingStatus =
    typeof r.gradingStatus === 'string'
      ? r.gradingStatus
      : (r.config as Record<string, unknown> | undefined)?.skipJudge === true
        ? 'ungraded'
        : 'graded';
  if (!['graded', 'partial', 'ungraded'].includes(gradingStatus)) {
    errors.push(`Field "gradingStatus" must be one of "graded", "partial", or "ungraded".`);
  }
  const isFullyGraded = gradingStatus === 'graded';

  const alwaysNumericFields = [
    'totalCases',
    'totalReaderTokens',
    'totalUsd',
    'avgLatencyMs',
    'p50LatencyMs',
    'p95LatencyMs',
  ] as const;

  for (const field of alwaysNumericFields) {
    if (typeof r[field] !== 'number' || !Number.isFinite(r[field] as number) || (r[field] as number) < 0) {
      errors.push(`Field "${field}" must be a non-negative finite number.`);
    }
  }

  const gradeNumericFields = ['passedCases', 'accuracy', 'avgScore', 'scoreStdDev', 'costPerCorrect'] as const;
  for (const field of gradeNumericFields) {
    const val = r[field];
    if (isFullyGraded) {
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        errors.push(`Field "${field}" must be a finite number.`);
      }
    } else if (val !== null && (typeof val !== 'number' || !Number.isFinite(val))) {
      errors.push(`Field "${field}" must be a finite number or null for ungraded/partial runs.`);
    }
  }

  for (const strField of ['benchmarkId', 'benchmarkVersion', 'vendor', 'vendorSource', 'startedAt', 'completedAt'] as const) {
    if (typeof r[strField] !== 'string' || (r[strField] as string).length === 0) {
      errors.push(`Field "${strField}" must be a non-empty string.`);
    }
  }
  if (!r.config || typeof r.config !== 'object' || Array.isArray(r.config)) {
    errors.push('Field "config" must be a plain object.');
  }

  if (!r.byType || typeof r.byType !== 'object' || Array.isArray(r.byType)) {
    errors.push('Field "byType" must be a plain object.');
  } else {
    for (const [typeKey, entry] of Object.entries(r.byType as Record<string, unknown>)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        errors.push(`byType["${typeKey}"] must be an object.`);
        continue;
      }
      const row = entry as Record<string, unknown>;
      if (typeof row.n !== 'number' || !Number.isInteger(row.n) || row.n < 0) {
        errors.push(`byType["${typeKey}"].n must be a non-negative integer.`);
      }
      for (const metric of ['accuracy', 'avgScore'] as const) {
        const val = row[metric];
        if (isFullyGraded) {
          if (typeof val !== 'number' || !Number.isFinite(val)) {
            errors.push(`byType["${typeKey}"].${metric} must be a finite number.`);
          }
        } else if (val !== null && (typeof val !== 'number' || !Number.isFinite(val))) {
          errors.push(`byType["${typeKey}"].${metric} must be a finite number or null.`);
        }
      }
    }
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
  let scoredCount = 0;
  for (let i = 0; i < cases.length; i += 1) {
    const c = cases[i];
    if (!c || typeof c !== 'object' || Array.isArray(c)) {
      errors.push(`cases[${i}] must be an object.`);
      continue;
    }
    const isDry = c.dry === true || (c.metadata as Record<string, unknown> | undefined)?.dry === true;
    if (!isDry) scoredCount += 1;

    if (typeof c.caseId !== 'string' || !c.caseId) {
      errors.push(`cases[${i}].caseId must be a non-empty string.`);
    } else if (seenIds.has(c.caseId)) {
      errors.push(`Duplicate caseId "${c.caseId}" in cases array.`);
    } else {
      seenIds.add(c.caseId);
    }
    if (typeof c.type !== 'string' || c.type.length === 0) {
      errors.push(`cases[${i}].type must be a non-empty string.`);
    }
    if (typeof c.question !== 'string' || c.question.length === 0) {
      errors.push(`cases[${i}].question must be a non-empty string.`);
    }
    if (typeof c.expected !== 'string') {
      errors.push(`cases[${i}].expected must be a string.`);
    }
    if (typeof c.actualOutput !== 'string') {
      errors.push(`cases[${i}].actualOutput must be a string.`);
    }

    const caseGraded = !isDry && (isFullyGraded || c.graded === true);
    if (caseGraded) {
      if (typeof c.passed !== 'boolean') {
        errors.push(`cases[${i}].passed must be a boolean.`);
      } else if (c.passed) {
        passedCount += 1;
      }
      if (typeof c.score !== 'number' || !Number.isFinite(c.score)) {
        errors.push(`cases[${i}].score must be a finite number.`);
      }
    } else {
      if (c.passed !== null && typeof c.passed !== 'boolean') {
        errors.push(`cases[${i}].passed must be a boolean or null for ungraded cases.`);
      } else if (!isDry && c.passed === true) {
        passedCount += 1;
      }
      if (c.score !== null && (typeof c.score !== 'number' || !Number.isFinite(c.score))) {
        errors.push(`cases[${i}].score must be a finite number or null for ungraded cases.`);
      }
    }

    for (const numField of ['latencyMs', 'tokensIn', 'tokensOut', 'usd', 'judgeUsd', 'judgeTokens'] as const) {
      if (typeof c[numField] !== 'number' || !Number.isFinite(c[numField] as number) || (c[numField] as number) < 0) {
        errors.push(`cases[${i}].${numField} must be a non-negative finite number.`);
      }
    }
    for (const phaseField of ['ingestLatencyMs', 'queryLatencyMs'] as const) {
      const val = c[phaseField];
      if (val !== null && (typeof val !== 'number' || !Number.isFinite(val) || val < 0)) {
        errors.push(`cases[${i}].${phaseField} must be a non-negative finite number or null.`);
      }
    }
  }

  if (isFullyGraded) {
    if (typeof r.passedCases === 'number' && r.passedCases !== passedCount) {
      errors.push(`passedCases (${r.passedCases}) does not match count of passed cases (${passedCount}).`);
    }
    if (
      scoredCount > 0 &&
      typeof r.accuracy === 'number' &&
      Math.abs(r.accuracy - passedCount / scoredCount) > 1e-9
    ) {
      errors.push(`accuracy (${r.accuracy}) does not match passedCases / scoredCases (${passedCount / scoredCount}).`);
    }
  }

  return errors;
}

/**
 * Narrow a validated, fully graded {@link VendorRunOutput} into a {@link BenchResult}
 * for direct comparison via `compareRuns(baseline, challenger)`.
 */
export function asBenchResult(run: VendorRunOutput): BenchResult {
  const errors = validateVendorRunOutput(run);
  if (errors.length > 0) {
    throw new Error(`Invalid vendor run output: ${errors.join('; ')}`);
  }
  const gradingStatus =
    run.gradingStatus ?? ((run.config as { skipJudge?: unknown })?.skipJudge === true ? 'ungraded' : 'graded');
  if (gradingStatus !== 'graded') {
    throw new Error(
      `Cannot convert vendor run "${run.vendor}" to BenchResult: gradingStatus is "${gradingStatus}". Regrade all cases before comparing.`,
    );
  }
  return run as unknown as BenchResult;
}
