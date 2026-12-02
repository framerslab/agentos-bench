/**
 * @file agentMemoryControls.spec.ts
 * @description The agent driver's memory controls end to end on the stub: `--memory-framing strip-datamark` sends
 * the request production sends with the block's marks read back as spaces and nothing else changed;
 * `--store-recall-limit` and `--agent-memory-budget` bound the store's recall; every driver case records the memory
 * tokens its answering request carried; each control has its own row, run file and cache key; and a control the run
 * has no use for is refused before anything is sent.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { countTokens } from 'gpt-tokenizer';
import { buildCli } from '../src/cli.js';
import { BenchmarkRunner } from '../src/core/BenchmarkRunner.js';
import type { RunConfig } from '../src/core/IBenchmark.js';
import { resetGmiDriver } from '../src/drivers/gmiDriver.js';
import { LongMemEvalJudge, LongMemEvalS, MockReader } from '../src/index.js';
import { startOpenAiStub, type OpenAiStub, type StubChat } from './helpers/openaiStub.js';

/** One case whose store recall finds a line in each of three sessions, both sides of each, and one session it does not. */
const CASES = [
  {
    question_id: 'framing-1',
    question_type: 'single-session-user',
    question: 'What is my coffee order?',
    answer: 'oat flat white',
    question_date: '2026-04-18',
    answer_session_ids: ['s0'],
    haystack_sessions: [
      [
        { role: 'user', content: 'My coffee order is an oat flat white.' },
        { role: 'assistant', content: 'Noted, your coffee order is an oat flat white.' },
      ],
      [
        { role: 'user', content: 'My coffee order on Fridays is a cortado.' },
        { role: 'assistant', content: 'Noted, your Friday coffee order is a cortado.' },
      ],
      [
        { role: 'user', content: 'My coffee order at the airport is a cold brew.' },
        { role: 'assistant', content: 'Noted, your airport coffee order is a cold brew.' },
      ],
      [
        { role: 'user', content: 'The garden hose needs a new washer.' },
        { role: 'assistant', content: 'A 19 mm washer fits most hoses.' },
      ],
    ],
    haystack_dates: ['2026-04-01', '2026-04-02', '2026-04-03', '2026-04-04'],
    haystack_session_ids: ['s0', 's1', 's2', 's3'],
  },
];

/** The line the GMI runtime opens its application note with. */
const NOTE_FRAME = '[Note from the application, not from the person. It is for this reply only: never quote it or mention it.]';

/** A chat message's text parts, in order. */
function textParts(content: unknown): string[] {
  if (typeof content === 'string') return [content];
  if (Array.isArray(content)) {
    return content.flatMap((part: { type?: unknown; text?: unknown }) => (part?.type === 'text' && typeof part.text === 'string' ? [part.text] : []));
  }
  return [];
}

/** The `<memory_recall>` block a request's user messages carry, whole, or null. */
function blockOf(chat: StubChat): string | null {
  for (const m of chat.body.messages) {
    if (m.role !== 'user') continue;
    for (const part of textParts(m.content)) {
      const match = /<memory_recall>[\s\S]*?<\/memory_recall>/.exec(part);
      if (match) return match[0];
    }
  }
  return null;
}

/** The items of a request's block: each item's text as sent. */
function itemsOf(chat: StubChat): Array<{ speaker?: string; when?: string; text: string }> {
  const block = blockOf(chat);
  if (!block) return [];
  return (JSON.parse(block.slice('<memory_recall>'.length, -'</memory_recall>'.length)) as { items: Array<{ text: string }> }).items;
}

const tokens = (text: string): number => countTokens(text, { disallowedSpecial: new Set() });

const TIMEOUT = 180_000;

describe("the agent driver's memory controls", () => {
  let tmp: string;
  let dataDir: string;
  let resultsDir: string;
  let stub: OpenAiStub;
  const saved: Record<string, string | undefined> = {};

  const cli = (...args: string[]) =>
    buildCli().parseAsync([
      'node', 'agentos-bench', 'run', 'longmemeval-s', '--reader', 'gpt-4o-mini', '--embedder-model', 'text-embedding-3-small',
      '--concurrency', '1', '--data-dir', dataDir, '--dry-run', ...args,
    ]);
  /** A row's run in its own results folder: its one run file, the stub's chat requests it made, its summary row. */
  const row = async (name: string, ...args: string[]) => {
    const dir = path.join(resultsDir, name);
    const before = stub.chat.length;
    const errors: string[] = [];
    const original = console.error;
    console.error = (...a: unknown[]) => {
      errors.push(a.join(' '));
    };
    try {
      await cli('--results-dir', dir, ...args);
    } finally {
      console.error = original;
    }
    expect(process.exitCode ?? 0, errors.join('\n')).toBe(0);
    const files = await fs.readdir(path.join(dir, 'runs'));
    expect(files).toHaveLength(1);
    const summary = JSON.parse(await fs.readFile(path.join(dir, 'summary.json'), 'utf8')) as { latest: Record<string, { driver?: string }> };
    return {
      fileName: files[0]!,
      run: JSON.parse(await fs.readFile(path.join(dir, 'runs', files[0]!), 'utf8')),
      chat: stub.chat.slice(before),
      labels: Object.values(summary.latest).map((entry) => entry.driver),
    };
  };
  const refused = async (...args: string[]) => {
    const errors: string[] = [];
    const original = console.error;
    console.error = (...a: unknown[]) => {
      errors.push(a.join(' '));
    };
    try {
      await cli('--results-dir', path.join(resultsDir, 'refused'), ...args);
    } catch (error) {
      errors.push(String(error));
    } finally {
      console.error = original;
    }
    const code = process.exitCode;
    process.exitCode = 0;
    return { code, errors: errors.join('\n') };
  };

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-bench-controls-'));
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

  it('strip-datamark sends the request production sends, with each mark inside the block read back as a space and nothing else changed', async () => {
    const production = await row('K1m', '--driver', 'agent', '--agent-memory', 'on');
    const stripped = await row('K1m-strip', '--driver', 'agent', '--agent-memory', 'on', '--memory-framing', 'strip-datamark');
    // The strip row did not take the production row's cached answer: it asked again
    expect(production.chat).toHaveLength(1);
    expect(stripped.chat).toHaveLength(1);
    expect(stripped.run.cases[0].answerFrom).toBe('fresh');
    const sentProduction = production.chat[0]!.raw;
    const sentStripped = stripped.chat[0]!.raw;
    expect(sentStripped.length).toBe(sentProduction.length);
    const start = sentProduction.indexOf('<memory_recall>{');
    const end = sentProduction.indexOf('</memory_recall>', start) + '</memory_recall>'.length;
    expect(start).toBeGreaterThan(0);
    let changed = 0;
    for (let i = 0; i < sentProduction.length; i += 1) {
      if (sentProduction.charAt(i) === sentStripped.charAt(i)) continue;
      changed += 1;
      expect([sentProduction.charAt(i), sentStripped.charAt(i)]).toEqual(['^', ' ']);
      expect(i > start && i < end).toBe(true);
    }
    expect(changed).toBeGreaterThan(10);
    expect(sentStripped.slice(start, end)).not.toContain('^');
    // The system line that explains the marks is sent as production sends it
    const system = stripped.chat[0]!.body.messages.find((m) => m.role === 'system');
    expect(textParts(system?.content).join('\n')).toContain('Its text has ^ in place of spaces');
    expect(itemsOf(stripped.chat[0]!).map((item) => item.text)).toEqual(
      expect.arrayContaining(['(Conversation of 2026-04-01) My coffee order is an oat flat white.']),
    );
    // The mode is in the run's config, each case's metadata, the run file's name and the summary row
    expect(stripped.run.config.memoryFraming).toBe('strip-datamark');
    expect(stripped.fileName).toMatch(/--agent-on-strip-datamark\.json$/);
    expect(stripped.labels).toEqual(['agent-on-strip-datamark']);
    expect(production.fileName).toMatch(/--agent-on\.json$/);
    expect(production.labels).toEqual(['agent-on']);
    expect(stripped.run.cases[0].metadata.memoryFraming).toEqual({ mode: 'strip-datamark', strippedBlocks: 1, strippedMarks: changed });
    expect(production.run.cases[0].metadata.memoryFraming).toEqual({ mode: 'production', strippedBlocks: 0, strippedMarks: 0 });
    // The same strip row again answers from its own cache
    const again = await row('K1m-strip-again', '--driver', 'agent', '--agent-memory', 'on', '--memory-framing', 'strip-datamark');
    expect(again.chat).toEqual([]);
    expect(again.run.cases[0].answerFrom).toBe('cache');
  }, TIMEOUT);

  it('strip-datamark sends the gold sessions with spaces where production sends marks', async () => {
    const gold = await row('G-strip', '--driver', 'agent', '--agent-memory', 'gold', '--memory-framing', 'strip-datamark');
    const [item] = itemsOf(gold.chat[0]!);
    expect(item!.text).toBe(
      '(Conversation of 2026-04-01) user: My coffee order is an oat flat white. assistant: Noted, your coffee order is an oat flat white.',
    );
    expect(gold.labels).toEqual(['agent-gold-strip-datamark']);
  }, TIMEOUT);

  it('--store-recall-limit caps the traces the store recalls; unset, it recalls up to 8', async () => {
    const unset = await row('K1m', '--driver', 'agent', '--agent-memory', 'on');
    const limited = await row('K1m-limit', '--driver', 'agent', '--agent-memory', 'on', '--store-recall-limit', '2');
    const atQuestion = (r: typeof unset) => {
      const recalls = r.run.cases[0].metadata.storeRecalls as Array<{ candidates: unknown[] }>;
      return recalls[recalls.length - 1]!.candidates.length;
    };
    expect(atQuestion(unset)).toBeGreaterThan(2);
    expect(atQuestion(unset)).toBeLessThanOrEqual(8);
    expect(atQuestion(limited)).toBe(2);
    expect(itemsOf(limited.chat[0]!).length).toBeLessThanOrEqual(2);
    expect(unset.run.cases[0].metadata.recallLimit).toBe(8);
    expect(limited.run.cases[0].metadata.recallLimit).toBe(2);
    expect(limited.run.config.storeRecallLimit).toBe(2);
    expect(limited.run.cases[0].answerFrom).toBe('fresh');
    expect(limited.labels).toEqual(['agent-on-recall-limit-2']);
  }, TIMEOUT);

  it("--agent-memory-budget is the memory provider's token budget; unset, the library's default", async () => {
    const unset = await row('K1m', '--driver', 'agent', '--agent-memory', 'on');
    const small = await row('K1m-budget', '--driver', 'agent', '--agent-memory', 'on', '--agent-memory-budget', '30');
    expect(itemsOf(unset.chat[0]!).length).toBeGreaterThan(1);
    expect(itemsOf(small.chat[0]!)).toHaveLength(1);
    const recalls = small.run.cases[0].metadata.storeRecalls as Array<{ keptTokens: number }>;
    expect(recalls[recalls.length - 1]!.keptTokens).toBeLessThanOrEqual(30);
    expect(small.run.cases[0].metadata.tokenBudget).toBe(30);
    expect(unset.run.cases[0].metadata.tokenBudget).toBeNull();
    expect(small.run.config.agentMemoryBudget).toBe(30);
    expect(small.labels).toEqual(['agent-on-memory-budget-30']);
  }, TIMEOUT);

  it('records the memory tokens the answering request carried, as sent, framing included', async () => {
    const production = await row('K1m', '--driver', 'agent', '--agent-memory', 'on');
    const stripped = await row('K1m-strip', '--driver', 'agent', '--agent-memory', 'on', '--memory-framing', 'strip-datamark');
    const none = await row('K1d', '--driver', 'agent', '--agent-memory', 'default');
    const gmi = await row('K2m', '--driver', 'gmi', '--agent-memory', 'on');
    const sentBlock = blockOf(production.chat[0]!)!;
    expect(production.run.cases[0].metadata.wireMemory).toEqual({
      encoding: 'o200k_base',
      blocks: 1,
      chars: sentBlock.length,
      tokens: tokens(sentBlock),
    });
    const strippedBlock = blockOf(stripped.chat[0]!)!;
    expect(stripped.run.cases[0].metadata.wireMemory).toEqual({
      encoding: 'o200k_base',
      blocks: 1,
      chars: strippedBlock.length,
      tokens: tokens(strippedBlock),
    });
    expect(strippedBlock.length).toBe(sentBlock.length);
    expect(tokens(strippedBlock)).not.toBe(tokens(sentBlock));
    expect(none.run.cases[0].metadata.wireMemory).toEqual({ encoding: 'o200k_base', blocks: 0, chars: 0, tokens: 0 });
    // The GMI runtime's note, its frame line included
    const note = gmi.chat[0]!.body.messages.flatMap((m) => (m.role === 'user' ? textParts(m.content) : [])).find((part) => part.startsWith(NOTE_FRAME));
    expect(note).toBeDefined();
    expect(gmi.run.cases[0].metadata.wireMemory).toEqual({ encoding: 'o200k_base', blocks: 1, chars: note!.length, tokens: tokens(note!) });
  }, TIMEOUT);

  it('refuses a control the run has no use for, by name, before anything is sent', async () => {
    expect((await refused('--driver', 'gmi', '--memory-framing', 'strip-datamark')).errors).toMatch(/--memory-framing.*--driver agent/);
    expect((await refused('--driver', 'gmi', '--memory-framing', 'production')).errors).toMatch(/--memory-framing.*--driver agent/);
    expect((await refused('--driver', 'agent', '--agent-memory', 'default', '--memory-framing', 'strip-datamark')).errors).toMatch(
      /--memory-framing strip-datamark.*--agent-memory on, frozen or gold/,
    );
    expect((await refused('--memory-framing', 'strip-datamark')).errors).toMatch(/take effect only with --driver/);
    expect((await refused('--store-recall-limit', '3')).errors).toMatch(/take effect only with --driver/);
    expect((await refused('--driver', 'agent', '--agent-memory', 'gold', '--store-recall-limit', '3')).errors).toMatch(
      /--store-recall-limit and --agent-memory-budget.*--driver agent --agent-memory on/,
    );
    expect((await refused('--driver', 'agent', '--agent-memory', 'default', '--agent-memory-budget', '600')).errors).toMatch(
      /--store-recall-limit and --agent-memory-budget.*--driver agent --agent-memory on/,
    );
    expect((await refused('--driver', 'gmi', '--agent-memory-budget', '600')).errors).toMatch(
      /--store-recall-limit and --agent-memory-budget.*--driver agent --agent-memory on/,
    );
    expect((await refused('--driver', 'agent', '--agent-memory', 'on', '--store-recall-limit', '0')).errors).toMatch(/positive integer/);
    expect((await refused('--driver', 'agent', '--agent-memory', 'on', '--agent-memory-budget', '0')).errors).toMatch(/positive integer/);
    expect((await refused('--driver', 'agent', '--agent-memory', 'on', '--memory-framing', 'plain')).errors).toMatch(
      /--memory-framing must be 'production' \| 'strip-datamark'/,
    );
    expect(stub.chat).toEqual([]);
    // Production named under the agent driver is the run it always was
    const named = await row('K1d', '--driver', 'agent', '--agent-memory', 'default', '--memory-framing', 'production');
    expect(named.labels).toEqual(['agent-default']);
  }, TIMEOUT);

  it('refuses a programmatic run whose control its driver or memory mode has no use for', async () => {
    const scratchRoot = path.join(tmp, 'scratch');
    const runner = new BenchmarkRunner({ dataDir, resultsDir, judge: new LongMemEvalJudge({ reader: new MockReader('gpt-4o') }), scratchRoot });
    const bench = new LongMemEvalS({ reader: new MockReader('gpt-4o-mini'), variant: 's' });
    const base = { reader: 'gpt-4o-mini', memoryMode: 'full-cognitive', replayMode: 'observe', concurrency: 1 } as RunConfig;
    await expect(runner.run(bench, { ...base, memoryFraming: 'strip-datamark' })).rejects.toThrow(/--memory-framing/);
    await expect(runner.run(bench, { ...base, driver: 'gmi', memoryFraming: 'strip-datamark' })).rejects.toThrow(/--memory-framing/);
    await expect(runner.run(bench, { ...base, driver: 'agent', agentMemory: 'default', memoryFraming: 'strip-datamark' })).rejects.toThrow(
      /--memory-framing strip-datamark/,
    );
    await expect(runner.run(bench, { ...base, driver: 'agent', memoryFraming: 'plain' as never })).rejects.toThrow(/--memory-framing must be/);
    await expect(runner.run(bench, { ...base, driver: 'agent', agentMemory: 'gold', storeRecallLimit: 3 })).rejects.toThrow(/--store-recall-limit/);
    await expect(runner.run(bench, { ...base, driver: 'agent', agentMemory: 'on', storeRecallLimit: 0 })).rejects.toThrow(/--store-recall-limit/);
    await expect(runner.run(bench, { ...base, driver: 'agent', agentMemory: 'on', agentMemoryBudget: 1.5 })).rejects.toThrow(/--agent-memory-budget/);
    await expect(runner.run(bench, { ...base, driver: 'gmi', agentMemoryBudget: 600 })).rejects.toThrow(/--agent-memory-budget/);
    const left = await fs.readdir(path.join(scratchRoot, 'agentos-bench')).catch(() => [] as string[]);
    expect(left).toEqual([]);
    expect(stub.chat).toEqual([]);
  }, TIMEOUT);
});
