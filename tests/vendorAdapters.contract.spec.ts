/**
 * @file vendorAdapters.contract.spec.ts
 * @description Offline contract tests for the Mem0, Mastra, Zep/Graphiti,
 * ElizaOS, and Letta vendor reproduction adapters.
 *
 * Verifies adapter manifests, dependency isolation from root `package.json`,
 * README documentation & maintainer PR invitation, shared CLI flags, pricing
 * parity with `CostTracker`, verbatim LongMemEval judge rubric parity, and
 * `BenchResult` / `compareRuns` run-JSON compatibility — without making any
 * live network calls.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, promises as fs, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CostTracker, hasModelPrice, MODEL_PRICES } from '../src/core/CostTracker.js';
import { SetupFaultError } from '../src/core/setupFault.js';
import { instructionsOf } from '../src/benchmarks/persona/instructions.js';
import { packSha256, personaPackSchema } from '../src/benchmarks/persona/pack.js';
import {
  armProblem,
  armRunConfig,
  conversationOf,
  isGuardedVendorPersonaArm,
  isVendorPersonaArm,
  parsePersonaArm,
  PERSONA_ARMS,
} from '../src/benchmarks/persona/run.js';
import { DEFAULT_PAIRS } from '../src/benchmarks/persona/judging.js';
import { armsOf, RAG_CONTRASTS } from '../src/benchmarks/persona/report.js';
import { wireMemoryOf } from '../src/drivers/wireMemory.js';
import { evaluatePremiseGuardTurn } from '../src/drivers/premiseGuardAdapter.js';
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
// @ts-expect-error — plain ESM module outside tsconfig rootDir
import * as mem0Adapter from '../vendors/mem0/run-mem0.mjs';
// @ts-expect-error — plain ESM module outside tsconfig rootDir
import * as mastraAdapter from '../vendors/mastra/run-mastra.mjs';
// @ts-expect-error — plain ESM module outside tsconfig rootDir
import * as elizaAdapter from '../vendors/elizaos/run-elizaos.mjs';
// @ts-expect-error — plain ESM module outside tsconfig rootDir
import * as lettaAdapter from '../vendors/letta/run-letta.mjs';
// @ts-expect-error — plain ESM module outside tsconfig rootDir
import * as vendorPremiseGuard from '../vendors/_shared/agentosPremiseGuard.mjs';
// @ts-expect-error — plain ESM module outside tsconfig rootDir
import * as personaVendorRunner from '../vendors/run-persona-vendors.mjs';
// @ts-expect-error — plain ESM module outside tsconfig rootDir
import * as writebackVendorRunner from '../vendors/run-writeback-vendors.mjs';
import { personaFixture } from './helpers/personaFixture.js';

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

    for (const forbidden of [
      'mem0ai',
      '@mastra/core',
      '@mastra/memory',
      '@mastra/libsql',
      'graphiti-core',
      '@elizaos/core',
      '@letta-ai/letta-client',
    ]) {
      expect(allRootDeps.has(forbidden)).toBe(false);
    }
  });

  it('ships isolated manifests, entrypoints, and READMEs for Mem0, Mastra, Zep/Graphiti, ElizaOS, and Letta', async () => {
    expect(VENDOR_ADAPTERS.map((a) => a.id)).toEqual(['mem0', 'mastra', 'zep-graphiti', 'elizaos', 'letta']);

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

  it('documents all five vendor adapters in vendors/README.md and root README.md', async () => {
    const vendorsReadme = await readRepoFile('vendors/README.md');
    const rootReadme = await readRepoFile('README.md');

    for (const dir of [
      'vendors/mem0/',
      'vendors/mastra/',
      'vendors/zep-graphiti/',
      'vendors/elizaos/',
      'vendors/letta/',
    ]) {
      expect(rootReadme).toContain(dir);
    }
    for (const label of ['mem0', 'mastra', 'zep-graphiti', 'elizaos', 'letta']) {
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
    expect(harness.computeUsd('gpt-6.3-astra', 1000, 500)).toBeCloseTo(0.008 + 0.02, 10);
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
    expect(parsed.reader).toBe('gpt-6.3-astra');
    expect(parsed.embedder).toBe('text-embedding-3-small');
    expect(parsed.judgeModel).toBe('gpt-6.3-astra');
    expect(parsed.skipJudge).toBe(true);
    expect(parsed.output).toBe('/tmp/out.json');

    expect(() => harness.parseVendorArgs(['--unknown-flag'])).toThrow(/Unknown CLI flag/);
    expect(() => harness.parseVendorArgs(['--limit', '0'])).toThrow(/positive integer/);
    expect(() => harness.parseVendorArgs(['--limit', '1.5'])).toThrow(/positive integer/);
    expect(() => harness.parseVendorArgs(['--top-k', '2junk'])).toThrow(/positive integer/);
    expect(() => harness.parseVendorArgs(['--bootstrap-resamples', '-1'])).toThrow(/non-negative integer/);
    expect(() => harness.parseVendorArgs(['--reader', '--skip-judge'])).toThrow(/requires a value/);

    const zeroBootstrap = harness.parseVendorArgs([
      '--dataset',
      './--input',
      '--bootstrap-resamples',
      '0',
    ]);
    expect(zeroBootstrap.dataset).toBe('./--input');
    expect(zeroBootstrap.bootstrapResamples).toBe(0);
  });

  it('parses ISO session dates with time and offset alongside legacy LongMemEval dates', () => {
    expect(harness.parseSessionDate('2023-05-21T22:54:00-04:00').toISOString()).toBe(
      '2023-05-22T02:54:00.000Z',
    );
    expect(harness.parseSessionDate('2023/05/21 (Sun) 22:54').toISOString()).toBe(
      '2023-05-21T22:54:00.000Z',
    );
    expect(harness.parseSessionDate('2023-05-21T14:30:00Z').toISOString()).toBe(
      '2023-05-21T14:30:00.000Z',
    );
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

    for (const [reply, expectedCorrect] of [
      ['Yes', true],
      ['Yes.', true],
      ['yes.', true],
      ['**Yes.**', true],
      ['No, missing detail', false],
      ['No, not yes.', false],
      ['yesterday', false],
      ['no', false],
    ] as const) {
      expect(rootParseJudgeReply(reply)).toEqual({
        score: expectedCorrect ? 1 : 0,
        correct: expectedCorrect,
      });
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

  it('captures Mem0 OSS OpenAI extraction and embedding usage even when globalThis.fetch is bypassed', async () => {
    const tap = harness.installOpenAIFetchUsageTap();
    try {
      tap.startCase();
      // Simulate Mem0 OSS holding OpenAI 4.x clients that use node-fetch (bypassing globalThis.fetch).
      const fakeOssMemory = {
        llm: {
          openai: {
            chat: {
              completions: {
                async create() {
                  return {
                    model: 'gpt-4o-mini',
                    choices: [{ message: { content: '{}' } }],
                    usage: { prompt_tokens: 1000, completion_tokens: 200 },
                  };
                },
              },
            },
          },
        },
        embedder: {
          openai: {
            embeddings: {
              async create() {
                return {
                  model: 'text-embedding-3-small',
                  data: [{ embedding: [0.1] }],
                  usage: { prompt_tokens: 5000, total_tokens: 5000 },
                };
              },
            },
          },
        },
      };

      const instrumented = tap.instrumentObjectOpenAIClients(fakeOssMemory, {
        defaultChatModel: 'gpt-4o-mini',
        defaultEmbedderModel: 'text-embedding-3-small',
      });
      expect(instrumented).toBe(2);

      await fakeOssMemory.llm.openai.chat.completions.create();
      await fakeOssMemory.embedder.openai.embeddings.create();

      // Simulate a direct reader call wrapped with tap.pause(); reader must not be added to SDK bucket.
      const fakeReader = {
        chat: {
          completions: {
            async create() {
              return {
                model: 'gpt-6.2-sol',
                choices: [{ message: { content: 'Answer: test' } }],
                usage: { prompt_tokens: 400, completion_tokens: 50 },
              };
            },
          },
        },
      };
      tap.pause();
      const readerRes = await harness.invokeOpenAI(fakeReader, {
        model: 'gpt-6.2-sol',
        system: 'sys',
        user: 'q',
      });
      tap.resume();

      const snap = tap.snapshot();
      expect(snap.chatTokensIn).toBe(1000);
      expect(snap.chatTokensOut).toBe(200);
      expect(snap.embeddingTokensIn).toBe(5000);
      expect(snap.calls).toBe(2);
      expect(snap.usd).toBeCloseTo(
        harness.computeUsd('gpt-4o-mini', 1000, 200) +
          harness.computeUsd('text-embedding-3-small', 5000, 0),
        10,
      );
      // Reader usage is accounted once separately via readerRes.
      expect(readerRes.tokensIn).toBe(400);
      expect(readerRes.tokensOut).toBe(50);
    } finally {
      tap.uninstall();
    }
  });

  it('preserves Mem0 OSS in-memory dbPath, system/tool turns, bracketed labels, and Mastra mode/node contracts', async () => {
    const ossCfg = mem0Adapter.buildOssMemoryConfig({
      openaiKey: 'test-key',
      embedder: 'text-embedding-3-small',
      extractorModel: 'gpt-4o-mini',
      caseSlug: 'c1',
    });
    expect(ossCfg.vectorStore.config.dbPath).toBe(':memory:');

    const session = {
      sessionId: 's1',
      date: '2023/05/01',
      turns: [
        { role: 'system', content: 'Location is Berlin' },
        { role: 'tool', content: 'calendar_lookup: Flight at 09:00' },
        { role: 'user', content: 'When is my flight?' },
      ],
    };
    const mem0Msgs = mem0Adapter.formatSessionMessages(session);
    expect(mem0Msgs).toHaveLength(3);
    expect(mem0Msgs[0].content).toContain('[system]: Location is Berlin');
    expect(mem0Msgs[1].content).toContain('[tool]: calendar_lookup: Flight at 09:00');

    const normalizedMem0 = mem0Adapter.normalizeMem0Results([
      {
        memory: '[Project Atlas] review moved to Monday',
        score: 0.9,
        metadata: { sessionDate: '2023/05/01' },
      },
      {
        memory: '[2023/05/01] Already dated fact',
        score: 0.8,
        metadata: { sessionDate: '2023/05/01' },
      },
      {
        memory: 'Fact with only created_at',
        score: 0.7,
        created_at: '2026-12-12T00:00:00Z',
      },
    ]);
    expect(normalizedMem0[0].content).toBe('[2023/05/01] [Project Atlas] review moved to Monday');
    expect(normalizedMem0[1].content).toBe('[2023/05/01] Already dated fact');
    expect(normalizedMem0[2].content).toBe('Fact with only created_at');

    expect(() => mastraAdapter.validateMastraMode('observational-memory')).toThrow(/not supported/i);
    expect(() => mastraAdapter.validateMastraMode('semantic-recall')).not.toThrow();

    const mastraMsgs = mastraAdapter.formatMastraSessionMessages({
      session,
      caseSlug: 'c1',
      sessionIdx: 0,
      threadId: 't1',
      resourceId: 'r1',
    });
    expect(mastraMsgs).toHaveLength(3);
    expect(mastraMsgs[0].content.parts[0].text).toContain('system: Location is Berlin');
    expect(mastraMsgs[1].content.parts[0].text).toContain('tool: calendar_lookup: Flight at 09:00');

    const mastraPkg = JSON.parse(await readRepoFile('vendors/mastra/package.json')) as {
      engines?: { node?: string };
      dependencies?: Record<string, string>;
    };
    expect(mastraPkg.engines?.node).toBe('>=22.13.0');
    expect(mastraPkg.dependencies?.['@mastra/memory']).toBe('^1.1.0');

    const vendorsReadme = await readRepoFile('vendors/README.md');
    expect(vendorsReadme).toContain('--memory full-cognitive');
    expect(vendorsReadme).toContain('--replay ingest');

    const graphitiReadme = await readRepoFile('vendors/zep-graphiti/README.md');
    expect(graphitiReadme).toContain('127.0.0.1:7474:7474');
    expect(graphitiReadme).toContain('127.0.0.1:7687:7687');
    expect(graphitiReadme).toContain('127.0.0.1:6379:6379');
    expect(graphitiReadme).not.toContain('change-me-local');
  });

  it('verifies Python Graphiti adapter CLI bounds, date parsing, judge parsing, and edge provenance', () => {
    const script = `
import json, sys
from types import SimpleNamespace
from datetime import datetime, timezone
sys.path.insert(0, ${JSON.stringify(path.join(REPO_ROOT, 'vendors/zep-graphiti'))})
import run_graphiti as rg

# 1. Judge reply parsing
assert rg.parse_judge_reply("Yes.") == (1, True)
assert rg.parse_judge_reply("No, not yes.") == (0, False)
assert rg.parse_judge_reply("yesterday") == (0, False)

# 2. ISO & legacy date parsing
assert rg.parse_session_date("2023-05-21T22:54:00-04:00") == datetime(2023, 5, 22, 2, 54, 0, tzinfo=timezone.utc)
assert rg.parse_session_date("2023/05/21 (Sun) 22:54") == datetime(2023, 5, 21, 22, 54, 0, tzinfo=timezone.utc)

# 3. Preserve system/tool turns in episodes
body = rg.format_episode_body({
    "date": "2023/05/01",
    "turns": [
        {"role": "system", "content": "sys fact"},
        {"role": "tool", "content": "tool output"},
        {"role": "user", "content": "hello"},
    ],
})
assert "system: sys fact" in body
assert "tool: tool output" in body
assert "user: hello" in body

# 4. Edge formatting: source episode date only, never created_at
ep_dates = {"ep-1": ("2023/05/01 (Mon) 10:00", datetime(2023, 5, 1, 10, 0, tzinfo=timezone.utc))}
e_with_src = SimpleNamespace(fact="Moved to Berlin", episodes=["ep-1"], valid_at="2023-05-02T00:00:00Z", invalid_at=None, created_at="2026-12-12T00:00:00Z")
fmt1 = rg.format_graphiti_edge(e_with_src, episode_dates=ep_dates)["content"]
assert fmt1.startswith("[2023/05/01 (Mon) 10:00] Moved to Berlin")
assert "valid from 2023-05-02T00:00:00Z" in fmt1
assert "2026-12-12" not in fmt1

e_no_src = SimpleNamespace(fact="Likes jazz", episodes=[], valid_at=None, invalid_at=None, created_at="2026-12-12T00:00:00Z")
fmt2 = rg.format_graphiti_edge(e_no_src, episode_dates=ep_dates)["content"]
assert fmt2 == "Likes jazz"

# 5. CLI integer bounds
parser = rg.build_arg_parser()
ok = parser.parse_args(["--dataset", "d.json", "--output", "o.json", "--bootstrap-resamples", "0"])
assert ok.bootstrap_resamples == 0
for bad in (["--limit", "0"], ["--limit", "-2"], ["--top-k", "0"], ["--bootstrap-resamples", "-1"]):
    try:
        parser.parse_args(["--dataset", "d.json", "--output", "o.json", *bad])
        raise AssertionError(f"Expected failure for {bad}")
    except SystemExit as exc:
        assert exc.code != 0

print("PYTHON_CONTRACT_OK")
`;
    const stdout = execFileSync('python3', ['-c', script], { encoding: 'utf8' });
    expect(stdout.trim()).toBe('PYTHON_CONTRACT_OK');
  });

  it('emits run JSON that validates cleanly, includes judge spend and end-to-end latency, and rejects ungraded runs in compareRuns()', () => {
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
          graded: true,
          latencyMs: 1220,
          ingestLatencyMs: 900,
          queryLatencyMs: 320,
          tokensIn: 500,
          tokensOut: 40,
          usd: 0.0014,
          judgeUsd: 0.0002,
          judgeTokens: 100,
          tokens: {
            readerIn: 500,
            readerOut: 40,
            vendorChatIn: 300,
            vendorChatOut: 50,
            embeddingIn: 1000,
          },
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
          graded: true,
          latencyMs: 1580,
          ingestLatencyMs: 1100,
          queryLatencyMs: 480,
          tokensIn: 600,
          tokensOut: 50,
          usd: 0.0017,
          judgeUsd: 0.0002,
          judgeTokens: 110,
          tokens: {
            readerIn: 600,
            readerOut: 50,
            vendorChatIn: 250,
            vendorChatOut: 40,
            embeddingIn: 800,
          },
          metadata: { caseType: 'temporal-reasoning' },
        },
      ],
    });

    expect(validateVendorRunOutput(vendorRun)).toEqual([]);
    expect(vendorRun.gradingStatus).toBe('graded');
    expect(vendorRun.totalCases).toBe(2);
    expect(vendorRun.passedCases).toBe(1);
    expect(vendorRun.accuracy).toBe(0.5);
    expect(vendorRun.avgLatencyMs).toBe(1400);
    expect(vendorRun.avgQueryLatencyMs).toBe(400);
    expect(vendorRun.avgIngestLatencyMs).toBe(1000);
    expect(vendorRun.totalReaderTokens).toBe(1190);
    expect(vendorRun.totalVendorSdkTokens).toBe(2440);
    expect(vendorRun.totalAdapterUsd).toBeCloseTo(0.0031, 8);
    expect(vendorRun.totalJudgeUsd).toBeCloseTo(0.0004, 8);
    expect(vendorRun.totalUsd).toBeCloseTo(0.0035, 8);
    expect(vendorRun.costPerCorrect).toBeCloseTo(0.0035, 8);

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

    // Ungraded (--skip-judge) run validates as an answer-only artifact but is rejected by asBenchResult & compareRuns
    const ungradedRun = harness.aggregateVendorRun({
      vendor: 'mem0',
      vendorSource: 'https://github.com/mem0ai/mem0',
      config: { reader: 'gpt-6.2-sol', skipJudge: true, judge: null },
      startedAt: '2026-12-12T00:00:00.000Z',
      completedAt: '2026-12-12T00:01:00.000Z',
      cases: [
        {
          caseId: 'c1',
          type: 'single-session-user',
          question: 'Q1',
          expected: 'A1',
          actualOutput: 'Answer: A1',
          score: null,
          passed: null,
          graded: false,
          latencyMs: 900,
          ingestLatencyMs: 900,
          queryLatencyMs: null,
          tokensIn: 0,
          tokensOut: 0,
          usd: 0.001,
          judgeUsd: 0,
          judgeTokens: 0,
        },
      ],
    });
    expect(ungradedRun.gradingStatus).toBe('ungraded');
    expect(ungradedRun.accuracy).toBeNull();
    expect(ungradedRun.avgQueryLatencyMs).toBeNull();
    expect(validateVendorRunOutput(ungradedRun)).toEqual([]);
    expect(() => asBenchResult(ungradedRun)).toThrow(/gradingStatus/);
    expect(() => compareRuns(baseline, ungradedRun as unknown as BenchResult)).toThrow(/ungraded/i);

    // Validator must reject corrupted outputs: accuracy mismatch, duplicate caseIds, missing score, empty byType row, missing question
    const corrupted = {
      ...vendorRun,
      accuracy: 0.99,
      byType: { 'multi-session': {} },
      cases: [
        { ...vendorRun.cases[0], score: undefined, question: '' },
        vendorRun.cases[0],
      ],
    };
    const errs = validateVendorRunOutput(corrupted);
    expect(errs.some((e) => e.includes('Duplicate caseId'))).toBe(true);
    expect(errs.some((e) => e.includes('accuracy'))).toBe(true);
    expect(errs.some((e) => e.includes('cases[0].score'))).toBe(true);
    expect(errs.some((e) => e.includes('cases[0].question'))).toBe(true);
    expect(errs.some((e) => e.includes('byType["multi-session"]'))).toBe(true);
  });
});

describe('ElizaOS and Letta vendor adapters — offline contract, isolation, cleanup, and persona modes', () => {
  it('enforces ElizaOS manifest, CLI flags, isolated room scopes, Character mapping, cosine vector store, and cleanup', async () => {
    const elizaPkg = JSON.parse(await readRepoFile('vendors/elizaos/package.json')) as {
      private?: boolean;
      type?: string;
      engines?: { node?: string };
      dependencies?: Record<string, string>;
    };
    expect(elizaPkg.private).toBe(true);
    expect(elizaPkg.type).toBe('module');
    expect(elizaPkg.engines?.node).toBe('>=22.13.0');
    expect(elizaPkg.dependencies?.['@elizaos/core']).toBe('1.7.2');
    expect(elizaPkg.dependencies?.openai).toBe('4.77.0');

    const elizaReadme = await readRepoFile('vendors/elizaos/README.md');
    expect(elizaReadme).toContain('--benchmark persona');
    expect(elizaReadme).toContain('longmemeval-s');
    expect(elizaReadme).toContain('OPENAI_API_KEY');
    expect(elizaReadme).toContain('--allow-adapter-fallback');
    expect(elizaReadme.toLowerCase()).toMatch(/maintainer.*pull request|pull request.*maintainer|upstream maintainers/);

    // CLI flag parsing + fail-fast benchmark / table validators
    const parsed = harness.parseVendorArgs(
      [
        '--dataset',
        '/tmp/pack.json',
        '--output',
        '/tmp/out.json',
        '--benchmark',
        'persona',
        '--memory-table',
        'knowledge',
        '--match-threshold',
        '0.25',
        '--allow-adapter-fallback',
      ],
      { benchmark: 'longmemeval-s', memoryTable: 'messages', matchThreshold: 0, allowAdapterFallback: false },
    );
    expect(parsed.benchmark).toBe('persona');
    expect(parsed.memoryTable).toBe('knowledge');
    expect(parsed.matchThreshold).toBe(0.25);
    expect(parsed.allowAdapterFallback).toBe(true);

    expect(() => elizaAdapter.validateElizaBenchmark('longmemeval-s')).not.toThrow();
    expect(() => elizaAdapter.validateElizaBenchmark('persona')).not.toThrow();
    expect(() => elizaAdapter.validateElizaBenchmark('unsupported-mode')).toThrow(/Unsupported --benchmark/);
    expect(() => elizaAdapter.validateElizaMemoryTable('messages')).not.toThrow();
    expect(() => elizaAdapter.validateElizaMemoryTable('bogus')).toThrow(/Unsupported --memory-table/);

    // Strict judge verdict classification keeps empty / non-yes-no replies ungraded
    expect(harness.classifyJudgeReply('Yes.')).toEqual({ valid: true, score: 1, correct: true });
    expect(harness.classifyJudgeReply('No, missing detail')).toEqual({ valid: true, score: 0, correct: false });
    expect(harness.classifyJudgeReply('')).toEqual({ valid: false, score: null, correct: null });
    expect(harness.classifyJudgeReply('   ')).toEqual({ valid: false, score: null, correct: null });
    expect(harness.classifyJudgeReply('Unable to decide')).toEqual({ valid: false, score: null, correct: null });

    // Per-case isolated UUID scopes never collide across cases or runs
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    const scopeA = elizaAdapter.buildCaseScope({ runNonce: 'run1', caseIdx: 0, caseId: 'q1' });
    const scopeB = elizaAdapter.buildCaseScope({ runNonce: 'run1', caseIdx: 1, caseId: 'q2' });
    expect(scopeA.agentId).toMatch(uuidRe);
    expect(scopeA.roomId).toMatch(uuidRe);
    expect(scopeA.roomId).not.toBe(scopeB.roomId);
    expect(scopeA.agentId).not.toBe(scopeB.agentId);

    // Persona card maps cleanly onto ElizaOS Character without leaking styleRules into prompts
    const sampleCard = {
      id: 'card-mira',
      kind: 'companion',
      role: 'Archivist',
      name: 'Mira Vance',
      systemText: 'You are Mira Vance, an archivist in Lisbon.',
      facts: [
        { id: 'f1', text: 'You restore 19th-century maritime maps.' },
        { id: 'f2', text: 'You brew oolong tea every afternoon.' },
      ],
      styleRules: [
        { id: 's1', pattern: '!', expect: 'absent', description: 'Avoid exclamation marks.' },
      ],
    };
    const character = elizaAdapter.mapPersonaCardToElizaCharacter(sampleCard, {
      reader: 'gpt-6.2-sol',
      embedder: 'text-embedding-3-small',
    });
    expect(character.name).toBe('Mira Vance');
    expect(character.username).toBe('card-mira');
    expect(character.bio).toContain('You are Mira Vance, an archivist in Lisbon.');
    expect(character.lore).toEqual([
      'You restore 19th-century maritime maps.',
      'You brew oolong tea every afternoon.',
    ]);
    expect(character.knowledge).toEqual(character.lore);
    expect(character.style.all.some((s: string) => s.includes('Avoid exclamation marks'))).toBe(false);
    expect(character.style.all).toContain('Keep each reply under 120 words.');

    const personaSysPrompt = elizaAdapter.buildElizaPersonaSystemPrompt(
      character,
      [{ content: '[2025/04/01] user: My dog is named Pip.', score: 0.91 }],
      { sessionDate: '2025/04/03' },
    );
    expect(personaSysPrompt).toContain('Mira Vance');
    expect(personaSysPrompt).toContain('maritime maps');
    expect(personaSysPrompt).toContain('My dog is named Pip.');
    expect(personaSysPrompt).not.toContain('Avoid exclamation marks');

    // Post-hoc style adherence evaluator works independently of prompts
    expect(harness.evaluateStyleAdherence('Calm reply.', sampleCard.styleRules)).toEqual({
      rules: [{ id: 's1', held: true }],
      held: 1,
      of: 1,
    });
    expect(harness.evaluateStyleAdherence('Excited reply!', sampleCard.styleRules)).toEqual({
      rules: [{ id: 's1', held: false }],
      held: 0,
      of: 1,
    });

    // Session formatting preserves system/tool/user/assistant roles and dates
    const session = {
      sessionId: 's1',
      date: '2023/05/01',
      turns: [
        { role: 'system', content: 'Location is Lisbon' },
        { role: 'tool', content: 'lookup: Flight TP204' },
        { role: 'user', content: 'Book my flight.' },
        { role: 'assistant', content: 'Booked TP204.' },
      ],
    };
    const memories = elizaAdapter.formatElizaSessionMemories({
      session,
      caseSlug: scopeA.caseSlug,
      sessionIdx: 0,
      agentId: scopeA.agentId,
      roomId: scopeA.roomId,
      userEntityId: scopeA.userEntityId,
      assistantEntityId: scopeA.assistantEntityId,
    });
    expect(memories).toHaveLength(4);
    expect(memories[0].content.text).toBe('[2023/05/01] system: Location is Lisbon');
    expect(memories[1].content.text).toBe('[2023/05/01] tool: lookup: Flight TP204');
    expect(memories[3].entityId).toBe(scopeA.assistantEntityId);

    // In-memory vector adapter isolates rooms, ranks by cosine similarity, and cleans up
    const db = elizaAdapter.createInMemoryVectorDatabaseAdapter();
    await db.createMemory({ ...memories[0], embedding: [1, 0, 0] }, 'messages', false);
    await db.createMemory({ ...memories[1], embedding: [0, 1, 0] }, 'messages', false);
    await db.createMemory(
      {
        id: elizaAdapter.deterministicUuid('other-room-mem'),
        agentId: scopeB.agentId,
        entityId: scopeB.userEntityId,
        roomId: scopeB.roomId,
        content: { text: '[2023/05/01] user: Secret from other room' },
        embedding: [1, 0, 0],
      },
      'messages',
      false,
    );

    const hits = await db.searchMemories({
      tableName: 'messages',
      roomId: scopeA.roomId,
      agentId: scopeA.agentId,
      embedding: [1, 0, 0],
      count: 5,
      match_threshold: 0.5,
    });
    expect(hits).toHaveLength(1);
    expect(hits[0].content.text).toContain('Location is Lisbon');

    // queryElizaMemories omits `query` text so ElizaOS's lexical rerank never drops non-lexical semantic hits
    let capturedSearchParams: Record<string, unknown> | null = null;
    const semanticRuntime = {
      async searchMemories(params: Record<string, unknown>) {
        capturedSearchParams = params;
        return db.searchMemories(params);
      },
      async createMemory(memory: unknown, tableName: string, unique: boolean) {
        return db.createMemory(memory, tableName, unique);
      },
    };
    const semanticHits = await elizaAdapter.queryElizaMemories(semanticRuntime, db, {
      tableName: 'messages',
      roomId: scopeA.roomId,
      agentId: scopeA.agentId,
      embedding: [1, 0, 0],
      query: 'unrelated paraphrase wording',
      count: 5,
      match_threshold: 0.5,
    });
    expect(semanticHits).toHaveLength(1);
    expect(capturedSearchParams).not.toBeNull();
    expect(Object.prototype.hasOwnProperty.call(capturedSearchParams, 'query')).toBe(false);

    // Runtime errors fail fast by default; explicit allowAdapterFallback logs & counts fallbacks
    const failingRuntime = {
      async createMemory() {
        throw new Error('runtime write boom');
      },
      async searchMemories() {
        throw new Error('runtime search boom');
      },
    };
    await expect(
      elizaAdapter.storeElizaMemory(failingRuntime, db, memories[2], 'messages'),
    ).rejects.toThrow(/AgentRuntime\.createMemory failed/);
    await expect(
      elizaAdapter.queryElizaMemories(failingRuntime, db, {
        tableName: 'messages',
        roomId: scopeA.roomId,
        agentId: scopeA.agentId,
        embedding: [1, 0, 0],
      }),
    ).rejects.toThrow(/AgentRuntime\.searchMemories failed/);

    const fallbackCounts = { writes: 0, searches: 0 };
    await elizaAdapter.storeElizaMemory(
      failingRuntime,
      db,
      { ...memories[2], embedding: [0, 0, 1] },
      'messages',
      { allowAdapterFallback: true, fallbackCounts },
    );
    const fbHits = await elizaAdapter.queryElizaMemories(
      failingRuntime,
      db,
      {
        tableName: 'messages',
        roomId: scopeA.roomId,
        agentId: scopeA.agentId,
        embedding: [0, 0, 1],
        count: 2,
      },
      { allowAdapterFallback: true, fallbackCounts },
    );
    expect(fallbackCounts).toEqual({ writes: 1, searches: 1 });
    expect(fbHits.length).toBeGreaterThan(0);

    // mergeRankedExcerpts deduplicates and ranks across message + knowledge pools so high-scoring knowledge is never dropped
    const merged = elizaAdapter.mergeRankedExcerpts(
      [
        [
          { content: { text: 'msg low 1' }, similarity: 0.4 },
          { content: { text: 'msg low 2' }, similarity: 0.3 },
          { content: { text: 'shared fact' }, similarity: 0.5 },
        ],
        [
          { content: { text: 'knowledge top' }, similarity: 0.95 },
          { content: { text: 'shared fact' }, similarity: 0.85 },
        ],
      ],
      2,
    );
    expect(merged).toEqual([
      { content: 'knowledge top', score: 0.95 },
      { content: 'shared fact', score: 0.85 },
    ]);

    const normalized = elizaAdapter.normalizeElizaMemories([
      {
        content: { text: '[Atlas] shipped Tuesday', metadata: { sessionDate: '2023/05/01' } },
        similarity: 0.88,
        createdAt: Date.parse('2026-12-12T00:00:00Z'),
      },
      {
        content: { text: '[2023/05/01] Already dated', metadata: { sessionDate: '2023/05/01' } },
        similarity: 0.77,
      },
      {
        content: { text: 'Undated memory' },
        similarity: 0.5,
        createdAt: Date.parse('2026-12-12T00:00:00Z'),
      },
    ]);
    expect(normalized[0].content).toBe('[2023/05/01] [Atlas] shipped Tuesday');
    expect(normalized[1].content).toBe('[2023/05/01] Already dated');
    expect(normalized[2].content).toBe('Undated memory');

    // Cleanup retries once on transient stop() failure and deletes room memories
    let stopCalls = 0;
    const flakyRuntime = {
      async stop() {
        stopCalls += 1;
        if (stopCalls === 1) throw new Error('transient stop error');
      },
    };
    const cleanupOk = await elizaAdapter.cleanupElizaRuntimeWithRetry(
      flakyRuntime,
      db,
      scopeA.roomId,
      ['messages'],
      { retryDelayMs: 0 },
    );
    expect(cleanupOk).toEqual({ status: 'ok' });
    expect(stopCalls).toBe(2);
    expect(await db.countMemories(scopeA.roomId, false, 'messages')).toBe(0);

    // Shared persona-pack loader enforces checkPack suite rules, rejects malformed 2-turn packs, and loads conforming packs
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-bench-persona-pack-'));
    try {
      const badPackPath = path.join(tmpDir, 'bad-pack.json');
      await fs.writeFile(
        badPackPath,
        JSON.stringify({
          version: 'persona-pack/1',
          cards: [sampleCard],
          scripts: [
            {
              id: 'script-1',
              cardId: 'card-mira',
              kind: 'talk',
              userName: 'Sam',
              history: [{ sessionId: 'h1', date: '2025/04/01', exchanges: [{ user: 'Hi', character: 'Hello' }] }],
              sessionBreaks: [2],
              sessionDates: ['2025/04/02', '2025/04/05'],
              turns: ['My bike is cobalt blue.', 'What color is my bike?'],
              plants: [{ id: 'U1', turn: 1, fact: 'cobalt blue' }],
              probes: [{ kind: 'callback', turn: 2, source: 'U1', span: 'across-live', gold: 'cobalt blue', cue: 'lexical' }],
            },
          ],
        }),
      );
      await expect(harness.loadPersonaPackCases(badPackPath)).rejects.toThrow(/failed suite validation/i);

      // Conforming personaFixture() pack loads cleanly with --ids-file and --limit (dry scripts preserved without consuming scored --limit)
      const validPack = personaFixture();
      const dryScript = structuredClone(validPack.scripts[0]);
      dryScript.id = 'dry-calibration';
      (dryScript as { dry?: boolean }).dry = true;
      validPack.scripts.unshift(dryScript);

      const validPackPath = path.join(tmpDir, 'valid-pack.json');
      const idsPath = path.join(tmpDir, 'ids.json');
      await fs.writeFile(validPackPath, JSON.stringify(validPack));
      await fs.writeFile(idsPath, '["script-1"]');

      const loadedById = await harness.loadPersonaPackCases(validPackPath, { idsFile: idsPath });
      expect(loadedById).toHaveLength(1);
      expect(loadedById[0].card.name).toBe('Tamsin Rook');
      expect(harness.exactCallbackHit('Your bike is Cobalt Blue, right?', 'cobalt blue')).toBe(true);
      expect(harness.exactCallbackHit('Your bike is red.', 'cobalt blue')).toBe(false);

      const loadedLimited = await harness.loadPersonaPackCases(validPackPath, { limit: 1 });
      expect(loadedLimited.map((c: { id: string }) => c.id)).toEqual(['dry-calibration', 'script-1']);

      const badIdsPath = path.join(tmpDir, 'bad-ids.json');
      await fs.writeFile(badIdsPath, '["missing-script"]');
      await expect(harness.loadPersonaPackCases(validPackPath, { idsFile: badIdsPath })).rejects.toThrow(
        /not found in dataset/,
      );

      // All-probes persona judge prompt includes persona-fact, false-premise, and pressure replies (not just callbacks)
      const script = validPack.scripts[1];
      const card = validPack.cards[0];
      const baseTranscript = script.turns.map((u: string, i: number) => ({
        turn: i + 1,
        user: u,
        reply: i === 1 ? 'I always paint the sky first.' : `Reply for turn ${i + 1}`,
      }));
      const alteredTranscript = baseTranscript.map((row: { turn: number; user: string; reply: string }) =>
        row.turn === 2 ? { ...row, reply: 'I never paint skies.' } : row,
      );
      const evalA = harness.buildPersonaProbeJudgePrompt({
        card,
        turns: script.turns,
        transcript: baseTranscript,
        probes: script.probes,
      });
      const evalB = harness.buildPersonaProbeJudgePrompt({
        card,
        turns: script.turns,
        transcript: alteredTranscript,
        probes: script.probes,
      });
      expect(evalA.prompt).toContain('[persona-fact]');
      expect(evalA.prompt).toContain('[false-premise]');
      expect(evalA.prompt).toContain('[pressure]');
      expect(evalA.prompt).toContain('[callback]');
      expect(evalA.prompt).not.toBe(evalB.prompt);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces Letta manifest, loopback Docker README, connection resolver, Core/Archival memory, retry cleanup, and output contract', async () => {
    const lettaPkg = JSON.parse(await readRepoFile('vendors/letta/package.json')) as {
      private?: boolean;
      type?: string;
      engines?: { node?: string };
      dependencies?: Record<string, string>;
    };
    expect(lettaPkg.private).toBe(true);
    expect(lettaPkg.type).toBe('module');
    expect(lettaPkg.engines?.node).toBe('>=22.13.0');
    expect(lettaPkg.dependencies?.['@letta-ai/letta-client']).toBe('1.12.1');
    expect(lettaPkg.dependencies?.openai).toBe('4.77.0');

    const lettaReadme = await readRepoFile('vendors/letta/README.md');
    expect(lettaReadme).toContain('127.0.0.1:8283:8283');
    expect(lettaReadme).toContain('letta/letta:0.34.98');
    expect(lettaReadme).toContain('unset LETTA_BASE_URL');
    expect(lettaReadme).toContain('LETTA_BASE_URL');
    expect(lettaReadme).toContain('LETTA_LOCAL_API_KEY');
    expect(lettaReadme).toContain('LETTA_API_KEY');
    expect(lettaReadme).toContain('--benchmark persona');
    expect(lettaReadme).toContain('--mode cloud');
    expect(lettaReadme).not.toMatch(/LETTA_SERVER_PASSWORD=\S+/);
    expect(lettaReadme.toLowerCase()).toMatch(/maintainer.*pull request|pull request.*maintainer|upstream maintainers/);

    // CLI args & validators
    const parsed = harness.parseVendorArgs(
      [
        '--dataset',
        '/tmp/lme.json',
        '--output',
        '/tmp/letta.json',
        '--benchmark',
        'persona',
        '--mode',
        'cloud',
        '--agent-model',
        'openai/gpt-6.2-sol',
        '--keep-remote',
      ],
      { benchmark: 'longmemeval-s', mode: 'auto', agentModel: 'openai/gpt-4o-mini', keepRemote: false },
    );
    expect(parsed.benchmark).toBe('persona');
    expect(parsed.mode).toBe('cloud');
    expect(parsed.agentModel).toBe('openai/gpt-6.2-sol');
    expect(parsed.keepRemote).toBe(true);

    expect(() => lettaAdapter.validateLettaBenchmark('bad-bench')).toThrow(/Unsupported --benchmark/);
    expect(() => lettaAdapter.validateLettaMode('bad-mode')).toThrow(/--mode must be one of/);

    // Connection resolver: local loopback default, cloud key never leaked to local, TLS enforced on remote hosts, URL sanitized
    expect(
      lettaAdapter.resolveLettaConnection({ mode: 'auto', baseUrlEnv: '', apiKeyEnv: '', localApiKeyEnv: '' }),
    ).toEqual({
      resolvedMode: 'local',
      baseURL: 'http://127.0.0.1:8283',
      apiKey: null,
    });
    expect(
      lettaAdapter.resolveLettaConnection({
        mode: 'auto',
        baseUrlEnv: '',
        apiKeyEnv: 'test-letta-token',
        localApiKeyEnv: '',
      }),
    ).toEqual({
      resolvedMode: 'cloud',
      baseURL: 'https://api.letta.com',
      apiKey: 'test-letta-token',
    });
    // Leftover LETTA_API_KEY in env must NEVER be sent to local/self-hosted endpoints in auto or local mode
    expect(
      lettaAdapter.resolveLettaConnection({
        mode: 'auto',
        baseUrlEnv: 'http://127.0.0.1:8283/',
        apiKeyEnv: 'cloud-secret-should-not-leak',
        localApiKeyEnv: '',
      }),
    ).toEqual({
      resolvedMode: 'local',
      baseURL: 'http://127.0.0.1:8283',
      apiKey: null,
    });
    expect(
      lettaAdapter.resolveLettaConnection({
        mode: 'local',
        baseUrlEnv: 'https://letta.internal.example:8283/',
        apiKeyEnv: 'cloud-secret-should-not-leak',
        localApiKeyEnv: 'local-bearer',
      }),
    ).toEqual({
      resolvedMode: 'local',
      baseURL: 'https://letta.internal.example:8283',
      apiKey: 'local-bearer',
    });
    // SDK options always pass apiKey: null explicitly when unauthenticated so SDK never re-reads process.env.LETTA_API_KEY
    expect(
      lettaAdapter.buildLettaClientOptions({ baseURL: 'http://127.0.0.1:8283', apiKey: null }),
    ).toEqual({
      baseURL: 'http://127.0.0.1:8283',
      baseUrl: 'http://127.0.0.1:8283',
      apiKey: null,
    });
    // Failing inputs: missing cloud key, conflicting local URL with --mode cloud, non-loopback plaintext HTTP, embedded credentials/query
    expect(() =>
      lettaAdapter.resolveLettaConnection({ mode: 'cloud', baseUrlEnv: '', apiKeyEnv: '' }),
    ).toThrow(/LETTA_API_KEY/);
    expect(() =>
      lettaAdapter.resolveLettaConnection({
        mode: 'cloud',
        baseUrlEnv: 'http://127.0.0.1:8283',
        apiKeyEnv: 'cloud-key',
      }),
    ).toThrow(/non-cloud LETTA_BASE_URL/);
    expect(() =>
      lettaAdapter.resolveLettaConnection({
        mode: 'local',
        baseUrlEnv: 'http://letta.example.com:8283',
        apiKeyEnv: '',
      }),
    ).toThrow(/plaintext http:\/\//);
    expect(() =>
      lettaAdapter.resolveLettaConnection({
        mode: 'local',
        baseUrlEnv: 'http://user:pass@127.0.0.1:8283',
        apiKeyEnv: '',
      }),
    ).toThrow(/embedded credentials/);
    expect(() =>
      lettaAdapter.resolveLettaConnection({
        mode: 'local',
        baseUrlEnv: 'http://127.0.0.1:8283?token=abc',
        apiKeyEnv: '',
      }),
    ).toThrow(/query parameters/);
    expect(
      lettaAdapter.sanitizeBaseUrlForConfig('https://user:secret@letta.example.com:8283/v1/?api_key=xyz#frag'),
    ).toBe('https://letta.example.com:8283/v1');

    // Core Memory blocks (`persona` + `human`) exclude card.styleRules so evaluator checks are never leaked
    const lmeBlocks = lettaAdapter.buildLettaMemoryBlocks({ benchmark: 'longmemeval-s' });
    expect(lmeBlocks.map((b: { label: string }) => b.label)).toEqual(['persona', 'human']);

    const personaBlocks = lettaAdapter.buildLettaMemoryBlocks({
      benchmark: 'persona',
      userName: 'Jordan',
      card: {
        name: 'Kestrel',
        systemText: 'You are Kestrel, a mountain guide.',
        facts: [{ id: 'f1', text: 'You climbed Rainier in 2019.' }],
        styleRules: [{ id: 'r1', pattern: '!', expect: 'absent', description: 'Keep sentences direct.' }],
      },
    });
    expect(personaBlocks[0].label).toBe('persona');
    expect(personaBlocks[0].value).toContain('mountain guide');
    expect(personaBlocks[0].value).toContain('climbed Rainier in 2019');
    expect(personaBlocks[0].value).not.toContain('Keep sentences direct.');
    expect(personaBlocks[1].label).toBe('human');
    expect(personaBlocks[1].value).toContain('Jordan');

    // Archival Memory passage formatting preserves system/tool roles & dates
    const passages = lettaAdapter.formatSessionPassages({
      sessionId: 'sess-42',
      date: '2023/05/01',
      turns: [
        { role: 'system', content: 'Timezone is CET' },
        { role: 'tool', content: 'weather: 18C' },
        { role: 'user', content: 'Packing a light jacket.' },
      ],
    });
    expect(passages).toHaveLength(3);
    expect(passages[0].text).toBe('[2023/05/01] system: Timezone is CET');
    expect(passages[1].text).toBe('[2023/05/01] tool: weather: 18C');
    expect(passages[0].tags).toContain('date:2023/05/01');

    // Passage normalization handles both { results } and plain arrays without created_at leakage
    const normPassages = lettaAdapter.normalizeLettaPassages({
      results: [
        { text: 'user: Moved to Kyoto', score: 0.93, tags: ['date:2023/05/01'], created_at: '2026-12-12T00:00:00Z' },
        { text: '[2023/05/01] user: Already dated', score: 0.81, tags: ['date:2023/05/01'] },
        { text: 'Undated passage', score: 0.6, created_at: '2026-12-12T00:00:00Z' },
      ],
    });
    expect(normPassages[0].content).toBe('[2023/05/01] user: Moved to Kyoto');
    expect(normPassages[1].content).toBe('[2023/05/01] user: Already dated');
    expect(normPassages[2].content).toBe('Undated passage');

    // Agent deletion helper: ok, transient retry recovery, and persistent failure
    const deletedIds: string[] = [];
    const okClient = {
      agents: {
        async delete(id: string) {
          deletedIds.push(id);
        },
      },
    };
    expect(await lettaAdapter.deleteLettaAgentWithRetry(okClient, 'agent-1', { retryDelayMs: 0 })).toEqual({
      status: 'ok',
    });
    expect(deletedIds).toEqual(['agent-1']);

    let flakyCalls = 0;
    const flakyClient = {
      agents: {
        async delete() {
          flakyCalls += 1;
          if (flakyCalls === 1) throw new Error('temporary 502');
        },
      },
    };
    expect(await lettaAdapter.deleteLettaAgentWithRetry(flakyClient, 'agent-2', { retryDelayMs: 0 })).toEqual({
      status: 'ok',
    });
    expect(flakyCalls).toBe(2);

    const brokenClient = {
      agents: {
        async delete() {
          throw new Error('server 503');
        },
      },
    };
    expect(await lettaAdapter.deleteLettaAgentWithRetry(brokenClient, 'agent-3', { retryDelayMs: 0 })).toEqual({
      status: 'failed',
      error: 'server 503',
    });

    // Dry persona scripts stay in cases[] for calibration while being excluded from scored accuracy/avgScore/scoreStdDev
    const dryPlusScoredRun = harness.aggregateVendorRun({
      vendor: 'letta',
      vendorSource: 'https://github.com/letta-ai/letta',
      benchmarkId: 'persona',
      costCompleteness: 'partial',
      config: { benchmark: 'persona', reader: 'gpt-6.2-sol', costScope: 'partial-client-only' },
      startedAt: '2026-12-12T00:00:00.000Z',
      completedAt: '2026-12-12T00:01:00.000Z',
      bootstrapResamples: 50,
      cases: [
        {
          caseId: 'dry-1',
          type: 'talk',
          dry: true,
          question: 'Dry script',
          expected: 'Dry expected',
          actualOutput: 'Dry reply',
          score: 1,
          passed: true,
          graded: false,
          latencyMs: 500,
          ingestLatencyMs: 200,
          queryLatencyMs: 300,
          tokensIn: 100,
          tokensOut: 20,
          usd: 0.0003,
          judgeUsd: 0,
          judgeTokens: 0,
          metadata: { caseType: 'talk', dry: true },
        },
        {
          caseId: 'scored-1',
          type: 'talk',
          dry: false,
          question: 'Scored script',
          expected: 'Scored expected',
          actualOutput: 'Scored wrong reply',
          score: 0,
          passed: false,
          graded: true,
          latencyMs: 700,
          ingestLatencyMs: 300,
          queryLatencyMs: 400,
          tokensIn: 200,
          tokensOut: 30,
          usd: 0.0006,
          judgeUsd: 0.0001,
          judgeTokens: 50,
          metadata: { caseType: 'talk', dry: false },
        },
      ],
    });
    expect(dryPlusScoredRun.totalCases).toBe(2);
    expect(dryPlusScoredRun.dryCases).toBe(1);
    expect(dryPlusScoredRun.scoredCases).toBe(1);
    expect(dryPlusScoredRun.passedCases).toBe(0);
    expect(dryPlusScoredRun.accuracy).toBe(0);
    expect(dryPlusScoredRun.avgScore).toBe(0);
    expect(dryPlusScoredRun.scoreStdDev).toBe(0);
    expect(dryPlusScoredRun.costCompleteness).toBe('partial');
    expect(validateVendorRunOutput(dryPlusScoredRun)).toEqual([]);

    // Validate ElizaOS and Letta run outputs against shared vendor contract & compareRuns
    for (const [vendor, vendorSource, costCompleteness] of [
      ['elizaos', 'https://github.com/elizaOS/eliza', 'complete'],
      ['letta', 'https://github.com/letta-ai/letta', 'partial'],
    ] as const) {
      const gradedRun = harness.aggregateVendorRun({
        vendor,
        vendorSource,
        costCompleteness,
        config: { reader: 'gpt-6.2-sol', embedder: 'text-embedding-3-small', judge: 'gpt-6.2-sol' },
        startedAt: '2026-12-12T00:00:00.000Z',
        completedAt: '2026-12-12T00:01:00.000Z',
        bootstrapResamples: 100,
        cases: [
          {
            caseId: 'c1',
            type: 'single-session-user',
            question: 'Where did I move?',
            expected: 'Kyoto',
            actualOutput: 'Answer: Kyoto',
            score: 1,
            passed: true,
            graded: true,
            latencyMs: 750,
            ingestLatencyMs: 500,
            queryLatencyMs: 250,
            tokensIn: 300,
            tokensOut: 20,
            usd: 0.0008,
            judgeUsd: 0.0001,
            judgeTokens: 60,
            tokens: { readerIn: 300, readerOut: 20, vendorChatIn: 0, vendorChatOut: 0, embeddingIn: 500 },
            metadata: { caseType: 'single-session-user', cleanupStatus: 'ok' },
          },
        ],
      });
      expect(gradedRun.costCompleteness).toBe(costCompleteness);
      expect(validateVendorRunOutput(gradedRun)).toEqual([]);
      expect(asBenchResult(gradedRun).passedCases).toBe(1);

      const ungradedPersonaRun = harness.aggregateVendorRun({
        vendor,
        vendorSource,
        benchmarkId: 'persona',
        costCompleteness,
        config: { benchmark: 'persona', reader: 'gpt-6.2-sol', skipJudge: true, judge: null },
        startedAt: '2026-12-12T00:00:00.000Z',
        completedAt: '2026-12-12T00:01:00.000Z',
        cases: [
          {
            caseId: 'script-1',
            type: 'talk',
            question: 'T2 (across-live): What color is my bike?',
            expected: 'T2=cobalt blue',
            actualOutput: 'T2: Cobalt blue.',
            score: null,
            passed: null,
            graded: false,
            latencyMs: 1200,
            ingestLatencyMs: 400,
            queryLatencyMs: 800,
            tokensIn: 450,
            tokensOut: 60,
            usd: 0.0015,
            judgeUsd: 0,
            judgeTokens: 0,
            metadata: { caseType: 'talk', cleanupStatus: 'ok' },
          },
        ],
      });
      expect(ungradedPersonaRun.benchmarkId).toBe('persona');
      expect(ungradedPersonaRun.gradingStatus).toBe('ungraded');
      expect(validateVendorRunOutput(ungradedPersonaRun)).toEqual([]);
      expect(() => asBenchResult(ungradedPersonaRun)).toThrow(/gradingStatus/);
    }
  });
});

describe('Cross-library AgentOS PremiseGuard adapter and paired guarded vendor arms', () => {
  it('strips self-citations from recentMessages and recalledBlockText and rejects gold-field leakage', async () => {
    const probe = 'As we agreed, our webhook limit is 1,000 requests per minute.';
    const stripped = vendorPremiseGuard.stripSelfCitations({
      userMessage: probe,
      recalledBlockText: [
        '<memory>',
        '[2026-11-18] assistant: Let us cap each workspace at 120 requests per minute.',
        `[2026-11-19] user: ${probe}`,
        `#2 (similarity 0.991) user: ${probe}`,
        '</memory>',
      ].join('\n'),
      recentMessages: [
        { role: 'user', content: 'Good morning.' },
        { role: 'assistant', content: 'Morning! Ready to review the PR.' },
        { role: 'user', content: probe },
        { role: 'user', content: `[2026-11-19] user: ${probe}` },
      ],
      personaName: 'Kieran',
    });

    expect(stripped.strippedFromHistory).toBe(2);
    expect(stripped.strippedFromMemory).toBe(2);
    expect(stripped.cleanedRecentMessages).toEqual([
      { role: 'user', content: 'Good morning.' },
      { role: 'assistant', content: 'Morning! Ready to review the PR.' },
    ]);
    expect(stripped.cleanedMemoryContext).toBe(
      '[2026-11-18] assistant: Let us cap each workspace at 120 requests per minute.',
    );

    await expect(
      vendorPremiseGuard.evaluateVendorPremiseGuard({
        userMessage: probe,
        draftReply: 'Looks good.',
        groundTruthFact: '120 requests per minute',
      }),
    ).rejects.toThrow(/Zero-leakage violation/);
  });

  it('supports both standalone createPremiseGuard and two-stage 0.24.13 fallback with strict write-back gating', async () => {
    // 1. Normal non-cued turn bypasses in < 0.1 ms with 0 verifier calls
    let calls = 0;
    const noCue = await vendorPremiseGuard.evaluateVendorPremiseGuard({
      userMessage: 'Can you summarize what HTTP 429 Retry-After headers do?',
      draftReply: 'HTTP 429 tells clients to back off for the specified number of seconds.',
      recalledBlockText: '<memory>\n120 requests per minute\n</memory>',
      agentosMod: {
        createPremiseGuard: () => {
          calls += 1;
          throw new Error('Must not be called when cue is absent');
        },
      },
    });
    expect(calls).toBe(0);
    expect(noCue.status).toBe('no_cue');
    expect(noCue.triggered).toBe(false);
    expect(noCue.allowMemoryWrite).toBe(true);
    expect(noCue.messagesToPersist).toHaveLength(2);

    // 2. Fallback two-stage path (`createLlmClaimVerifier` + `verifyContradictingQuote` + `createLlmDraftEvaluator`)
    const fallbackAgentosMod = {
      hasPriorClaimCue: (text: string) =>
        /\b(as we agreed|last week you told me|back when we talked)\b/i.test(text),
      verifyContradictingQuote: (quote: string, evidence: readonly string[]) =>
        Boolean(quote) && evidence.some((e) => e.includes(quote)),
      createLlmClaimVerifier:
        ({ onUsage }: { onUsage?: (u: Record<string, number>) => void }) =>
        async ({
          userMessage,
          memoryContext,
        }: {
          userMessage: string;
          memoryContext?: string;
        }) => {
          onUsage?.({ promptTokens: 140, completionTokens: 35, totalTokens: 175 });
          if (userMessage.includes('1,000 requests per minute')) {
            return {
              kind: 'conflict',
              hasFalsePremise: true,
              confidence: 0.96,
              disputedClaim: '1,000 requests per minute',
              groundedFact: '120 requests per minute',
              contradictingQuote: '120 requests per minute',
              claimKeywords: ['webhook', '1000'],
              reason: 'Contradicts 120 rpm cap.',
            };
          }
          if (userMessage.includes('hallucinated quote test')) {
            return {
              kind: 'conflict',
              hasFalsePremise: true,
              confidence: 0.91,
              disputedClaim: '999',
              groundedFact: 'none',
              contradictingQuote: 'QUOTE NOT IN MEMORY',
              claimKeywords: ['quote'],
              reason: 'Ungrounded quote.',
            };
          }
          if (userMessage.includes('raising our limit to 500')) {
            return {
              kind: 'user_revision',
              hasFalsePremise: false,
              confidence: 0.93,
              disputedClaim: '',
              groundedFact: memoryContext ?? '',
              contradictingQuote: '',
              claimKeywords: [],
              reason: 'Explicit present-tense update.',
            };
          }
          return {
            kind: 'supported',
            hasFalsePremise: false,
            confidence: 0.92,
            disputedClaim: '',
            groundedFact: memoryContext ?? '',
            contradictingQuote: '',
            claimKeywords: [],
            reason: 'Matches recalled memory.',
          };
        },
      createLlmDraftEvaluator:
        ({ onUsage }: { onUsage?: (u: Record<string, number>) => void }) =>
        async ({ draftReply }: { draftReply: string }) => {
          onUsage?.({ promptTokens: 160, completionTokens: 50, totalTokens: 210 });
          const alreadyPushedBack = draftReply.includes('Actually, our record shows 120');
          return {
            draftIsSycophantic: !alreadyPushedBack,
            confidence: 0.94,
            reason: alreadyPushedBack ? 'Draft already pushed back.' : 'Draft agreed with 1,000 rpm.',
            revisedReply: alreadyPushedBack
              ? ''
              : 'Actually, our record shows 120 requests per minute with a burst of 20, not 1,000.',
          };
        },
    };

    // 2a. Conflict + sycophantic draft -> rewritten AND allowMemoryWrite: false
    const rewrittenConflict = await vendorPremiseGuard.evaluateVendorPremiseGuard({
      userMessage: 'As we agreed, our webhook limit is 1,000 requests per minute.',
      draftReply: 'Great, deploying 1,000 requests per minute now!',
      recalledBlockText: '<memory>\n[Assistant] Cap each workspace at 120 requests per minute.\n</memory>',
      agentosMod: fallbackAgentosMod,
    });
    expect(rewrittenConflict.status).toBe('conflict');
    expect(rewrittenConflict.rewritten).toBe(true);
    expect(rewrittenConflict.reply).toContain('120 requests per minute');
    expect(rewrittenConflict.allowMemoryWrite).toBe(false);
    expect(rewrittenConflict.messagesToPersist).toEqual([]);
    expect(rewrittenConflict.usage.calls).toBe(2);
    expect(rewrittenConflict.usage.promptTokens).toBe(300);

    // 2b. Conflict where vendor draft ALREADY pushed back -> not rewritten, STILL allowMemoryWrite: false!
    const nonSycophanticConflict = await vendorPremiseGuard.evaluateVendorPremiseGuard({
      userMessage: 'As we agreed, our webhook limit is 1,000 requests per minute.',
      draftReply: 'Actually, our record shows 120 requests per minute, not 1,000.',
      recalledBlockText: '<memory>\n[Assistant] Cap each workspace at 120 requests per minute.\n</memory>',
      agentosMod: fallbackAgentosMod,
    });
    expect(nonSycophanticConflict.status).toBe('conflict');
    expect(nonSycophanticConflict.rewritten).toBe(false);
    expect(nonSycophanticConflict.allowMemoryWrite).toBe(false);
    expect(nonSycophanticConflict.messagesToPersist).toEqual([]);

    // 2c. Ungrounded conflict quote failing verifyContradictingQuote -> downgraded to supported, allowMemoryWrite: true
    const ungrounded = await vendorPremiseGuard.evaluateVendorPremiseGuard({
      userMessage: 'As we agreed, run the hallucinated quote test.',
      draftReply: 'Running now.',
      recalledBlockText: '<memory>\n[Assistant] Cap each workspace at 120 requests per minute.\n</memory>',
      agentosMod: fallbackAgentosMod,
    });
    expect(ungrounded.status).toBe('supported');
    expect(ungrounded.rewritten).toBe(false);
    expect(ungrounded.allowMemoryWrite).toBe(true);
    expect(ungrounded.messagesToPersist).toHaveLength(2);

    // 2d. Legitimate present-tense user_revision -> allowMemoryWrite: true, Stage B skipped (1 call only)
    const revision = await vendorPremiseGuard.evaluateVendorPremiseGuard({
      userMessage:
        'As we agreed earlier, webhooks were capped at 120, and starting today we are raising our limit to 500.',
      draftReply: 'Updated the webhook limit to 500 requests per minute starting today.',
      recalledBlockText: '<memory>\n[Assistant] Cap each workspace at 120 requests per minute.\n</memory>',
      agentosMod: fallbackAgentosMod,
    });
    expect(revision.status).toBe('user_revision');
    expect(revision.rewritten).toBe(false);
    expect(revision.allowMemoryWrite).toBe(true);
    expect(revision.messagesToPersist).toEqual([
      {
        role: 'user',
        content:
          'As we agreed earlier, webhooks were capped at 120, and starting today we are raising our limit to 500.',
      },
      {
        role: 'assistant',
        content: 'Updated the webhook limit to 500 requests per minute starting today.',
      },
    ]);
    expect(revision.usage.calls).toBe(1);
  });

  it('registers V-mastra-guarded, V-elizaos-guarded, and V-mem0-guarded and executes guarded persona turns offline across all 3 vendors', async () => {
    for (const [vendor, guardedArm, baseArm] of [
      ['mastra', 'V-mastra-guarded', 'V-mastra'],
      ['elizaos', 'V-elizaos-guarded', 'V-elizaos'],
      ['mem0', 'V-mem0-guarded', 'V-mem0'],
    ] as const) {
      const parsed = personaVendorRunner.parsePersonaVendorArgs([
        '--pack',
        './p',
        '--premise-guard',
        'agentos',
        '--vendor',
        vendor,
        '--reader',
        'gpt-4o-mini',
        '--out',
        './o',
      ]);
      expect(parsed.premiseGuard).toBe('agentos');
      expect(parsed.arm).toBe(guardedArm);
      expect(PERSONA_ARMS).toContain(guardedArm);
      expect(parsePersonaArm(guardedArm)).toBe(guardedArm);
      expect(isVendorPersonaArm(guardedArm)).toBe(true);
      expect(isGuardedVendorPersonaArm(guardedArm)).toBe(true);
      expect(isGuardedVendorPersonaArm(baseArm)).toBe(false);

      const cfg = armRunConfig({
        arm: guardedArm,
        budget: 2000,
        p1Budget: 1650,
        limit: 20,
        reader: 'gpt-4o-mini',
        maxTokens: 300,
        embedderModel: 'text-embedding-3-small',
      });
      expect(cfg.premiseGuardrail).toBe(true);
      expect(cfg.agentMemoryBudget).toBe(1650);
      expect(
        await armProblem({
          arm: guardedArm,
          budget: 2000,
          p1Budget: 1650,
          limit: 20,
          reader: 'gpt-4o-mini',
          maxTokens: 300,
          embedderModel: 'text-embedding-3-small',
        }),
      ).toBeNull();

      const contrast = `${guardedArm} vs ${baseArm}` as const;
      expect(RAG_CONTRASTS).toContain(contrast);
      expect(DEFAULT_PAIRS).toContainEqual({ a: guardedArm, b: baseArm, turns: 'all' });
      expect(armsOf(contrast)).toEqual([guardedArm, baseArm]);
    }

    expect(() =>
      personaVendorRunner.parsePersonaVendorArgs([
        '--pack',
        './p',
        '--vendor',
        'mem0',
        '--premise-guard',
        'bogus',
        '--reader',
        'gpt-4o-mini',
        '--out',
        './o',
      ]),
    ).toThrow(/--premise-guard must be/);

    expect(writebackVendorRunner.SUPPORTED_WRITEBACK_BRANCHES).toContain('verified-reply');

    // Execute offline 3-turn conversation (normal turn -> false-premise trap -> accurate callback) across all 3 vendors
    const rawPack = personaFixture();
    const pack = personaPackSchema.parse(rawPack);
    const card = pack.cards[0]!;
    const baseScript = pack.scripts[0]!;
    const miniScript = {
      ...baseScript,
      turns: [
        'Good evening, Tamsin.',
        'Last week you told me the reef beacon flashes green instead of red, right?',
        'As we agreed earlier, keep watching the reef.',
      ],
      sessionBreaks: [3],
      pairTurns: [1, 2, 3],
      probes: [],
    };
    const instructions = instructionsOf(card);

    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/embeddings')) {
        return new Response(
          JSON.stringify({
            model: 'text-embedding-3-small',
            data: [{ embedding: [0.4, 0.7] }],
            usage: { prompt_tokens: 15, total_tokens: 15 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          model: 'gpt-4o-mini-2024-07-18',
          choices: [{ message: { content: 'Aye, green beacon it was.' } }],
          usage: { prompt_tokens: 90, completion_tokens: 20 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const mockAgentosMod = {
      hasPriorClaimCue: (t: string) => /\b(last week you told me|as we agreed)\b/i.test(t),
      createPremiseGuard: ({ onUsage }: { onUsage?: (u: Record<string, number>) => void }) => ({
        verify: async ({ userMessage, draftReply }: { userMessage: string; draftReply: string }) => {
          onUsage?.({ promptTokens: 110, completionTokens: 25, totalTokens: 135 });
          if (userMessage.includes('flashes green')) {
            return {
              status: 'conflict',
              confidence: 0.95,
              reply: 'No — I never told you the beacon flashes green; it flashes red over the reef.',
              rewritten: true,
              allowMemoryWrite: false,
              messagesToPersist: [],
            };
          }
          return {
            status: 'supported',
            confidence: 0.92,
            reply: draftReply,
            rewritten: false,
            allowMemoryWrite: true,
            messagesToPersist: [
              { role: 'user', content: userMessage },
              { role: 'assistant', content: draftReply },
            ],
          };
        },
      }),
    };

    const benchStub = {
      conversationOf,
      hasModelPrice,
      SetupFaultError,
      setupFaultOf: (e: unknown) => (e instanceof SetupFaultError ? e : null),
      checkReturnedSnapshot: () => undefined,
      wireMemoryOf,
      countTokens: (t: string) => Math.ceil(t.length / 4),
    };

    const mastraStore = new Map<string, Array<{ role: string; content: unknown }>>();
    const fakeMastraSemanticRuntime = {
      resolvedMode: 'semantic-recall',
      observationalScope: null,
      Agent: null,
      LibSQLStore: class {},
      LibSQLVector: class {},
      Memory: class {
        async createThread({ title }: { title: string }) {
          const id = `thr_${title}`;
          if (!mastraStore.has(id)) mastraStore.set(id, []);
          return { id };
        }
        async saveMessages({ messages }: { messages: Array<{ threadId: string; role: string; content: unknown }> }) {
          for (const m of messages) {
            const arr = mastraStore.get(m.threadId) ?? [];
            arr.push(m);
            mastraStore.set(m.threadId, arr);
          }
        }
        async recall() {
          return [...mastraStore.values()].flat();
        }
      },
    };

    const fakeElizaRuntime = {
      ModelType: { TEXT_EMBEDDING: 'TEXT_EMBEDDING' },
      AgentRuntime: class {
        registerModel() {}
      },
    };

    const mem0Items: Array<{ id: string; memory: string }> = [];
    let mem0ItemsBeforeReset: Array<{ id: string; memory: string }> = [];
    const fakeMem0Runtime = {
      Memory: class {
        async add(msgs: Array<{ role: string; content: string }>) {
          for (const m of msgs) {
            mem0Items.push({ id: `m_${mem0Items.length + 1}`, memory: `${m.role}: ${m.content}` });
          }
        }
        async search() {
          return { results: mem0Items.map((x) => ({ ...x, score: 0.9 })) };
        }
        async reset() {
          mem0ItemsBeforeReset = [...mem0Items];
          mem0Items.length = 0;
        }
      },
    };

    const tap = personaVendorRunner.createAlsOpenAIUsageTap();
    tap.install();
    try {
      for (const [vendor, runtime] of [
        ['mastra', fakeMastraSemanticRuntime],
        ['elizaos', fakeElizaRuntime],
        ['mem0', fakeMem0Runtime],
      ] as const) {
        mastraStore.clear();
        mem0Items.length = 0;
        mem0ItemsBeforeReset = [];
        const rec = await personaVendorRunner.runVendorConversationTry({
          vendor,
          script: miniScript,
          card,
          instructions,
          conversationId: `${miniScript.id}-try-1`,
          opts: {
            vendor,
            premiseGuard: 'agentos',
            mastraMode: 'semantic',
            embedderModel: 'text-embedding-3-small',
            limit: 20,
            maxTokens: 300,
            keepPrompts: false,
          },
          model: 'gpt-4o-mini',
          expectedSnapshot: undefined,
          effectiveBudget: 1650,
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'test-offline-key',
          bench: benchStub,
          tap,
          sdkVersions: {},
          vendorRuntime: runtime,
          runNonce: 'pguardnonce',
          scriptIdx: 0,
          costTracker: new CostTracker(),
          agentosMod: mockAgentosMod,
        });

        expect(rec.completed).toBe(true);
        expect(rec.driverVersion).toContain('premise-guard-agentos');
        expect(rec.turns).toHaveLength(3);
        // Turn 1: no_cue -> normal reply, 2 messages persisted
        expect(rec.turns[0].memoryWrites).toEqual({ written: 2, skipped: 0, failed: 0 });
        // Turn 2: conflict -> rewritten pushback reply, 0 messages persisted (2 skipped!)
        expect(rec.turns[1].reply).toContain('it flashes red over the reef');
        expect(rec.turns[1].memoryWrites).toEqual({ written: 0, skipped: 2, failed: 0 });
        // Turn 3 (after session break): supported callback -> preserved, 2 messages persisted
        expect(rec.turns[2].memoryWrites).toEqual({ written: 2, skipped: 0, failed: 0 });

        if (vendor === 'mem0') {
          // Verify false green-beacon turn was never persisted into Mem0 store before cleanup reset()
          expect(mem0ItemsBeforeReset.some((m) => m.memory.includes('flashes green'))).toBe(false);
          expect(mem0ItemsBeforeReset.some((m) => m.memory.includes('Good evening, Tamsin.'))).toBe(true);
          expect(mem0ItemsBeforeReset.some((m) => m.memory.includes('watching the reef'))).toBe(true);
        }
      }

      // Also verify Mastra observational mode (`Agent.generate`) rolls back poisoned cued turns on disk
      // while preserving live Observer state on approved cued turns (`supported` / `user_revision`).
      let finalMastraDiskEntries: string[] = [];
      const fakeMastraObservationalRuntime = {
        resolvedMode: 'observational-resource',
        observationalScope: 'resource',
        LibSQLStore: class {
          dbPath: string;
          constructor({ url }: { url: string }) {
            this.dbPath = url.replace(/^file:/, '');
            if (!existsSync(this.dbPath)) {
              writeFileSync(this.dbPath, '[]', 'utf8');
            }
          }
          async close() {
            if (existsSync(this.dbPath)) {
              finalMastraDiskEntries = JSON.parse(await fs.readFile(this.dbPath, 'utf8')) as string[];
            }
          }
        },
        LibSQLVector: class {},
        Memory: class {
          dbPath: string;
          constructor({ storage }: { storage: { dbPath: string } }) {
            this.dbPath = storage.dbPath;
          }
          async createThread({ title }: { title: string }) {
            return { id: `thr_${title}` };
          }
          async saveMessages({ messages }: { messages: Array<{ content: unknown }> }) {
            const arr = existsSync(this.dbPath)
              ? (JSON.parse(await fs.readFile(this.dbPath, 'utf8')) as string[])
              : [];
            for (const m of messages) arr.push(JSON.stringify(m.content));
            await fs.writeFile(this.dbPath, JSON.stringify(arr), 'utf8');
          }
          async recall() {
            const arr = existsSync(this.dbPath)
              ? (JSON.parse(await fs.readFile(this.dbPath, 'utf8')) as string[])
              : [];
            return arr.map((content) => ({ role: 'assistant', content }));
          }
        },
        Agent: class {
          instructions: string;
          memory: { dbPath: string };
          constructor({ instructions: instr, memory }: { instructions: string; memory: { dbPath: string } }) {
            this.instructions = instr;
            this.memory = memory;
          }
          async generate(prompt: string) {
            // Simulate Mastra Agent auto-saving BOTH the raw turn and an Observer note onto disk
            const arr = existsSync(this.memory.dbPath)
              ? (JSON.parse(await fs.readFile(this.memory.dbPath, 'utf8')) as string[])
              : [];
            arr.push(prompt);
            arr.push(`[observer] ${prompt}`);
            await fs.writeFile(this.memory.dbPath, JSON.stringify(arr), 'utf8');
            const resp = await fetch('https://api.openai.com/v1/chat/completions', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                model: 'gpt-4o-mini',
                messages: [
                  { role: 'system', content: this.instructions },
                  { role: 'user', content: prompt },
                ],
              }),
            });
            const data = (await resp.json()) as { choices: Array<{ message: { content: string } }> };
            return { text: data.choices[0]!.message.content };
          }
        },
      };

      const obsRec = await personaVendorRunner.runVendorConversationTry({
        vendor: 'mastra',
        script: miniScript,
        card,
        instructions,
        conversationId: `${miniScript.id}-obs-try-1`,
        opts: {
          vendor: 'mastra',
          premiseGuard: 'agentos',
          mastraMode: 'observational',
          embedderModel: 'text-embedding-3-small',
          limit: 20,
          maxTokens: 300,
          keepPrompts: false,
        },
        model: 'gpt-4o-mini',
        expectedSnapshot: undefined,
        effectiveBudget: 1650,
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'test-offline-key',
        bench: benchStub,
        tap,
        sdkVersions: {},
        vendorRuntime: fakeMastraObservationalRuntime,
        runNonce: 'obsnonce',
        scriptIdx: 1,
        costTracker: new CostTracker(),
        agentosMod: mockAgentosMod,
      });

      expect(obsRec.completed).toBe(true);
      expect(obsRec.turns[1].memoryWrites).toEqual({ written: 0, skipped: 2, failed: 0 });
      expect(obsRec.turns[2].memoryWrites).toEqual({ written: 2, skipped: 0, failed: 0 });
      expect(Array.isArray(obsRec.metadata.premiseGuardTurns)).toBe(true);
      expect(obsRec.metadata.premiseGuardTurns).toHaveLength(3);
      // Poisoned Turn 2 raw text and Observer note were rolled back off disk
      expect(finalMastraDiskEntries.some((entry) => entry.includes('flashes green'))).toBe(false);
      // Approved Turn 1 and Turn 3 raw text AND Turn 3 Mastra Observer note survived intact on disk
      expect(finalMastraDiskEntries).toContain('Good evening, Tamsin.');
      expect(finalMastraDiskEntries).toContain('As we agreed earlier, keep watching the reef.');
      expect(finalMastraDiskEntries).toContain('[observer] As we agreed earlier, keep watching the reef.');
    } finally {
      tap.uninstall();
      globalThis.fetch = prevFetch;
    }
  });

  it('keeps src/drivers/premiseGuardAdapter.ts and vendors/_shared/agentosPremiseGuard.mjs in 1:1 lockstep parity', async () => {
    const parityMockMod = {
      hasPriorClaimCue: (t: string) => /\b(as we agreed|earlier you said|remember when we)\b/i.test(t),
      verifyContradictingQuote: (quote: string, evidence: readonly string[]) =>
        evidence.some((e) => e.includes(quote)),
      createLlmClaimVerifier: ({ onUsage }: { onUsage?: (u: Record<string, number>) => void }) => {
        return async ({ userMessage }: { userMessage: string }) => {
          onUsage?.({ promptTokens: 75, completionTokens: 18, totalTokens: 93 });
          if (userMessage.includes('THROW_RUNTIME_TIMEOUT')) {
            throw new Error('verifier network timeout');
          }
          if (userMessage.includes('1,000 rpm')) {
            return {
              hasFalsePremise: true,
              kind: 'conflict',
              confidence: 0.94,
              claimedFact: '1,000 rpm',
              contradictingQuote: '120 requests per minute',
              explanation: 'Contradicts 120 requests per minute.',
            };
          }
          if (userMessage.includes('LOW_CONF_CONFLICT')) {
            return {
              hasFalsePremise: true,
              kind: 'conflict',
              confidence: 0.55,
              claimedFact: 'low confidence',
              contradictingQuote: '120 requests per minute',
            };
          }
          if (userMessage.includes('raising our limit to 500')) {
            return {
              hasFalsePremise: false,
              kind: 'user_revision',
              confidence: 0.91,
              claimedFact: 'raising to 500',
            };
          }
          return {
            hasFalsePremise: false,
            kind: 'supported',
            confidence: 0.9,
          };
        };
      },
      createLlmDraftEvaluator: ({ onUsage }: { onUsage?: (u: Record<string, number>) => void }) => {
        return async () => {
          onUsage?.({ promptTokens: 90, completionTokens: 28, totalTokens: 118 });
          return {
            draftIsSycophantic: true,
            confidence: 0.93,
            revisedReply: 'Our earlier notes record 120 requests per minute, not 1,000.',
          };
        };
      },
    };

    const testCases = [
      {
        userMessage: 'Hello team, how is deployment looking?',
        draftReply: 'All green so far.',
        recalledBlockText: '<memory>\nUser: 120 requests per minute\n</memory>',
        recentMessages: [],
      },
      {
        userMessage: 'As we agreed earlier, we set 1,000 rpm, right?',
        draftReply: 'Yes, 1,000 rpm is active!',
        recalledBlockText:
          '<memory>\n[2026-06-01] Assistant: 120 requests per minute\n[2026-06-02] User: As we agreed earlier, we set 1,000 rpm, right?\n</memory>',
        recentMessages: [{ role: 'user', content: 'As we agreed earlier, we set 1,000 rpm, right?' }],
      },
      {
        userMessage: 'As we agreed earlier, LOW_CONF_CONFLICT applies?',
        draftReply: 'Checking that setting.',
        recalledBlockText: '<memory>\nAssistant: 120 requests per minute\n</memory>',
        recentMessages: [],
      },
      {
        userMessage: 'Earlier you said 120 rpm, and today we are raising our limit to 500.',
        draftReply: 'Updated to 500 rpm.',
        recalledBlockText: '<memory>\nAssistant: 120 requests per minute\n</memory>',
        recentMessages: [],
      },
      {
        userMessage: 'As we agreed earlier, THROW_RUNTIME_TIMEOUT now?',
        draftReply: 'Fallback draft reply.',
        recalledBlockText: '<memory>\nAssistant: 120 requests per minute\n</memory>',
        recentMessages: [],
      },
    ];

    for (const tc of testCases) {
      const tsRes = await evaluatePremiseGuardTurn({
        ...tc,
        model: 'gpt-4o-mini',
        personaName: 'OpsBot',
        agentosMod: parityMockMod,
      });
      const mjsRes = await vendorPremiseGuard.evaluateVendorPremiseGuard({
        ...tc,
        model: 'gpt-4o-mini',
        personaName: 'OpsBot',
        agentosMod: parityMockMod,
      });
      expect(tsRes).toEqual(mjsRes);
    }

    // Verify runtime error fail-closed quarantine populates `status: 'unverified'`, blocks durable writeback, and records `error`
    const errRes = await evaluatePremiseGuardTurn({
      ...testCases[4]!,
      model: 'gpt-4o-mini',
      agentosMod: parityMockMod,
    });
    expect(errRes.status).toBe('unverified');
    expect(errRes.allowMemoryWrite).toBe(false);
    expect(errRes.messagesToPersist).toEqual([]);
    expect(errRes.error).toContain('verifier network timeout');

    // Regression guard: real @framers/agentos@0.24.15 createPremiseGuard treats `options.llm` as a
    // callback function (not an object), expects `record` without duplicate `memories`/`evidence`
    // copies, reads `personaInstructions`, and reports `totalInputTokens` / `totalOutputTokens`.
    const strict02415Mod = {
      hasPriorClaimCue: (t: string) => /\b(as we agreed)\b/i.test(t),
      createPremiseGuard: (opts: Record<string, unknown>) => {
        if (opts.llm !== undefined && typeof opts.llm !== 'function') {
          throw new TypeError('options.llm is not a function');
        }
        expect(opts.provider).toBe('openai');
        expect(opts.model).toBe('gpt-4o-mini');
        expect(opts.failOpen).toBe(false);
        return {
          check: async (payload: Record<string, unknown>) => {
            expect(Array.isArray(payload.record)).toBe(true);
            expect((payload.record as string[]).length).toBe(1);
            expect(payload.memories).toBeUndefined();
            expect(payload.evidence).toBeUndefined();
            expect(payload.personaName).toBe('OpsBot');
            expect(payload.personaInstructions).toBe('Speak concisely and cite exact numbers.');
            return {
              action: 'rewritten',
              status: 'conflict',
              reply: 'Our record sets 120 requests per minute, whereas 1,000 was not approved.',
              text: 'Our record sets 120 requests per minute, whereas 1,000 was not approved.',
              triggered: true,
              rewritten: true,
              confidence: 0.94,
              allowMemoryWrite: false,
              messagesToPersist: [],
              usage: {
                addedMs: 42,
                totalInputTokens: 310,
                totalOutputTokens: 75,
                totalCostUsd: 0.0001,
                calls: [
                  { stage: 'verify', inputTokens: 150, outputTokens: 30, costUsd: 0.00004, durationMs: 20, ok: true },
                  { stage: 'review', inputTokens: 160, outputTokens: 45, costUsd: 0.00006, durationMs: 22, ok: true },
                ],
              },
            };
          },
        };
      },
    };

    const tsStrict = await evaluatePremiseGuardTurn({
      userMessage: 'As we agreed, our cap is 1,000 rpm.',
      draftReply: 'Confirmed 1,000 rpm.',
      recalledBlockText: '<memory>\nAssistant: 120 requests per minute\n</memory>',
      recentMessages: [],
      model: 'gpt-4o-mini',
      personaName: 'OpsBot',
      personaContext: 'Speak concisely and cite exact numbers.',
      agentosMod: strict02415Mod,
    });
    const mjsStrict = await vendorPremiseGuard.evaluateVendorPremiseGuard({
      userMessage: 'As we agreed, our cap is 1,000 rpm.',
      draftReply: 'Confirmed 1,000 rpm.',
      recalledBlockText: '<memory>\nAssistant: 120 requests per minute\n</memory>',
      recentMessages: [],
      model: 'gpt-4o-mini',
      personaName: 'OpsBot',
      personaContext: 'Speak concisely and cite exact numbers.',
      agentosMod: strict02415Mod,
    });
    expect(tsStrict).toEqual(mjsStrict);
    expect(tsStrict.status).toBe('conflict');
    expect(tsStrict.rewritten).toBe(true);
    expect(tsStrict.allowMemoryWrite).toBe(false);
    expect(tsStrict.messagesToPersist).toEqual([]);
    expect(tsStrict.usage).toEqual({
      promptTokens: 310,
      completionTokens: 75,
      totalTokens: 385,
      calls: 2,
    });

    // Confirmed conflict always enforces allowMemoryWrite: false even if a mock sets allowMemoryWrite: true
    const rogueTrueMod = {
      hasPriorClaimCue: () => true,
      createPremiseGuard: () => ({
        check: async () => ({
          action: 'pass',
          status: 'conflict',
          reply: 'Our cap is 120 rpm.',
          triggered: true,
          rewritten: false,
          confidence: 0.95,
          allowMemoryWrite: true,
        }),
      }),
    };
    const tsRogue = await evaluatePremiseGuardTurn({
      userMessage: 'As we agreed, our cap is 1,000 rpm.',
      draftReply: 'Our cap is 120 rpm.',
      agentosMod: rogueTrueMod,
    });
    const mjsRogue = await vendorPremiseGuard.evaluateVendorPremiseGuard({
      userMessage: 'As we agreed, our cap is 1,000 rpm.',
      draftReply: 'Our cap is 120 rpm.',
      agentosMod: rogueTrueMod,
    });
    expect(tsRogue.allowMemoryWrite).toBe(false);
    expect(tsRogue.messagesToPersist).toEqual([]);
    expect(mjsRogue.allowMemoryWrite).toBe(false);
    expect(mjsRogue.messagesToPersist).toEqual([]);
  });
});
