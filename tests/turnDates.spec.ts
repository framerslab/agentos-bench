/**
 * @file turnDates.spec.ts
 * @description The times a driver sends its turns at (`--turn-dates`): a dataset date read as UTC, the 10-second step
 * between the filed user turns of one session, and the refusal of a dated mode on an installed `@framers/agentos` that
 * would drop a turn's time. The installed release is stood in for by an older one here, so the refusal is seen before
 * any case sends anything.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * A release before the first that takes a turn's time: the installed library as an older checkout would have it.
 * Hoisted with the mock below, which vitest moves to the top of the file.
 */
const { OLDER_AGENTOS } = vi.hoisted(() => ({ OLDER_AGENTOS: '0.21.6' }));

vi.mock('../src/drivers/constants.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/drivers/constants.js')>()),
  AGENTOS_VERSION: OLDER_AGENTOS,
}));

import { buildCli } from '../src/cli.js';
import { BenchmarkRunner } from '../src/core/BenchmarkRunner.js';
import type { RunConfig } from '../src/core/IBenchmark.js';
import { TURN_DATES_AGENTOS_VERSION } from '../src/drivers/constants.js';
import { resetGmiDriver } from '../src/drivers/gmiDriver.js';
import {
  TURN_STEP_MS,
  filedTurnAt,
  parseDatasetDate,
  parseTurnDates,
  turnDatesAgentosProblem,
  turnDatesOf,
} from '../src/drivers/turnDates.js';
import { LongMemEvalJudge, LongMemEvalS, MockReader } from '../src/index.js';
import { startOpenAiStub, type OpenAiStub } from './helpers/openaiStub.js';

describe('a dataset date', () => {
  it.each([
    // LongMemEval's own form: the weekday in brackets, then the hour and minute.
    ['2023/05/20 (Sat) 02:21', Date.UTC(2023, 4, 20, 2, 21)],
    ['2023/05/30 (Tue) 23:40', Date.UTC(2023, 4, 30, 23, 40)],
    ['2023/05/20', Date.UTC(2023, 4, 20)],
    // An ISO date is the start of its day in UTC.
    ['2026-04-01', Date.UTC(2026, 3, 1)],
    // An ISO date-time with no offset is read as UTC, never as this machine's local time.
    ['2026-04-01T09:30', Date.UTC(2026, 3, 1, 9, 30)],
    ['2026-04-01T09:30:15', Date.UTC(2026, 3, 1, 9, 30, 15)],
    ['2026-04-01T09:30:15.250Z', Date.UTC(2026, 3, 1, 9, 30, 15, 250)],
    // An offset it names is kept.
    ['2026-04-01T09:30:00+02:00', Date.UTC(2026, 3, 1, 7, 30)],
    ['2026-04-01T09:30:00-05:00', Date.UTC(2026, 3, 1, 14, 30)],
    ['  2026-04-01  ', Date.UTC(2026, 3, 1)],
  ])('reads %j as UTC', (text, expected) => {
    expect(parseDatasetDate(text)).toBe(expected);
  });

  it.each([
    '',
    '   ',
    undefined,
    'sometime in May',
    'yesterday',
    '2023/05/32 (Wed) 02:21',
    '2023/02/30',
    '2023/05/20 (Sat) 24:00',
    '2023/05/20 (Sat) 02:61',
    '2023/05/20 (Someday) 02:21',
    '2026-13-01',
    '2026-04-31',
    '2026-04-01T25:00',
    '2026-04-01 09:30',
    '20260401',
    // A time at or before the epoch is no turn's time: the library refuses one.
    '1970-01-01',
    '1969-12-31',
  ])('gives no time for %j', (text) => {
    expect(parseDatasetDate(text)).toBeUndefined();
  });

  it("the k-th filed user turn of a session goes at the session's time plus k times 10 seconds", () => {
    const session = Date.UTC(2023, 4, 20, 2, 21);
    expect(TURN_STEP_MS).toBe(10_000);
    expect(filedTurnAt(session, 0)).toBe(session);
    expect(filedTurnAt(session, 1)).toBe(session + 10_000);
    expect(filedTurnAt(session, 5)).toBe(session + 50_000);
  });
});

describe('--turn-dates', () => {
  it.each(['all', 'filed', 'off'])('takes %j', (mode) => {
    expect(parseTurnDates(mode)).toBe(mode);
  });

  it.each(['', 'on', 'none', 'All', ' all'])('refuses %j, naming the flag', (mode) => {
    expect(() => parseTurnDates(mode)).toThrow('--turn-dates');
  });

  it('is all when unset', () => {
    expect(turnDatesOf({})).toBe('all');
    expect(turnDatesOf({ turnDates: 'filed' })).toBe('filed');
  });

  it('a dated mode needs the release that takes a turn\'s time, or a newer one; off needs none', () => {
    for (const mode of ['all', 'filed'] as const) {
      const problem = turnDatesAgentosProblem(mode, OLDER_AGENTOS);
      expect(problem).toContain(`--turn-dates ${mode}`);
      expect(problem).toContain('--turn-dates off');
      expect(problem).toContain(TURN_DATES_AGENTOS_VERSION);
      // A release whose version cannot be read counts as older.
      expect(turnDatesAgentosProblem(mode, 'unknown')).toContain('--turn-dates off');
      expect(turnDatesAgentosProblem(mode, `${TURN_DATES_AGENTOS_VERSION}-rc.1`)).toContain('--turn-dates off');
      expect(turnDatesAgentosProblem(mode, TURN_DATES_AGENTOS_VERSION)).toBeNull();
      expect(turnDatesAgentosProblem(mode, '0.22.0')).toBeNull();
      expect(turnDatesAgentosProblem(mode, '1.0.0')).toBeNull();
    }
    expect(turnDatesAgentosProblem('off', OLDER_AGENTOS)).toBeNull();
    expect(turnDatesAgentosProblem('off', 'unknown')).toBeNull();
  });
});

describe('a dated mode on an older @framers/agentos', () => {
  const CASES = [
    {
      question_id: 'dated-1',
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
  let tmp: string;
  let dataDir: string;
  let resultsDir: string;
  let stub: OpenAiStub;
  const saved: Record<string, string | undefined> = {};

  const cli = async (...args: string[]) => {
    const errors: string[] = [];
    const original = console.error;
    console.error = (...a: unknown[]) => {
      errors.push(a.join(' '));
    };
    try {
      await buildCli().parseAsync([
        'node', 'agentos-bench', 'run', 'longmemeval-s', '--reader', 'gpt-4o-mini', '--embedder-model',
        'text-embedding-3-small', '--concurrency', '1', '--data-dir', dataDir, '--results-dir', resultsDir, '--dry-run',
        ...args,
      ]);
    } finally {
      console.error = original;
    }
    return errors.join('\n');
  };

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-bench-turn-dates-'));
    dataDir = path.join(tmp, 'data');
    resultsDir = path.join(tmp, 'results');
    await fs.mkdir(path.join(dataDir, 'longmemeval'), { recursive: true });
    await fs.writeFile(path.join(dataDir, 'longmemeval', 'longmemeval_s.json'), JSON.stringify(CASES));
    stub = await startOpenAiStub(() => 'An oat flat white.');
    for (const name of ['OPENAI_API_KEY', 'OPENAI_BASE_URL']) saved[name] = process.env[name];
    process.env.OPENAI_API_KEY = 'stub-upstream-key';
    process.env.OPENAI_BASE_URL = stub.url;
    process.exitCode = 0;
  });
  afterEach(async () => {
    await resetGmiDriver();
    await stub.close();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await fs.rm(tmp, { recursive: true, force: true });
    process.exitCode = 0;
  });

  it.each([
    [['--driver', 'gmi'], 'all'],
    [['--driver', 'gmi', '--turn-dates', 'filed'], 'filed'],
    [['--driver', 'agent', '--agent-memory', 'on'], 'all'],
    [['--driver', 'agent', '--agent-memory', 'on', '--turn-dates', 'all'], 'all'],
  ])('is refused on the command line before the run starts: %j', async (args, mode) => {
    const errors = await cli(...args);
    expect(process.exitCode).toBe(2);
    expect(errors).toContain(`--turn-dates ${mode}`);
    expect(errors).toContain('--turn-dates off');
    expect(stub.chat).toEqual([]);
    expect(stub.embeddingCalls).toBe(0);
    expect(existsSync(path.join(resultsDir, 'runs'))).toBe(false);
  }, 60_000);

  it('a run built on BenchmarkRunner is refused the same way, before it makes its scratch folder', async () => {
    const scratchRoot = path.join(tmp, 'scratch');
    const runner = new BenchmarkRunner({
      dataDir,
      resultsDir,
      judge: new LongMemEvalJudge({ reader: new MockReader('gpt-4o') }),
      scratchRoot,
    });
    const bench = new LongMemEvalS({ reader: new MockReader('gpt-4o-mini'), variant: 's' });
    const base = { reader: 'gpt-4o-mini', memoryMode: 'full-cognitive', replayMode: 'observe', concurrency: 1 } as RunConfig;
    await expect(runner.run(bench, { ...base, driver: 'gmi' } as RunConfig)).rejects.toThrow('--turn-dates off');
    await expect(runner.run(bench, { ...base, driver: 'agent', agentMemory: 'on', turnDates: 'filed' } as RunConfig)).rejects.toThrow(
      '--turn-dates off',
    );
    const left = await fs.readdir(path.join(scratchRoot, 'agentos-bench')).catch(() => [] as string[]);
    expect(left).toEqual([]);
    expect(stub.chat).toEqual([]);
  }, 60_000);

  it('--turn-dates off runs on it, and sends no turn a time', async () => {
    const errors = await cli('--driver', 'agent', '--agent-memory', 'default', '--turn-dates', 'off');
    expect(process.exitCode ?? 0, errors).toBe(0);
    const files = await fs.readdir(path.join(resultsDir, 'runs'));
    expect(files).toHaveLength(1);
    const run = JSON.parse(await fs.readFile(path.join(resultsDir, 'runs', files[0]!), 'utf8'));
    expect(run.cases.map((c: { error?: string }) => c.error)).toEqual([undefined]);
    expect(run.cases[0].metadata.turnDates).toEqual({
      mode: 'off',
      datedSessions: 0,
      undatedSessions: 0,
      question: 'off',
      undated: false,
    });
    expect(stub.chat).toHaveLength(1);
  }, 120_000);
});
