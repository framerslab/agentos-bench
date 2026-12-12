/**
 * @file vendorAdapters.contract.spec.ts
 * @description Offline contract tests for the Mem0, Mastra, and Zep/Graphiti
 * LongMemEval-S vendor reproduction adapters.
 *
 * Verifies adapter manifests, dependency isolation from root `package.json`,
 * README documentation & maintainer PR invitation, shared CLI flags, pricing
 * parity with `CostTracker`, verbatim LongMemEval judge rubric parity, and
 * `BenchResult` / `compareRuns` run-JSON compatibility — without making any
 * live network calls.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MODEL_PRICES } from '../src/core/CostTracker.js';
import { compareRuns } from '../src/core/compareRuns.js';
import type { BenchResult } from '../src/core/IBenchmark.js';
import {
  buildJudgePrompt as rootBuildJudgePrompt,
  parseJudgeReply as rootParseJudgeReply,
  RUBRIC_VERSION as ROOT_RUBRIC_VERSION,
  type LongMemEvalQuestionType,
} from '../src/judges/rubrics/longmemeval.js';
import { READER_PROMPT_VERSION } from '../src/benchmarks/longmemeval/readerPrompt.js';
import {
  asBenchResult,
  parseIdsContent,
  REQUIRED_VENDOR_CLI_FLAGS,
  validateVendorRunOutput,
  VENDOR_ADAPTERS,
  VENDOR_DEFAULT_MODELS,
} from '../src/vendors/vendorContract.js';
// @ts-expect-error — plain ESM module outside tsconfig rootDir
import * as harness from '../vendors/_shared/harness.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function readRepoFile(relPath: string): Promise<string> {
  return fs.readFile(path.join(REPO_ROOT, relPath), 'utf8');
}

describe('Vendor reproduction adapters — manifests, isolation, and READMEs', () => {
  it('keeps root package.json completely free of vendor SDK dependencies', async () => {
    const rootPkg = JSON.parse(await readRepoFile('package.json')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    const allRootDeps = new Set([
      ...Object.keys(rootPkg.dependencies ?? {}),
      ...Object.keys(rootPkg.devDependencies ?? {}),
      ...Object.keys(rootPkg.optionalDependencies ?? {}),
    ]);

    for (const forbidden of ['mem0ai', '@mastra/core', '@mastra/memory', '@mastra/libsql', 'graphiti-core']) {
      expect(allRootDeps.has(forbidden)).toBe(false);
    }
  });

  it('ships isolated manifests, entrypoints, and READMEs for Mem0, Mastra, and Zep/Graphiti', async () => {
    expect(VENDOR_ADAPTERS.map((a) => a.id)).toEqual(['mem0', 'mastra', 'zep-graphiti']);

    for (const adapter of VENDOR_ADAPTERS) {
      const manifestRaw = await readRepoFile(adapter.manifest);
      const entryRaw = await readRepoFile(adapter.entrypoint);
      const readmeRaw = await readRepoFile(adapter.readme);

      if (adapter.runtime === 'node') {
        const pkg = JSON.parse(manifestRaw) as {
          private?: boolean;
          type?: string;
          dependencies?: Record<string, string>;
        };
        expect(pkg.private).toBe(true);
        expect(pkg.type).toBe('module');
        for (const dep of adapter.requiredPackages) {
          expect(pkg.dependencies?.[dep]).toBeTruthy();
        }
      } else {
        for (const dep of adapter.requiredPackages) {
          expect(manifestRaw).toContain(dep);
        }
      }

      // Every entrypoint must support every shared CLI flag and default model
      for (const flag of REQUIRED_VENDOR_CLI_FLAGS) {
        expect(entryRaw).toContain(flag);
      }
      if (adapter.runtime === 'node') {
        expect(entryRaw).toContain('DEFAULT_READER_MODEL');
        expect(entryRaw).toContain('DEFAULT_EMBEDDER_MODEL');
        expect(entryRaw).toContain('DEFAULT_JUDGE_MODEL');
        expect(harness.DEFAULT_READER_MODEL).toBe(VENDOR_DEFAULT_MODELS.reader);
        expect(harness.DEFAULT_EMBEDDER_MODEL).toBe(VENDOR_DEFAULT_MODELS.embedder);
        expect(harness.DEFAULT_JUDGE_MODEL).toBe(VENDOR_DEFAULT_MODELS.judge);
      } else {
        expect(entryRaw).toContain(VENDOR_DEFAULT_MODELS.reader);
        expect(entryRaw).toContain(VENDOR_DEFAULT_MODELS.embedder);
        expect(entryRaw).toContain(VENDOR_DEFAULT_MODELS.judge);
      }

      // No hardcoded OpenAI or vendor secrets
      expect(entryRaw).not.toMatch(/sk-[A-Za-z0-9_-]{20,}/);
      expect(entryRaw).not.toMatch(/m0-[A-Za-z0-9_-]{20,}/);

      // Required env var error handling present
      for (const envVar of adapter.requiredEnvVars) {
        expect(entryRaw).toContain(envVar);
        expect(readmeRaw).toContain(envVar);
      }

      // README documents all CLI flags and explicitly invites upstream maintainer PRs
      for (const flag of REQUIRED_VENDOR_CLI_FLAGS) {
        expect(readmeRaw).toContain(flag);
      }
      expect(readmeRaw.toLowerCase()).toMatch(/maintainer.*pull request|pull request.*maintainer|upstream maintainers/);
    }
  });

  it('documents all three new adapters in vendors/README.md and root README.md', async () => {
    const vendorsReadme = await readRepoFile('vendors/README.md');
    const rootReadme = await readRepoFile('README.md');

    for (const dir of ['vendors/mem0/', 'vendors/mastra/', 'vendors/zep-graphiti/']) {
      expect(rootReadme).toContain(dir);
    }
    for (const label of ['mem0', 'mastra', 'zep-graphiti']) {
      expect(vendorsReadme).toContain(label);
    }
    expect(vendorsReadme).toContain('claude-sonnet-5-5');
    expect(vendorsReadme.toLowerCase()).toContain('pull request');
  });

  it('keeps Python Graphiti adapter aligned with per-case isolation and env backends', async () => {
    const py = await readRepoFile('vendors/zep-graphiti/run_graphiti.py');
    expect(py).toContain('NEO4J_URI');
    expect(py).toContain('NEO4J_USER');
    expect(py).toContain('NEO4J_PASSWORD');
    expect(py).toContain('FALKORDB_HOST');
    expect(py).toContain('group_id=');
    expect(py).toContain('add_episode');
    expect(py).toContain('build_v11_reader_prompt');
    expect(py).toContain('get_anscheck_prompt');
    expect(py).toContain('bootstrap_ci');
    // Every key in CostTracker MODEL_PRICES is mirrored in run_graphiti.py
    for (const model of Object.keys(MODEL_PRICES)) {
      expect(py).toContain(`"${model}"`);
    }
  });
});

describe('Shared vendor harness — pricing, prompts, rubrics, and CLI contract', () => {
  it('mirrors every model price in CostTracker.MODEL_PRICES exactly', () => {
    for (const [model, price] of Object.entries(MODEL_PRICES)) {
      expect(harness.MODEL_PRICES[model]).toEqual(price);
    }
    expect(harness.computeUsd('gpt-6.2-sol', 1000, 500)).toBeCloseTo(0.002 + 0.005, 10);
    expect(harness.computeUsd('gpt-4o-2024-08-06', 1000, 1000)).toBeCloseTo(0.0125, 10);
    expect(harness.computeUsd('text-embedding-3-small', 10_000, 0)).toBeCloseTo(0.0002, 10);
  });

  it('parses shared CLI flags with expected defaults and rejects bad inputs', () => {
    const parsed = harness.parseVendorArgs([
      '--dataset',
      '/tmp/lme.json',
      '--ids-file',
      '/tmp/ids.txt',
      '--limit',
      '10',
      '--skip-judge',
      '--output',
      '/tmp/out.json',
    ]);
    expect(parsed.dataset).toBe('/tmp/lme.json');
    expect(parsed.idsFile).toBe('/tmp/ids.txt');
    expect(parsed.limit).toBe(10);
    expect(parsed.reader).toBe('gpt-6.2-sol');
    expect(parsed.embedder).toBe('text-embedding-3-small');
    expect(parsed.judgeModel).toBe('gpt-6.2-sol');
    expect(parsed.skipJudge).toBe(true);
    expect(parsed.output).toBe('/tmp/out.json');

    expect(() => harness.parseVendorArgs(['--unknown-flag'])).toThrow(/Unknown CLI flag/);
    expect(() => harness.parseVendorArgs(['--limit', '0'])).toThrow(/positive integer/);
  });

  it('parses --ids-file in JSON array, { tuning }, and newline-separated formats', () => {
    expect(parseIdsContent('["q2", "q1", "q2"]')).toEqual(['q2', 'q1']);
    expect(parseIdsContent('{"tuning": ["a", "b"]}')).toEqual(['a', 'b']);
    expect(parseIdsContent('# comment\n\nq3\nq1\nq3\n')).toEqual(['q3', 'q1']);
    expect(harness.parseIdsFileContent('["q2", "q1", "q2"]')).toEqual(['q2', 'q1']);
    expect(harness.parseIdsFileContent('{"tuning": ["a", "b"]}')).toEqual(['a', 'b']);
    expect(harness.parseIdsFileContent('# header\nq3\nq1\n')).toEqual(['q3', 'q1']);

    // Failing inputs: empty file and empty array must throw
    expect(() => parseIdsContent('   ')).toThrow(/empty/i);
    expect(() => parseIdsContent('[]')).toThrow(/non-empty/i);
    expect(() => harness.parseIdsFileContent('# only comment')).toThrow(/no case IDs/i);
  });

  it('loads LongMemEval datasets in both haystack_sessions and flat sessions shapes and filters by --ids-file', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-bench-vendor-test-'));
    try {
      const datasetPath = path.join(tmpDir, 'mini_lme.json');
      const idsPath = path.join(tmpDir, 'ids.txt');
      await fs.writeFile(
        datasetPath,
        JSON.stringify([
          {
            question_id: 'q1',
            question_type: 'temporal-reasoning',
            question: 'How many days ago did I run?',
            answer: 14,
            question_date: '2023/06/01 (Thu) 10:00',
            haystack_session_ids: ['s1'],
            haystack_dates: ['2023/05/18 (Thu) 09:00'],
            haystack_sessions: [[{ role: 'user', content: 'I ran 5k today.' }]],
          },
          {
            question_id: 'q2_abs',
            question_type: 'single-session-user',
            question: 'What is my dog name?',
            answer: 'Not mentioned in conversation.',
            question_date: '2023/06/02 (Fri) 11:00',
            sessions: [
              {
                session_id: 's2',
                sessions_date: '2023/05/19 (Fri) 08:00',
                session: [{ role: 'user', content: 'I own a cat named Miso.' }],
              },
            ],
          },
        ]),
      );
      await fs.writeFile(idsPath, 'q2_abs\nq1\n');

      const filtered = await harness.loadLongMemEvalCases(datasetPath, { idsFile: idsPath });
      expect(filtered.map((c: { id: string }) => c.id)).toEqual(['q2_abs', 'q1']);
      expect(filtered[0].abstention).toBe(true);
      expect(filtered[0].haystack[0].sessionId).toBe('s2');
      expect(filtered[1].expected).toBe('14');
      expect(filtered[1].abstention).toBe(false);

      const limited = await harness.loadLongMemEvalCases(datasetPath, { idsFile: idsPath, limit: 1 });
      expect(limited).toHaveLength(1);
      expect(limited[0].id).toBe('q2_abs');

      // Missing ID must fail loudly rather than shrinking silently
      const badIdsPath = path.join(tmpDir, 'bad_ids.json');
      await fs.writeFile(badIdsPath, '["q1", "does-not-exist"]');
      await expect(
        harness.loadLongMemEvalCases(datasetPath, { idsFile: badIdsPath }),
      ).rejects.toThrow(/not found in dataset/);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('matches LongMemEval upstream judge rubrics byte-for-byte across all question types', () => {
    expect(harness.RUBRIC_VERSION).toBe(ROOT_RUBRIC_VERSION);
    expect(harness.READER_PROMPT_VERSION).toBe(READER_PROMPT_VERSION);

    const types: LongMemEvalQuestionType[] = [
      'single-session-user',
      'single-session-assistant',
      'multi-session',
      'temporal-reasoning',
      'knowledge-update',
      'single-session-preference',
      'abstention',
    ];

    for (const t of types) {
      const expected = rootBuildJudgePrompt(t, 'Q?', 'Gold', 'Model');
      const actual = harness.buildJudgePrompt(t, 'Q?', 'Gold', 'Model', t === 'abstention');
      expect(actual).toBe(expected);
    }

    for (const reply of ['Yes', 'yes.', 'No, missing detail', 'no']) {
      expect(harness.parseJudgeReply(reply)).toEqual(rootParseJudgeReply(reply));
    }
  });

  it('builds GPT-6 / GPT-5 vs GPT-4 chat completion parameters matching createReader.ts', () => {
    const sol = harness.buildChatCompletionParams({
      model: 'gpt-6.2-sol',
      system: 'sys',
      user: 'hi',
      maxTokens: 256,
    });
    expect(sol.max_completion_tokens).toBe(2048);
    expect(sol.reasoning_effort).toBe('low');
    expect(sol.max_tokens).toBeUndefined();
    expect(sol.temperature).toBeUndefined();

    const luna = harness.buildChatCompletionParams({
      model: 'gpt-6-luna',
      user: 'hi',
      maxTokens: 16,
    });
    expect(luna.max_completion_tokens).toBe(16);
    expect(luna.reasoning_effort).toBe('none');

    const gpt4o = harness.buildChatCompletionParams({
      model: 'gpt-4o',
      user: 'hi',
      maxTokens: 256,
      temperature: 0,
    });
    expect(gpt4o.max_tokens).toBe(256);
    expect(gpt4o.temperature).toBe(0);
    expect(gpt4o.reasoning_effort).toBeUndefined();
  });

  it('emits run JSON that validates cleanly and plugs directly into compareRuns()', () => {
    const vendorRun = harness.aggregateVendorRun({
      vendor: 'mem0',
      vendorSource: 'https://github.com/mem0ai/mem0',
      config: { reader: 'gpt-6.2-sol', embedder: 'text-embedding-3-small', judge: 'gpt-6.2-sol' },
      startedAt: '2026-12-12T00:00:00.000Z',
      completedAt: '2026-12-12T00:01:00.000Z',
      bootstrapResamples: 200,
      cases: [
        {
          caseId: 'c1',
          type: 'single-session-user',
          question: 'Q1',
          expected: 'A1',
          actualOutput: 'Answer: A1',
          score: 1,
          passed: true,
          latencyMs: 320,
          ingestLatencyMs: 900,
          queryLatencyMs: 320,
          tokensIn: 500,
          tokensOut: 40,
          usd: 0.0014,
          judgeUsd: 0.0002,
          judgeTokens: 100,
          metadata: { caseType: 'single-session-user' },
        },
        {
          caseId: 'c2',
          type: 'temporal-reasoning',
          question: 'Q2',
          expected: '10 days',
          actualOutput: 'Answer: 5 days',
          score: 0,
          passed: false,
          latencyMs: 480,
          ingestLatencyMs: 1100,
          queryLatencyMs: 480,
          tokensIn: 600,
          tokensOut: 50,
          usd: 0.0017,
          judgeUsd: 0.0002,
          judgeTokens: 110,
          metadata: { caseType: 'temporal-reasoning' },
        },
      ],
    });

    expect(validateVendorRunOutput(vendorRun)).toEqual([]);
    expect(vendorRun.totalCases).toBe(2);
    expect(vendorRun.passedCases).toBe(1);
    expect(vendorRun.accuracy).toBe(0.5);
    expect(vendorRun.avgLatencyMs).toBe(400);
    expect(vendorRun.avgIngestLatencyMs).toBe(1000);
    expect(vendorRun.costPerCorrect).toBeCloseTo(0.0031, 8);

    const baseline: BenchResult = {
      benchmarkId: 'longmemeval-s',
      benchmarkVersion: '1.0.0',
      config: { reader: 'gpt-6.2-sol', memoryMode: 'full-cognitive', replayMode: 'ingest' },
      totalCases: 2,
      passedCases: 2,
      accuracy: 1.0,
      avgScore: 1.0,
      scoreStdDev: 0,
      byType: {
        'single-session-user': { n: 1, accuracy: 1, avgScore: 1 },
        'temporal-reasoning': { n: 1, accuracy: 1, avgScore: 1 },
      },
      avgLatencyMs: 250,
      p50LatencyMs: 250,
      p95LatencyMs: 290,
      totalReaderTokens: 900,
      totalUsd: 0.002,
      costPerCorrect: 0.001,
      startedAt: '2026-12-12T00:00:00.000Z',
      completedAt: '2026-12-12T00:01:00.000Z',
      cases: [
        {
          caseId: 'c1',
          actualOutput: 'Answer: A1',
          latencyMs: 200,
          tokensIn: 400,
          tokensOut: 50,
          usd: 0.001,
          score: 1,
          passed: true,
          metadata: { caseType: 'single-session-user' },
        },
        {
          caseId: 'c2',
          actualOutput: 'Answer: 10 days',
          latencyMs: 300,
          tokensIn: 400,
          tokensOut: 50,
          usd: 0.001,
          score: 1,
          passed: true,
          metadata: { caseType: 'temporal-reasoning' },
        },
      ],
    };

    const diff = compareRuns(baseline, asBenchResult(vendorRun));
    expect(diff.totalMatchedCases).toBe(2);
    expect(diff.regressions.map((r) => r.caseId)).toEqual(['c2']);
    expect(diff.improvements).toEqual([]);

    // Validator must reject corrupted outputs (accuracy mismatch & duplicate caseIds)
    const corrupted = {
      ...vendorRun,
      accuracy: 0.99,
      cases: [vendorRun.cases[0], vendorRun.cases[0]],
    };
    const errs = validateVendorRunOutput(corrupted);
    expect(errs.some((e) => e.includes('Duplicate caseId'))).toBe(true);
    expect(errs.some((e) => e.includes('accuracy'))).toBe(true);
  });
});
