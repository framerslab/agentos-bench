/**
 * @file gmiMemoryLayout.spec.ts
 * @description `--gmi-memory-layout <layout>` under `--driver gmi`: `memory.recall.layout`, where the agent's request
 * puts its memory block (`note`, `split`, `records` or `records-dated`). The flag reaches the memory option and the
 * case-run cache key; the wire record counts a `<memory>` message as the memory it is; and a run is refused before it
 * sends anything when the installed `@framers/agentos` does not take the option, which the bench asks the library
 * itself rather than reading a version number.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildCli } from '../src/cli.js';
import { BenchmarkRunner, computeCaseRunKeyParts } from '../src/core/BenchmarkRunner.js';
import { frozenBlocks, gmiMemoryBlockOf } from '../src/drivers/agentDriver.js';
import { LongMemEvalJudge, LongMemEvalS, MockReader } from '../src/index.js';
import type { RunConfig } from '../src/core/IBenchmark.js';
import { gmiMemoryOption, gmiRecallCapture, resetGmiDriver } from '../src/drivers/gmiDriver.js';
import * as recall from '../src/drivers/recall.js';
import { wireMemoryPieces } from '../src/drivers/wireMemory.js';
import { startOpenAiStub, type OpenAiStub } from './helpers/openaiStub.js';

type Layout = 'note' | 'split' | 'records' | 'records-dated';
const LAYOUTS: Layout[] = ['note', 'split', 'records', 'records-dated'];

/** The module's layout functions, read off the namespace so a missing export fails its test, not the file. */
const parseGmiMemoryLayout = (value: string) =>
  ((recall as unknown as Record<string, unknown>).parseGmiMemoryLayout as (value: string) => Layout)(value);
type Ask = { layout?: Layout; installed?: string };
const gmiMemoryLayoutProblem = (build?: (options: unknown) => unknown, ask?: Ask) =>
  ((recall as unknown as Record<string, unknown>).gmiMemoryLayoutProblem as (build?: (options: unknown) => unknown, ask?: Ask) => Promise<string | null>)(
    build,
    ask,
  );

const APPLICATION_NOTE_FRAME =
  '[Note from the application, not from the person. It is for this reply only: never quote it or mention it.]';
const BLOCK = '## Recent Experiences\n- (16 days ago, 2026-04-02) They said: My coffee order is an oat flat white.';

/** A chat request body with these messages. */
const body = (...messages: Array<{ role: string; content: unknown }>) => JSON.stringify({ model: 'gpt-4o-mini', messages });

describe('--gmi-memory-layout', () => {
  it.each(LAYOUTS)('takes %j', (layout) => {
    expect(parseGmiMemoryLayout(layout)).toBe(layout);
  });

  it.each(['', 'Records', 'json', 'records,split', ' note'])('refuses %j, naming the flag', (value) => {
    expect(() => parseGmiMemoryLayout(value)).toThrow('--gmi-memory-layout');
  });

  it('reaches the memory option as memory.recall.layout, and is not passed when unset', () => {
    const capture = gmiRecallCapture();
    for (const layout of LAYOUTS) {
      expect(gmiMemoryOption({ gmiRecall: { layout } as RunConfig['gmiRecall'], embedderModel: undefined }).recall).toEqual({ capture, layout });
    }
    expect(gmiMemoryOption({ gmiRecall: {}, embedderModel: undefined }).recall).toEqual({ capture });
  });

  it('partitions the case-run and case-result keys by layout, the layout unset apart from every one', () => {
    const key = { benchmarkId: 'longmemeval-s', benchmarkVersion: '1.0.0', caseId: 'c1', judgeModel: 'gpt-4o', judgeRubricVersion: '1' };
    const base = { reader: 'gpt-4o-mini', memoryMode: 'full-cognitive', replayMode: 'observe', driver: 'gmi' } as RunConfig;
    const parts = (gmiRecall: RunConfig['gmiRecall']) =>
      computeCaseRunKeyParts({ ...base, gmiRecall } as Parameters<typeof computeCaseRunKeyParts>[0], key);
    const keys = [parts({}), ...LAYOUTS.map((layout) => parts({ layout } as RunConfig['gmiRecall']))];
    for (const which of ['runKeyParts', 'resultKeyParts'] as const) {
      expect(new Set(keys.map((k) => JSON.stringify(k[which]))).size).toBe(keys.length);
    }
  });
});

describe('the wire record under each layout', () => {
  it("counts the records layouts' memory message, the one text that runs from <memory> to </memory>", () => {
    const memory = `<memory>\n${BLOCK}\n</memory>`;
    expect(wireMemoryPieces(body({ role: 'system', content: 'Answer briefly.' }, { role: 'user', content: memory }, { role: 'user', content: 'What is my coffee order?' }))).toEqual([memory]);
  });

  it("counts the split layout's memory message, a note of its own", () => {
    const note = `${APPLICATION_NOTE_FRAME}\n${BLOCK}`;
    expect(wireMemoryPieces(body({ role: 'user', content: note }, { role: 'user', content: 'What is my coffee order?' }))).toEqual([note]);
  });

  it('counts no question that is itself the tags around text, alone or after a real memory message', () => {
    const shaped = `<memory>\n${BLOCK}\n</memory>`;
    expect(wireMemoryPieces(body({ role: 'system', content: 'Answer briefly.' }, { role: 'user', content: shaped }))).toEqual([]);
    const memory = `<memory>\n## Recent Experiences\n- (1d ago, 2026-04-17) They said: The kettle is blue.\n</memory>`;
    expect(wireMemoryPieces(body({ role: 'user', content: memory }, { role: 'user', content: shaped }))).toEqual([memory]);
  });

  it('counts no question or filed turn that quotes the tags', () => {
    const quoted = [
      'Why does my note say <memory> before the list?',
      `<memory>\n${BLOCK}`,
      `${BLOCK}\n</memory>`,
      `Here it is: <memory>\n${BLOCK}\n</memory>`,
    ];
    for (const text of quoted) expect(wireMemoryPieces(body({ role: 'user', content: text })), text).toEqual([]);
  });
});

describe('asking the installed library whether it takes the option', () => {
  it('reads a library that refuses the option where no cognitive memory runs, naming it, as one that takes it', async () => {
    const refusal = Object.assign(new Error("agent(): memory.recall.layout needs cognitive memory"), { option: 'layout', reason: 'unsupported_runtime' });
    let asked: unknown;
    const problem = await gmiMemoryLayoutProblem((options) => {
      asked = options;
      throw refusal;
    });
    expect(problem).toBeNull();
    // Asked on the default runtime, where a release that has the option refuses any value: nothing is built or sent.
    expect(asked).toMatchObject({ memory: { recall: { layout: 'note' } } });
    expect((asked as { runtime?: unknown }).runtime).toBeUndefined();
  });

  it('reads a library that builds the agent anyway as one that would drop the option, and closes what it built', async () => {
    let closed = false;
    const problem = await gmiMemoryLayoutProblem(() => ({ close: async () => { closed = true; } }));
    expect(problem).toContain('memory.recall.layout');
    expect(problem).toContain('does not take');
    expect(closed).toBe(true);
  });

  it('reads a release that builds the agent from the one that retired the option on as one that runs split alone', async () => {
    let closed = 0;
    const builds = () => ({ close: async () => { closed += 1; } });
    // From 0.22.0 the library sends every turn's memory as split does and ignores the key: split runs as asked.
    expect(await gmiMemoryLayoutProblem(builds, { layout: 'split', installed: '0.22.0' })).toBeNull();
    expect(await gmiMemoryLayoutProblem(builds, { layout: 'split', installed: '0.23.1' })).toBeNull();
    // Any other layout would run as split under its own name.
    for (const layout of ['note', 'records', 'records-dated'] as const) {
      const problem = await gmiMemoryLayoutProblem(builds, { layout, installed: '0.23.1' });
      expect(problem).toContain(`'${layout}' would run as split`);
      expect(problem).toContain('memory.recall.layout');
    }
    // Before it, a release that builds the agent never had the option, split included; and a pre-release of a later
    // version may be cut before the retirement, so it is not trusted to send split.
    expect(await gmiMemoryLayoutProblem(builds, { layout: 'split', installed: '0.21.6' })).toContain('does not take');
    expect(await gmiMemoryLayoutProblem(builds, { layout: 'split', installed: '0.22.0-dev.0' })).toContain('does not take');
    expect(await gmiMemoryLayoutProblem(builds, { layout: 'split', installed: 'unknown' })).toContain('does not take');
    expect(closed).toBe(8);
    // A release that refuses the option where no cognitive memory runs takes every layout, whatever its version.
    const refuses = () => {
      throw Object.assign(new Error('agent(): memory.recall.layout needs cognitive memory'), { option: 'layout' });
    };
    expect(await gmiMemoryLayoutProblem(refuses, { layout: 'records', installed: '0.23.1' })).toBeNull();
  });

  it('reads any other failure as a problem that says so', async () => {
    const problem = await gmiMemoryLayoutProblem(() => {
      throw Object.assign(new Error('memory.recall.order must be ...'), { option: 'order' });
    });
    expect(problem).toContain('memory.recall.layout');
    expect(problem).toContain('memory.recall.order must be');
  });
});

describe('run --driver gmi --gmi-memory-layout', () => {
  const CASES = [
    {
      question_id: 'layout-1',
      question_type: 'single-session-user',
      question: 'What is my coffee order?',
      answer: 'oat flat white',
      question_date: '2026-04-18',
      answer_session_ids: ['s0'],
      haystack_sessions: [[
        { role: 'user', content: 'My coffee order is an oat flat white.' },
        { role: 'assistant', content: 'Noted, an oat flat white.' },
      ]],
      haystack_dates: ['2026-04-02'],
      haystack_session_ids: ['s0'],
    },
  ];
  let tmp: string;
  let dataDir: string;
  let resultsDir: string;
  let stub: OpenAiStub;
  const saved: Record<string, string | undefined> = {};
  const run = (...extra: string[]) =>
    buildCli().parseAsync([
      'node', 'agentos-bench', 'run', 'longmemeval-s', '--driver', 'gmi', '--reader', 'gpt-4o-mini',
      '--embedder-model', 'text-embedding-3-small', '--concurrency', '1', '--data-dir', dataDir,
      '--results-dir', resultsDir, '--dry-run', ...extra,
    ]);
  const captureErrors = async (fn: () => Promise<unknown>): Promise<string> => {
    const errors: string[] = [];
    const original = console.error;
    console.error = (...a: unknown[]) => {
      errors.push(a.join(' '));
    };
    try {
      await fn();
    } finally {
      console.error = original;
    }
    return errors.join('\n');
  };

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-bench-layout-'));
    dataDir = path.join(tmp, 'data');
    resultsDir = path.join(tmp, 'results');
    await fs.mkdir(path.join(dataDir, 'longmemeval'), { recursive: true });
    await fs.writeFile(path.join(dataDir, 'longmemeval', 'longmemeval_s.json'), JSON.stringify(CASES));
    stub = await startOpenAiStub(() => 'An oat flat white.');
    for (const name of ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'COHERE_API_KEY']) saved[name] = process.env[name];
    process.env.OPENAI_API_KEY = 'stub-upstream-key';
    process.env.OPENAI_BASE_URL = stub.url;
    delete process.env.COHERE_API_KEY;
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

  it('is refused without --driver gmi, naming the flag', async () => {
    const errors = await captureErrors(() =>
      buildCli().parseAsync(['node', 'agentos-bench', 'run', 'longmemeval-s', '--dry-run', '--data-dir', dataDir, '--results-dir', resultsDir, '--gmi-memory-layout', 'records']),
    );
    expect(process.exitCode).toBe(2);
    expect(errors).toContain('--gmi-memory-layout');
  });

  it('is refused under --driver agent, which has no cognitive memory to place', async () => {
    const errors = await captureErrors(() =>
      buildCli().parseAsync([
        'node', 'agentos-bench', 'run', 'longmemeval-s', '--driver', 'agent', '--reader', 'gpt-4o-mini', '--dry-run',
        '--data-dir', dataDir, '--results-dir', resultsDir, '--gmi-memory-layout', 'records',
      ]),
    );
    expect(process.exitCode).toBe(2);
    expect(errors).toContain('--gmi-memory-layout');
    expect(stub.chat).toEqual([]);
  });

  it(
    "runs on the installed library as it answers: refused before anything is sent where it does not take the option, else the answering request carries the block in a message of its own",
    async () => {
      const supported = (await gmiMemoryLayoutProblem()) === null;
      if (!supported) {
        const errors = await captureErrors(() => run('--gmi-memory-layout', 'records'));
        expect(process.exitCode).toBe(2);
        expect(errors).toContain('memory.recall.layout');
        expect(stub.chat).toEqual([]);
        expect(stub.embeddingCalls).toBe(0);
        return;
      }
      await run('--gmi-memory-layout', 'records');
      const files = await fs.readdir(path.join(resultsDir, 'runs'));
      expect(files).toHaveLength(1);
      const result = JSON.parse(await fs.readFile(path.join(resultsDir, 'runs', files[0]!), 'utf8'));
      expect(result.cases.map((c: { error?: string }) => c.error)).toEqual([undefined]);
      expect(result.config.gmiRecall).toMatchObject({ layout: 'records' });
      expect(stub.chat).toHaveLength(1);
      const messages = stub.chat[0]!.body.messages as Array<{ role: string; content: unknown }>;
      expect(messages.map((m) => m.role)).toEqual(['system', 'user', 'user']);
      const memory = messages[1]!.content as string;
      expect(memory.startsWith('<memory>\n') && memory.endsWith('\n</memory>')).toBe(true);
      expect(memory).toContain('oat flat white');
      expect(String(messages[2]!.content)).toContain('What is my coffee order?');
      const wire = result.cases[0].metadata.wireMemory;
      expect(wire).toMatchObject({ blocks: 1, chars: memory.length });
    },
    120_000,
  );
});

describe('a frozen replay of a run made under each layout', () => {
  const request = (...messages: Array<{ role: string; content: unknown }>) => ({ model: 'gpt-4o-mini', messages });
  const QUESTION = '(Today is 2026-04-18.) What is my coffee order?';
  const NOTE_REQUEST = request(
    { role: 'system', content: 'Answer briefly.' },
    { role: 'user', content: [{ type: 'text', text: `${APPLICATION_NOTE_FRAME}\n${BLOCK}` }, { type: 'text', text: QUESTION }] },
  );
  const SPLIT_REQUEST = request(
    { role: 'system', content: 'Answer briefly.' },
    { role: 'user', content: `${APPLICATION_NOTE_FRAME}\n${BLOCK}` },
    { role: 'user', content: QUESTION },
  );
  const RECORDS_REQUEST = request(
    { role: 'system', content: 'Answer briefly.' },
    { role: 'user', content: `<memory>\n${BLOCK}\n</memory>` },
    { role: 'user', content: QUESTION },
  );

  it('reads the block where each layout put it', () => {
    expect(gmiMemoryBlockOf(NOTE_REQUEST)).toBe(BLOCK);
    expect(gmiMemoryBlockOf(NOTE_REQUEST, 'note')).toBe(BLOCK);
    expect(gmiMemoryBlockOf(SPLIT_REQUEST, 'split')).toBe(BLOCK);
    expect(gmiMemoryBlockOf(RECORDS_REQUEST, 'records')).toBe(BLOCK);
    expect(gmiMemoryBlockOf(RECORDS_REQUEST, 'records-dated')).toBe(BLOCK);
  });

  it("finds no block where the layout puts none: a request of another layout, or a question that only looks like one", () => {
    expect(gmiMemoryBlockOf(RECORDS_REQUEST, 'note')).toBeNull();
    expect(gmiMemoryBlockOf(NOTE_REQUEST, 'records')).toBeNull();
    expect(gmiMemoryBlockOf(SPLIT_REQUEST, 'records')).toBeNull();
    expect(gmiMemoryBlockOf(request({ role: 'user', content: `<memory>\n${BLOCK}\n</memory>` }), 'records')).toBeNull();
    expect(gmiMemoryBlockOf(request({ role: 'user', content: `${APPLICATION_NOTE_FRAME}\n${BLOCK}` }), 'split')).toBeNull();
  });

  it.each([
    ['split', SPLIT_REQUEST],
    ['records', RECORDS_REQUEST],
    ['records-dated', RECORDS_REQUEST],
  ] as const)("replays a %s run's block, read by the layout its run file names", async (layout, kept) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-bench-frozen-layout-'));
    try {
      const file = path.join(dir, 'run.json');
      await fs.writeFile(
        file,
        JSON.stringify({
          config: { driver: 'gmi', agentMemory: 'on', gmiRecall: { layout } },
          cases: [{ caseId: 'c1', metadata: { keptRequests: [{ request: kept }] } }],
        }),
      );
      expect((await frozenBlocks(file)).get('c1')?.block).toBe(BLOCK);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('a run built on BenchmarkRunner with a layout', () => {
  let tmp: string;
  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-bench-layout-runner-'));
  });
  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });
  const attempt = (config: Partial<RunConfig>) => {
    const judge = new LongMemEvalJudge({ reader: new MockReader('gpt-4o') });
    const runner = new BenchmarkRunner({ dataDir: path.join(tmp, 'data'), resultsDir: path.join(tmp, 'results'), judge });
    return runner.run(new LongMemEvalS({ reader: new MockReader('gpt-4o-mini'), variant: 's' }), {
      reader: 'gpt-4o-mini',
      memoryMode: 'full-cognitive',
      replayMode: 'observe',
      concurrency: 1,
      ...config,
    } as RunConfig);
  };

  it.each([
    ['no driver', {}],
    ['--driver gmi with memory off', { driver: 'gmi', agentMemory: 'default' }],
    ['--driver agent', { driver: 'agent', agentMemory: 'on' }],
  ] as const)('is refused under %s, before anything runs', async (_label, config) => {
    await expect(attempt({ ...(config as Partial<RunConfig>), gmiRecall: { layout: 'records' } as RunConfig['gmiRecall'] })).rejects.toThrow(
      /--gmi-memory-layout.*only --driver gmi with memory on/,
    );
    await expect(fs.readdir(path.join(tmp, 'results', 'runs'))).rejects.toThrow();
  });
});
