/**
 * @file snapshotPins.spec.ts
 * @description Pinned model snapshots and setup faults, end to end on the stub. A dated id (`gpt-4o-2024-08-06`) is
 * sent as written and priced as its model; a response's own `model` is what a run records, never the id it asked
 * for; and where a run pins a snapshot, a response that names none, or another one, stops the run before any case is
 * graded. So does a refused key or an exhausted quota: each is a fault of the run's setup, never a wrong answer.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildCli } from '../src/cli.js';
import { BenchmarkRunner } from '../src/core/BenchmarkRunner.js';
import { CostTracker } from '../src/core/CostTracker.js';
import type { RunConfig } from '../src/core/IBenchmark.js';
import { SetupFaultError } from '../src/core/setupFault.js';
import { resetGmiDriver } from '../src/drivers/gmiDriver.js';
import { LongMemEvalJudge, LongMemEvalS, MockReader, OpenAIHttpReader } from '../src/index.js';
import { startOpenAiStub, type OpenAiStub, type StubChat, type StubChatOptions } from './helpers/openaiStub.js';

const JUDGE = 'gpt-4o-2024-08-06';
const SUBJECT = 'gpt-4o-mini-2024-07-18';

const CASES = [
  {
    question_id: 'pin-1',
    question_type: 'single-session-user',
    question: 'What is my coffee order?',
    answer: 'oat flat white',
    question_date: '2026-04-18',
    answer_session_ids: ['s0'],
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

/** The judge's requests carry the rubric; every other chat request the stub sees is the subject's question. */
const isJudge = (chat: StubChat): boolean => chat.body.model.startsWith('gpt-4o-2024') || chat.body.model === 'gpt-4o';

describe('pinned snapshots and setup faults', () => {
  let tmp: string;
  let dataDir: string;
  let resultsDir: string;
  let stub: OpenAiStub | undefined;
  const saved: Record<string, string | undefined> = {};

  async function startStub(options: StubChatOptions = {}): Promise<OpenAiStub> {
    stub = await startOpenAiStub((chat) => (isJudge(chat) ? 'yes' : 'An oat flat white.'), options);
    process.env.OPENAI_BASE_URL = stub.url;
    return stub;
  }

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-bench-pins-'));
    dataDir = path.join(tmp, 'data');
    resultsDir = path.join(tmp, 'results');
    await fs.mkdir(path.join(dataDir, 'longmemeval'), { recursive: true });
    await fs.writeFile(path.join(dataDir, 'longmemeval', 'longmemeval_s.json'), JSON.stringify(CASES));
    for (const name of ['OPENAI_API_KEY', 'OPENAI_BASE_URL']) saved[name] = process.env[name];
    process.env.OPENAI_API_KEY = 'stub-upstream-key';
    process.exitCode = 0;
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
    process.exitCode = 0;
  });

  it('prices a dated snapshot as its model', () => {
    const tracker = new CostTracker();
    expect(tracker.record({ category: 'judge', model: JUDGE, tokensIn: 1000, tokensOut: 1000 })).toBeCloseTo(0.0125, 10);
    expect(tracker.record({ category: 'reader', model: SUBJECT, tokensIn: 1000, tokensOut: 1000 })).toBeCloseTo(0.00075, 10);
  });

  it("sends a dated judge id as written and records the snapshot the response names", async () => {
    const s = await startStub();
    const reader = new OpenAIHttpReader(JUDGE, 'stub-key', { baseUrl: s.url });
    expect(reader.baseUrl).toBe(s.url);
    const out = await reader.invoke({ user: 'Is it right? Answer yes or no.' });
    expect(s.chat.map((c) => c.body.model)).toEqual([JUDGE]);
    expect(out.model).toBe(JUDGE);
  });

  it('records the model a response names, and never the requested id in its place', async () => {
    let named: string | null = JUDGE;
    const s = await startStub({ model: () => named });
    const reader = new OpenAIHttpReader('gpt-4o', 'stub-key', { baseUrl: s.url });
    expect((await reader.invoke({ user: 'one' })).model).toBe(JUDGE);
    named = null;
    expect((await reader.invoke({ user: 'two' })).model).toBe('unreported:gpt-4o');
  });

  it('refuses a response that names no snapshot, or another one, when the request pinned one', async () => {
    let named: string | null = null;
    const s = await startStub({ model: () => named });
    const reader = new OpenAIHttpReader(JUDGE, 'stub-key', { baseUrl: s.url });
    await expect(reader.invoke({ user: 'one' })).rejects.toBeInstanceOf(SetupFaultError);
    await expect(reader.invoke({ user: 'one' })).rejects.toThrow(/names no model/);
    named = 'gpt-4o-2024-11-20';
    await expect(reader.invoke({ user: 'two' })).rejects.toThrow(/names gpt-4o-2024-11-20.*pins gpt-4o-2024-08-06/);
  });

  const judgeOn = (s: OpenAiStub) =>
    new LongMemEvalJudge({ reader: new OpenAIHttpReader(JUDGE, 'stub-key', { baseUrl: s.url }) });
  const driverRun = (s: OpenAiStub, config: Partial<RunConfig> = {}) =>
    new BenchmarkRunner({ dataDir, resultsDir, judge: judgeOn(s), scratchRoot: path.join(tmp, 'scratch') }).run(
      new LongMemEvalS({ reader: new MockReader('gpt-4o-mini'), variant: 's' }),
      {
        reader: 'gpt-4o-mini',
        memoryMode: 'full-cognitive',
        replayMode: 'observe',
        concurrency: 1,
        driver: 'gmi',
        embedderModel: 'text-embedding-3-small',
        ...config,
      } as RunConfig,
    );

  it(
    'stops the run before grading when the judge answers on another snapshot, and saves nothing',
    async () => {
      const s = await startStub({ model: (chat) => (isJudge(chat) ? 'gpt-4o-2024-11-20' : undefined) });
      await expect(driverRun(s)).rejects.toThrow(/setup fault: .*names gpt-4o-2024-11-20/);
      expect(existsSync(resultsDir)).toBe(false);
    },
    120_000,
  );

  it(
    'passes a dated subject id through the agent to the provider, prices it, and records the snapshot returned',
    async () => {
      const s = await startStub();
      const result = await driverRun(s, { reader: SUBJECT });
      const question = s.chat.filter((c) => !isJudge(c));
      expect(question.map((c) => c.body.model)).toEqual([SUBJECT]);
      const [c] = result.cases;
      expect(c.error).toBeUndefined();
      expect(c.usd).toBeGreaterThan(0);
      expect(c.metadata?.returnedModels).toEqual([SUBJECT]);
      expect(c.scoreMetadata?.judgeModel).toBe(JUDGE);
    },
    120_000,
  );

  it(
    'stops a driver run pinned to a snapshot when the subject answers on another one or names none',
    async () => {
      let named: string | null = 'gpt-4o-mini-2025-01-01';
      const s = await startStub({ model: (chat) => (isJudge(chat) ? undefined : named) });
      await expect(driverRun(s, { readerSnapshot: SUBJECT })).rejects.toThrow(/setup fault: .*names gpt-4o-mini-2025-01-01/);
      expect(existsSync(resultsDir)).toBe(false);
      await resetGmiDriver();
      named = null;
      await expect(driverRun(s, { readerSnapshot: SUBJECT })).rejects.toThrow(/setup fault: .*names no model/);
      named = SUBJECT;
      const ok = await driverRun(s, { readerSnapshot: SUBJECT });
      expect(ok.cases[0]?.metadata?.returnedModels).toEqual([SUBJECT]);
    },
    180_000,
  );

  it(
    'checks only answered requests: a failed response the agent retries names no model and is no setup fault',
    async () => {
      let questions = 0;
      const s = await startStub({
        error: (chat) =>
          !isJudge(chat) && (questions += 1) === 1 ? { status: 500, code: 'server_error', message: 'The server had an error.' } : undefined,
        model: (chat) => (isJudge(chat) ? undefined : SUBJECT),
      });
      const result = await driverRun(s, { readerSnapshot: SUBJECT });
      const [c] = result.cases;
      // The agent retried the 500 and was answered: only the answered response's snapshot is recorded and checked
      expect(questions).toBe(2);
      expect(c!.error).toBeUndefined();
      expect(c!.metadata?.returnedModels).toEqual([SUBJECT]);
    },
    120_000,
  );

  it.each([
    ['a refused key', 401, 'invalid_api_key', 'Incorrect API key provided: stub-ups***key.'],
    ['a forbidden project', 403, 'unsupported_country_region_territory', 'Project does not have access to model.'],
    ['an exhausted quota', 429, 'insufficient_quota', 'You exceeded your current quota, please check your plan and billing details.'],
  ])(
    'stops the run on %s instead of scoring the case as a miss',
    async (_label, status, code, message) => {
      const s = await startStub({ error: (chat) => (isJudge(chat) ? undefined : { status, code, message }) });
      await expect(driverRun(s)).rejects.toBeInstanceOf(SetupFaultError);
      expect(existsSync(resultsDir)).toBe(false);
    },
    120_000,
  );

  it(
    'takes --reader-snapshot under the driver and refuses an id that is not a dated snapshot',
    async () => {
      // OpenAI answers an alias with the snapshot it resolved to.
      const s = await startStub({ model: (chat) => (isJudge(chat) ? undefined : SUBJECT) });
      const errors: string[] = [];
      const original = console.error;
      console.error = (...a: unknown[]) => {
        errors.push(a.join(' '));
      };
      try {
        await buildCli().parseAsync([
          'node', 'agentos-bench', 'run', 'longmemeval-s', '--driver', 'gmi', '--reader', 'gpt-4o-mini',
          '--reader-snapshot', 'gpt-4o-mini-latest', '--embedder-model', 'text-embedding-3-small',
          '--data-dir', dataDir, '--results-dir', resultsDir, '--dry-run',
        ]);
      } catch (error) {
        errors.push(String(error));
      } finally {
        console.error = original;
      }
      expect(errors.join('\n')).toMatch(/--reader-snapshot must be a dated snapshot/);
      expect(s.chat).toEqual([]);
      await buildCli().parseAsync([
        'node', 'agentos-bench', 'run', 'longmemeval-s', '--driver', 'gmi', '--reader', 'gpt-4o-mini',
        '--reader-snapshot', SUBJECT, '--embedder-model', 'text-embedding-3-small', '--concurrency', '1',
        '--data-dir', dataDir, '--results-dir', resultsDir, '--dry-run',
      ]);
      const files = await fs.readdir(path.join(resultsDir, 'runs'));
      const run = JSON.parse(await fs.readFile(path.join(resultsDir, 'runs', files[0]!), 'utf8'));
      expect(run.config.readerSnapshot).toBe(SUBJECT);
      expect(run.cases[0].metadata.returnedModels).toEqual([SUBJECT]);
    },
    120_000,
  );
});
