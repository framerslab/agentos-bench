/**
 * @file setupFaultReview.spec.ts
 * @description Edges of the setup-fault and snapshot rules: a grade cached before a judge's snapshot was checked
 * never serves a pinned run; a setup fault wins over another worker's error, and the runner waits for every running
 * case before it throws; a provider error is a setup fault by its status and code, not by words its body echoes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BenchmarkRunner, computeCaseRunKeyParts, resolveRunConfig } from '../src/core/BenchmarkRunner.js';
import { Cache } from '../src/core/Cache.js';
import type { BenchCase, BenchContext, BenchResult, CaseResult, CaseRun, IBenchmark, RunConfig } from '../src/core/IBenchmark.js';
import { ProviderHttpError, SetupFaultError, setupFaultOf } from '../src/core/setupFault.js';
import { resetGmiDriver } from '../src/drivers/gmiDriver.js';
import { LongMemEvalJudge, LongMemEvalS, MockReader, OpenAIHttpReader } from '../src/index.js';
import { startOpenAiStub, type OpenAiStub, type StubChat } from './helpers/openaiStub.js';

const JUDGE = 'gpt-4o-2024-08-06';
const CASES = [
  {
    question_id: 'edge-1',
    question_type: 'single-session-user',
    question: 'What is my coffee order?',
    answer: 'oat flat white',
    question_date: '2026-04-18',
    haystack_sessions: [
      [
        { role: 'user', content: 'My coffee order is an oat flat white.' },
        { role: 'assistant', content: 'Noted, an oat flat white.' },
      ],
    ],
    haystack_dates: ['2026-04-01'],
    haystack_session_ids: ['s0'],
  },
];
const isJudge = (chat: StubChat): boolean => chat.body.model.startsWith('gpt-4o-2024');

describe('setup faults and pinned snapshots, at their edges', () => {
  let tmp: string;
  let dataDir: string;
  let resultsDir: string;
  let stub: OpenAiStub | undefined;
  const saved: Record<string, string | undefined> = {};

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-bench-edges-'));
    dataDir = path.join(tmp, 'data');
    resultsDir = path.join(tmp, 'results');
    await fs.mkdir(path.join(dataDir, 'longmemeval'), { recursive: true });
    await fs.writeFile(path.join(dataDir, 'longmemeval', 'longmemeval_s.json'), JSON.stringify(CASES));
    for (const name of ['OPENAI_API_KEY', 'OPENAI_BASE_URL']) saved[name] = process.env[name];
    process.env.OPENAI_API_KEY = 'stub-upstream-key';
  });
  afterEach(async () => {
    await resetGmiDriver();
    await stub?.close();
    stub = undefined;
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it('keys a dated judge apart from grades no snapshot check made', () => {
    const config = resolveRunConfig({ reader: 'gpt-4o-mini', memoryMode: 'full-cognitive', replayMode: 'observe' } as RunConfig);
    const keys = (judgeModel: string) =>
      computeCaseRunKeyParts(config, { benchmarkId: 'longmemeval-s', benchmarkVersion: '1.0.0', caseId: 'edge-1', judgeModel, judgeRubricVersion: 'r' });
    expect(keys(JUDGE).resultKeyParts).toContain('judge-snapshot-checked/1');
    expect(keys('gpt-4o').resultKeyParts).not.toContain('judge-snapshot-checked/1');
    // The answer does not depend on the judge: its key is the same either way
    expect(keys(JUDGE).runKeyParts).toEqual(keys('gpt-4o').runKeyParts.map((p) => (p === 'gpt-4o' ? JUDGE : p)));
  });

  it(
    'never serves a pinned run a judgment memoized before the judge\'s snapshot was checked',
    async () => {
      stub = await startOpenAiStub((chat) => (isJudge(chat) ? 'yes' : 'An oat flat white.'), {
        model: (chat) => (isJudge(chat) ? 'gpt-4o-2024-11-20' : undefined),
      });
      process.env.OPENAI_BASE_URL = stub.url;
      const bench = new LongMemEvalS({ reader: new MockReader('gpt-4o-mini'), variant: 's' });
      // The judgment an earlier release memoized for this answer, under the key it used then
      await new Cache(path.join(dataDir, 'cache')).set(
        'judge',
        { score: 1, correct: true, reasoning: 'yes', judgeModel: JUDGE, tokensIn: 0, tokensOut: 1, rubricVersion: new LongMemEvalJudge({ reader: new MockReader(JUDGE) }).rubricVersion },
        bench.id, bench.version, 'edge-1', 'gpt-4o-mini', 'full-cognitive', 'observe', JUDGE,
        new LongMemEvalJudge({ reader: new MockReader(JUDGE) }).rubricVersion, 'An oat flat white.',
      );
      const run = new BenchmarkRunner({
        dataDir,
        resultsDir,
        judge: new LongMemEvalJudge({ reader: new OpenAIHttpReader(JUDGE, 'stub-key', { baseUrl: stub.url }) }),
        scratchRoot: path.join(tmp, 'scratch'),
      }).run(bench, { reader: 'gpt-4o-mini', memoryMode: 'full-cognitive', replayMode: 'observe', concurrency: 1, driver: 'gmi', embedderModel: 'text-embedding-3-small' } as RunConfig);
      // The judge is asked, names another snapshot, and the run stops
      await expect(run).rejects.toBeInstanceOf(SetupFaultError);
      expect(stub.chat.filter(isJudge)).toHaveLength(1);
      expect(existsSync(resultsDir)).toBe(false);
    },
    120_000,
  );

  it('lets a setup fault win over another worker\'s error, and waits for the running cases before it throws', async () => {
    let faultedAt = 0;
    let erroredAt = 0;
    const cases: BenchCase[] = ['a', 'b'].map((id) => ({ id, type: 't', question: 'q', expected: 'x', haystack: [] }) as unknown as BenchCase);
    const bench: IBenchmark = {
      id: 'edges',
      version: '1',
      family: 'external',
      setup: async () => undefined,
      loadTestCases: async () => cases,
      runCase: async (c): Promise<CaseRun> => {
        if (c.id === 'a') {
          await new Promise((resolve) => setTimeout(resolve, 200));
          faultedAt = Date.now();
          throw new SetupFaultError('the provider refused the key (HTTP 401)');
        }
        erroredAt = Date.now();
        // A value the case cache cannot write: the worker's own error, outside the case's
        return { caseId: c.id, actualOutput: 'x', latencyMs: 0, tokensIn: 0, tokensOut: 0, usd: 0, metadata: { big: BigInt(1) } };
      },
      scoreCase: async (_c, run): Promise<CaseResult> => ({ ...run, score: 1, passed: true }),
      aggregate: (results) => ({ accuracy: 1, passedCases: results.length, byType: {}, cases: results }) as unknown as BenchResult,
    } as unknown as IBenchmark;
    const run = new BenchmarkRunner({
      dataDir,
      resultsDir,
      judge: new LongMemEvalJudge({ reader: new MockReader('gpt-4o') }),
      scratchRoot: path.join(tmp, 'scratch'),
    }).run(bench, { reader: 'gpt-4o-mini', memoryMode: 'none', replayMode: 'ingest', concurrency: 2 } as RunConfig);
    await expect(run).rejects.toBeInstanceOf(SetupFaultError);
    expect(erroredAt).toBeGreaterThan(0);
    expect(faultedAt).toBeGreaterThan(erroredAt);
  });

  it('reads a provider error as a setup fault by its status and code, never by words its body echoes', async () => {
    let failure: { status: number; code: string; message: string } | undefined;
    stub = await startOpenAiStub(() => 'yes', { error: () => failure });
    const reader = new OpenAIHttpReader(JUDGE, 'stub-key', { baseUrl: stub.url });
    const thrown = async () => reader.invoke({ user: 'x' }).then(() => undefined, (error: unknown) => error);
    failure = { status: 400, code: 'invalid_value', message: "Invalid value for 'user': 'insufficient_quota, Incorrect API key provided'." };
    let error = await thrown();
    expect(error).toBeInstanceOf(Error);
    expect(setupFaultOf(error)).toBeNull();
    failure = { status: 429, code: 'insufficient_quota', message: 'You exceeded your current quota, please check your plan and billing details.' };
    error = await thrown();
    expect(setupFaultOf(error)?.message).toMatch(/insufficient_quota/);
    failure = { status: 401, code: 'invalid_api_key', message: 'Incorrect API key provided: stub-***.' };
    error = await thrown();
    expect(setupFaultOf(error)?.message).toMatch(/HTTP 401/);
    failure = { status: 429, code: 'rate_limit_exceeded', message: 'Rate limit reached for gpt-4o.' };
    expect(setupFaultOf(await thrown())).toBeNull();
    // A body that echoes AgentOS's wrap of a provider's words is still the body of a 400, with a code or without one
    failure = { status: 400, code: 'invalid_value', message: 'Invalid value: LLM provider error after 1 hop(s): You exceeded your current quota.' };
    expect(setupFaultOf(await thrown())).toBeNull();
    expect(setupFaultOf(new ProviderHttpError('openai', 400, undefined, 'LLM provider error after 1 hop(s): Incorrect API key provided: sk-***.'))).toBeNull();
    // An error that names no status or code is read only when it is AgentOS's wrap of a provider's own words
    expect(setupFaultOf(new Error("tool output: 'You exceeded your current quota'"))).toBeNull();
    expect(setupFaultOf(new Error('LLM provider error after 1 hop(s): You exceeded your current quota, please check your plan and billing details.'))?.message).toMatch(/insufficient_quota/);
    expect(setupFaultOf(new Error('LLM provider error after 1 hop(s): Incorrect API key provided: sk-***.'))?.message).toMatch(/HTTP 401/);
  });

  it('stops the run when a router classifier is refused, instead of routing by its fallback', async () => {
    const answer = () => ({ text: 'An oat flat white.', tokensIn: 20, tokensOut: 5, model: 'gpt-4o-mini', latencyMs: 0 });
    const judge = new MockReader('gpt-4o').on(
      () => true,
      () => ({ text: 'yes', tokensIn: 20, tokensOut: 1, model: 'gpt-4o', latencyMs: 0 }),
    );
    const bench = new LongMemEvalS({
      variant: 's',
      reader: new MockReader('gpt-4o-mini').on(() => true, answer),
      readerByTier: { 'gpt-4o': new MockReader('gpt-4o').on(() => true, answer), 'gpt-5-mini': new MockReader('gpt-5-mini').on(() => true, answer) },
    });
    // The classifier is the one OpenAI call of the case: its key is refused
    const refused = vi.fn(async () =>
      new Response(JSON.stringify({ error: { message: 'Incorrect API key provided: stub-***.', type: 'invalid_request_error', code: 'invalid_api_key' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', refused);
    try {
      const run = new BenchmarkRunner({ dataDir, resultsDir, judge: new LongMemEvalJudge({ reader: judge }), scratchRoot: path.join(tmp, 'scratch') }).run(bench, {
        reader: 'gpt-4o-mini',
        memoryMode: 'none',
        replayMode: 'ingest',
        readerRouter: 'min-cost-best-cat-2026-04-28',
        concurrency: 1,
      } as RunConfig);
      await expect(run).rejects.toBeInstanceOf(SetupFaultError);
      expect(refused).toHaveBeenCalled();
      expect(existsSync(resultsDir)).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('pricing what a response does not name, at its edges', () => {
  it('warns with the model it tried to price, once for each such model', async () => {
    const { CostTracker } = await import('../src/core/CostTracker.js');
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (...a: unknown[]) => {
      warnings.push(a.join(' '));
    };
    try {
      const tracker = new CostTracker();
      expect(tracker.record({ category: 'reader', model: 'unreported', priceAs: 'mystery-model-a', tokensIn: 10, tokensOut: 1 })).toBe(0);
      tracker.record({ category: 'reader', model: 'unreported', priceAs: 'mystery-model-b', tokensIn: 10, tokensOut: 1 });
      tracker.record({ category: 'reader', model: 'unreported', priceAs: 'mystery-model-b', tokensIn: 10, tokensOut: 1 });
    } finally {
      console.warn = original;
    }
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("'mystery-model-a'");
    expect(warnings[1]).toContain("'mystery-model-b'");
    expect(warnings.join('\n')).not.toContain("'unreported'");
  });

  it('prices a compact release-date suffix as its model in the cost estimate', async () => {
    const { estimateRunCost } = await import('../src/core/estimateRunCost.js');
    const estimate = estimateRunCost({
      benchmarkId: 'longmemeval-s',
      family: 'external',
      caseCount: 1,
      reader: 'claude-opus-4-7-20260315' as never,
      judgeModel: 'gpt-4o-2024-08-06' as never,
      memoryMode: 'full-cognitive',
    });
    expect(estimate.warnings).toEqual([]);
  });
});
