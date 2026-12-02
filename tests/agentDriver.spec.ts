/**
 * @file agentDriver.spec.ts
 * @description The rows of the kinds comparison, end to end on the stub: `--driver agent` with no memory (K1d), a
 * `Memory` store (K1m), K2m's block frozen (F) and the gold sessions (G); `--driver gmi --agent-memory default`
 * (K2d); `--keep-prompts`, `--spend-stop`, the regrade of a cached judge failure, a failed case's filed spend, and one
 * cache key and summary row a row.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildCli } from '../src/cli.js';
import { BenchmarkRunner, resolveRunConfig } from '../src/core/BenchmarkRunner.js';
import { Cache } from '../src/core/Cache.js';
import { CostTracker } from '../src/core/CostTracker.js';
import type { BenchContext, RunConfig } from '../src/core/IBenchmark.js';
import { gmiMemoryBlockOf } from '../src/drivers/agentDriver.js';
import { resetGmiDriver, runDriverCase } from '../src/drivers/gmiDriver.js';
import { LongMemEvalJudge, LongMemEvalS, MockReader } from '../src/index.js';
import { startOpenAiStub, type OpenAiStub } from './helpers/openaiStub.js';

const CASES = [
  {
    question_id: 'kind-1',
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
      [
        { role: 'user', content: 'The garden hose needs a new washer.' },
        { role: 'assistant', content: 'A 19 mm washer fits most hoses.' },
      ],
    ],
    haystack_dates: ['2026-04-01', '2026-04-02'],
    haystack_session_ids: ['s0', 's1'],
  },
  {
    question_id: 'kind-2',
    question_type: 'single-session-assistant',
    question: 'Which ferry did you tell me to take to the island?',
    answer: 'the 7:15 ferry',
    question_date: '2026-04-18',
    answer_session_ids: ['s2'],
    haystack_sessions: [
      [
        { role: 'user', content: 'Which ferry should I take to the island on Friday?' },
        { role: 'assistant', content: 'Take the 7:15 ferry to the island; the later one is full.' },
      ],
    ],
    haystack_dates: ['2026-04-03'],
    haystack_session_ids: ['s2'],
  },
];

/** A chat message's text: a string as it is, text parts a line apart, anything else as JSON. */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part: { type?: unknown; text?: unknown }) => (part?.type === 'text' && typeof part.text === 'string' ? part.text : JSON.stringify(part)))
      .join('\n');
  }
  return JSON.stringify(content);
}
const requestText = (body: { messages: Array<{ content: unknown }> }): string => body.messages.map((m) => textOf(m.content)).join('\n');

/**
 * The items of the `<memory_recall>` block a request carries (agent()'s legacy runtime sends a provider's recall as
 * JSON in a user-role message, each item's text with `^` in place of each run of whitespace). `raw` is the text as
 * sent; `text` has the marks read back as spaces.
 */
function recallItems(body: { messages: Array<{ role?: string; content: unknown }> }): Array<{ speaker?: string; when?: string; raw: string; text: string }> {
  // The system prompt names the tag in its explaining line; the block itself is a user-role message's JSON.
  const user = body.messages.filter((m) => m.role === 'user').map((m) => textOf(m.content)).join('\n');
  const match = /<memory_recall>(\{[\s\S]*?\})<\/memory_recall>/.exec(user);
  if (!match) return [];
  const block = JSON.parse(match[1]!) as { items: Array<{ speaker?: string; when?: string; text: string }> };
  return block.items.map((item) => ({ ...item, raw: item.text, text: item.text.replace(/\^/g, ' ') }));
}
/** How agent() writes a recalled text into its block: each run of whitespace as one `^`. */
const datamarked = (text: string): string => text.replace(/\s+/g, '^');

const TIMEOUT = 180_000;

describe('the agent driver and the kinds rows', () => {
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
  /** A row's run: its own results folder, its one run file. */
  const row = async (name: string, ...args: string[]) => {
    const dir = path.join(resultsDir, name);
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
    return { file: path.join(dir, 'runs', files[0]!), run: JSON.parse(await fs.readFile(path.join(dir, 'runs', files[0]!), 'utf8')) };
  };
  /** The stub's chat requests a block of code made. */
  const during = async <T>(fn: () => Promise<T>) => {
    const chats = stub.chat.length;
    const embeddings = stub.embeddingCalls;
    const value = await fn();
    return { value, chat: stub.chat.slice(chats), embeddings: stub.embeddingCalls - embeddings };
  };

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-bench-kinds-'));
    dataDir = path.join(tmp, 'data');
    resultsDir = path.join(tmp, 'results');
    await fs.mkdir(path.join(dataDir, 'longmemeval'), { recursive: true });
    await fs.writeFile(path.join(dataDir, 'longmemeval', 'longmemeval_s.json'), JSON.stringify(CASES));
    stub = await startOpenAiStub((chat) => (JSON.stringify(chat.body.messages).includes('ferry') ? 'The 7:15 ferry.' : 'An oat flat white.'));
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

  it('K1d: agent() with no memory forwards only the question, embeds nothing, and sends no haystack text', async () => {
    const { value: { run }, chat, embeddings } = await during(() => row('K1d', '--driver', 'agent', '--agent-memory', 'default'));
    expect(run.config.driver).toBe('agent');
    expect(run.config.agentMemory).toBe('default');
    expect(run.cases.map((c: { error?: string }) => c.error)).toEqual([undefined, undefined]);
    // One forwarded chat request a case, the question's; every filing turn was the replay proxy's
    expect(chat).toHaveLength(2);
    expect(embeddings).toBe(0);
    for (const c of run.cases) {
      expect(c.metadata.driver).toBe('agent');
      expect(c.metadata.agentMemory).toBe('default');
      expect(c.metadata.forwardedRequests).toBe(1);
      expect(c.metadata.ingest.writes).toEqual({ written: 0, skipped: 0, failed: 0 });
      expect(c.metadata.keptRequests).toBeUndefined();
      expect(c.answerFrom).toBe('fresh');
      expect(c.gradeFrom).toBe('fresh');
    }
    const asked = requestText(chat[0]!.body);
    expect(asked).toContain('What is my coffee order?');
    expect(asked).not.toContain('oat flat white');
    expect(asked).not.toContain('washer');
    expect(chat[0]!.body.messages.filter((m) => m.role === 'assistant')).toEqual([]);
  }, TIMEOUT);

  it('K1m: agent() with a Memory store files both sides of every turn, maps them to their sessions, and recalls by keyword', async () => {
    const { value: { run }, chat, embeddings } = await during(() => row('K1m', '--driver', 'agent', '--agent-memory', 'on', '--keep-prompts'));
    expect(run.cases.map((c: { error?: string }) => c.error)).toEqual([undefined, undefined]);
    expect(chat).toHaveLength(2);
    // The store recalls by keyword: nothing is embedded
    expect(embeddings).toBe(0);
    const [coffee] = run.cases;
    expect(coffee.metadata.ingest.userTurns).toBe(2);
    // Each filing turn's writes were awaited: both sides of both turns are written
    expect(coffee.metadata.ingest.writes).toEqual({ written: 4, skipped: 0, failed: 0 });
    expect(Object.values(coffee.metadata.filingMap).sort()).toEqual(['s0', 's0', 's1', 's1']);
    // The question's recall: its candidates by trace id, the kept one from the gold session
    const recalls = coffee.metadata.storeRecalls as Array<{ candidates: Array<{ traceId: string; kept: boolean }> }>;
    const atQuestion = recalls[recalls.length - 1]!;
    const kept = atQuestion.candidates.filter((x) => x.kept).map((x) => coffee.metadata.filingMap[x.traceId]);
    expect(kept).toContain('s0');
    const items = recallItems(chat[0]!.body);
    // The filed turn as the agent heard it: the session's date line, then the words, on one line
    expect(items).toEqual(
      expect.arrayContaining([expect.objectContaining({ speaker: 'user', text: '(Conversation of 2026-04-01) My coffee order is an oat flat white.' })]),
    );
    for (const item of items) expect(item.when).toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(coffee.metadata.keptRequests).toHaveLength(1);
    expect(coffee.metadata.keptRequests[0].model).toBe('gpt-4o-mini');
  }, TIMEOUT);

  it("K1m: the store files each turn at its session's date and dates each recalled line from the question's date", async () => {
    // A knowledge update over two sessions, every filed line sharing the question's words, so the question's recall
    // brings back a line of each.
    const update = {
      question_id: 'update-1',
      question_type: 'knowledge-update',
      question: 'What is my coffee order?',
      answer: 'a cortado',
      question_date: '2026-04-18',
      answer_session_ids: ['s1'],
      haystack_sessions: [
        [
          { role: 'user', content: 'My coffee order is an oat flat white.' },
          { role: 'assistant', content: 'Noted, your coffee order is an oat flat white.' },
        ],
        [
          { role: 'user', content: 'My coffee order is a cortado now.' },
          { role: 'assistant', content: 'Noted, your coffee order is a cortado now.' },
        ],
      ],
      haystack_dates: ['2026-04-01', '2026-04-02'],
      haystack_session_ids: ['s0', 's1'],
    };
    await fs.writeFile(path.join(dataDir, 'longmemeval', 'longmemeval_s.json'), JSON.stringify([update, CASES[1]]));
    const { value: { run }, chat } = await during(() => row('K1m', '--driver', 'agent', '--agent-memory', 'on'));
    expect(run.cases.map((c: { error?: string }) => c.error)).toEqual([undefined, undefined]);
    const items = recallItems(chat[0]!.body);
    // Filed on 2026-04-01 and 2026-04-02, asked on 2026-04-18: never the run's clock. A line of each session, each
    // with its own session's age and date.
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          speaker: 'user',
          when: '17 days ago, 2026-04-01',
          text: '(Conversation of 2026-04-01) My coffee order is an oat flat white.',
        }),
        expect.objectContaining({
          speaker: 'user',
          when: '16 days ago, 2026-04-02',
          text: '(Conversation of 2026-04-02) My coffee order is a cortado now.',
        }),
      ]),
    );
    for (const item of items) {
      const session = /oat flat white/.test(item.text) ? '17 days ago, 2026-04-01' : /cortado/.test(item.text) ? '16 days ago, 2026-04-02' : undefined;
      expect(session, item.text).toBeDefined();
      expect(item.when, item.text).toBe(session);
    }
    for (const item of recallItems(chat[1]!.body)) expect(item.when).toBe('15 days ago, 2026-04-03');
    for (const c of run.cases) {
      expect(c.metadata.driverVersion).toBe('agent-driver/2');
      expect(c.metadata.turnDates).toEqual({
        mode: 'all',
        datedSessions: c.caseId === 'update-1' ? 2 : 1,
        undatedSessions: 0,
        question: 'dated',
        afterQuestion: 0,
        undated: false,
      });
    }
  }, TIMEOUT);

  it("the store provider files each side of a turn at the turn's time, and recalls and dates its lines at the question's", async () => {
    const { storeProvider } = await import('../src/drivers/storeProvider.js');
    const { Memory, conversationScopeKey } = await import('@framers/agentos/memory');
    const store = await Memory.createSqlite(path.join(tmp, 'store.sqlite'), { graph: true, selfImprove: true });
    try {
      const scopeId = conversationScopeKey('bench-reader', { kind: 'user', id: 'reader-1' });
      const context = { sessionId: 'reader-1', userId: 'reader-1', subject: { kind: 'user', id: 'reader-1' }, call: 'session' };
      const said = Date.UTC(2023, 4, 20, 2, 21);
      const asked = Date.UTC(2023, 4, 30, 23, 40);
      const provider = storeProvider(store as never, { scopeId, recalls: [] });
      const user = (await provider.observe!('user', 'My coffee order is an oat flat white.', { ...context, at: said } as never)) as { traceId: string };
      const reply = (await provider.observe!('assistant', 'Noted, your coffee order is an oat flat white.', { ...context, at: said + 1 } as never)) as {
        traceId: string;
      };
      expect((await store.readTrace(user.traceId))?.createdAt).toBe(said);
      expect((await store.readTrace(reply.traceId))?.createdAt).toBe(said + 1);
      const recalled = await provider.getContext!('What is my coffee order?', { tokenBudget: 2000, context: { ...context, at: asked } as never });
      expect(recalled?.items?.map((item) => item.when).sort()).toEqual(['10 days ago, 2023-05-20', '10 days ago, 2023-05-20']);
      expect(recalled?.contextText).toContain('[user, 10 days ago, 2023-05-20] My coffee order is an oat flat white.');
      // The recall records its access at the question's time, as a souled agent's provider does.
      expect((await store.readTrace(user.traceId))?.lastAccessed).toBe(asked);
      // A turn that names no time: the provider's clock dates the lines, as before.
      const clocked = storeProvider(store as never, { scopeId, recalls: [], now: () => Date.UTC(2023, 5, 1) });
      const unnamed = await clocked.getContext!('What is my coffee order?', { tokenBudget: 2000, context: context as never });
      expect(unnamed?.items?.map((item) => item.when)).toEqual(['12 days ago, 2023-05-20', '12 days ago, 2023-05-20']);
    } finally {
      await store.close();
    }
  }, TIMEOUT);

  it("dates a line filed after the recall's time ahead of it, as the library's memory block does", async () => {
    const { formatMemoryAge } = await import('../src/drivers/storeProvider.js');
    const now = Date.UTC(2023, 4, 20, 12, 0);
    expect(formatMemoryAge(now + 5 * 60_000, now)).toBe('in 5m, 2023-05-20');
    expect(formatMemoryAge(now + 3 * 3_600_000, now)).toBe('in 3h, 2023-05-20');
    expect(formatMemoryAge(Date.UTC(2023, 4, 23), now)).toBe('in 3d, 2023-05-23');
    expect(formatMemoryAge(Date.UTC(2023, 5, 1), now)).toBe('in 12 days, 2023-06-01');
    // Under a minute ahead, and behind, read as before.
    expect(formatMemoryAge(now + 30_000, now)).toBe('just now, 2023-05-20');
    expect(formatMemoryAge(Date.UTC(2023, 4, 10), now)).toBe('10 days ago, 2023-05-10');
  });

  it('K2d: gmi() with no memory neither sends nor books an embedding', async () => {
    const { value: { run }, chat, embeddings } = await during(() => row('K2d', '--driver', 'gmi', '--agent-memory', 'default'));
    expect(run.cases.map((c: { error?: string }) => c.error)).toEqual([undefined, undefined]);
    expect(chat).toHaveLength(2);
    expect(embeddings).toBe(0);
    // Reader (40 in, 5 out on gpt-4o-mini) and the dry run's judge (1 out on gpt-4o), nothing for embeddings
    expect(run.totalUsd).toBeCloseTo(2 * ((40 / 1000) * 0.00015 + (5 / 1000) * 0.0006 + (1 / 1000) * 0.01), 12);
    expect(requestText(chat[0]!.body)).not.toContain('oat flat white');
    for (const c of run.cases) expect(c.metadata.agentMemory).toBe('default');
  }, TIMEOUT);

  it("F: agent() handed K2m's kept block sends that block, whole, at the question", async () => {
    const k2m = await during(() => row('K2m', '--driver', 'gmi', '--agent-memory', 'on', '--keep-prompts'));
    const blocks = k2m.value.run.cases.map((c: { metadata: { keptRequests: Array<{ request: unknown }> } }) =>
      gmiMemoryBlockOf(c.metadata.keptRequests[c.metadata.keptRequests.length - 1]!.request),
    );
    expect(blocks[0]).toContain('oat flat white');
    const f = await during(() => row('F', '--driver', 'agent', '--agent-memory', 'frozen', '--frozen-from', k2m.value.file));
    expect(f.value.run.cases.map((c: { error?: string }) => c.error)).toEqual([undefined, undefined]);
    expect(f.chat).toHaveLength(2);
    expect(f.embeddings).toBe(0);
    for (let i = 0; i < 2; i += 1) {
      const block = blocks[i] as string;
      // One record, K2m's block whole, as agent() writes any recalled text
      expect(recallItems(f.chat[i]!.body).map((item) => item.raw)).toEqual([datamarked(block)]);
      expect(f.value.run.cases[i].metadata.frozenBlockChars).toBe(block.length);
    }
  }, TIMEOUT);

  it("F carries its block's dating: a block from an undated or other-mode run marks the case undated", async () => {
    // The source's own dating, case by case; a run file made before the drivers dated their turns has none, and its
    // blocks were dated on its run's clock.
    const k2m = await row('K2m-off', '--driver', 'gmi', '--agent-memory', 'on', '--keep-prompts', '--turn-dates', 'off');
    const f = await row('F-off', '--driver', 'agent', '--agent-memory', 'frozen', '--frozen-from', k2m.file);
    expect(f.run.cases.map((c: { error?: string }) => c.error)).toEqual([undefined, undefined]);
    for (const c of f.run.cases) {
      expect(c.metadata.frozenTurnDates).toEqual(expect.objectContaining({ mode: 'off', undated: false }));
      expect(c.metadata.turnDates).toEqual(expect.objectContaining({ mode: 'all', question: 'dated', undated: true }));
    }
    const legacy = path.join(tmp, 'legacy.json');
    const source = JSON.parse(await fs.readFile(k2m.file, 'utf8'));
    for (const c of source.cases) delete c.metadata.turnDates;
    await fs.writeFile(legacy, JSON.stringify(source));
    const fromLegacy = await row('F-legacy', '--driver', 'agent', '--agent-memory', 'frozen', '--frozen-from', legacy);
    for (const c of fromLegacy.run.cases) {
      expect(c.metadata.frozenTurnDates).toEqual(expect.objectContaining({ mode: 'off' }));
      expect(c.metadata.turnDates.undated).toBe(true);
    }
    // A block from a run dated as this one is: the case stays dated.
    const dated = await row('K2m-all', '--driver', 'gmi', '--agent-memory', 'on', '--keep-prompts');
    const fromDated = await row('F-all', '--driver', 'agent', '--agent-memory', 'frozen', '--frozen-from', dated.file);
    for (const c of fromDated.run.cases) {
      expect(c.metadata.frozenTurnDates).toEqual(expect.objectContaining({ mode: 'all', undated: false }));
      expect(c.metadata.turnDates).toEqual(expect.objectContaining({ mode: 'all', undated: false }));
    }
    // Under off the run is not a dated read, whatever its block's dating.
    const offTarget = await row('F-target-off', '--driver', 'agent', '--agent-memory', 'frozen', '--frozen-from', dated.file, '--turn-dates', 'off');
    for (const c of offTarget.run.cases) expect(c.metadata.turnDates).toEqual(expect.objectContaining({ mode: 'off', undated: false }));
  }, TIMEOUT);

  it('F refuses a case the K2m run kept no request for, and a run file of another driver', async () => {
    const k1d = await row('K1d', '--driver', 'agent', '--agent-memory', 'default');
    const errors: string[] = [];
    const original = console.error;
    console.error = (...a: unknown[]) => {
      errors.push(a.join(' '));
    };
    try {
      await cli('--results-dir', path.join(resultsDir, 'F'), '--driver', 'agent', '--agent-memory', 'frozen', '--frozen-from', k1d.file);
    } catch (error) {
      errors.push(String(error));
    } finally {
      console.error = original;
    }
    expect(errors.join('\n')).toMatch(/--frozen-from must be a --driver gmi run with memory on/);
    process.exitCode = 0;
    // A --driver gmi run without --keep-prompts kept no request: every F case errors and sends nothing
    const bare = await row('K2m', '--driver', 'gmi');
    const f = await during(() => row('F2', '--driver', 'agent', '--agent-memory', 'frozen', '--frozen-from', bare.file));
    expect(f.chat).toEqual([]);
    for (const c of f.value.run.cases) expect(c.error).toMatch(/kept no request for case/);
  }, TIMEOUT);

  it("G: agent() handed the gold sessions sends the gold session alone", async () => {
    const { value: { run }, chat, embeddings } = await during(() => row('G', '--driver', 'agent', '--agent-memory', 'gold'));
    expect(run.cases.map((c: { error?: string }) => c.error)).toEqual([undefined, undefined]);
    expect(embeddings).toBe(0);
    // One record, the gold session alone: s1's washer turn stays out
    expect(recallItems(chat[0]!.body).map((item) => item.text)).toEqual([
      '(Conversation of 2026-04-01) user: My coffee order is an oat flat white. assistant: Noted, an oat flat white.',
    ]);
    expect(requestText(chat[0]!.body)).not.toContain('washer');
    expect(run.cases[0].metadata.goldSessionIds).toEqual(['s0']);
    expect(recallItems(chat[1]!.body)[0]!.text).toContain('Take the 7:15 ferry to the island');
  }, TIMEOUT);

  it('keeps no prompt without --keep-prompts, and the request and its model with it', async () => {
    const without = await row('K2d', '--driver', 'gmi', '--agent-memory', 'default');
    for (const c of without.run.cases) expect(c.metadata.keptRequests).toBeUndefined();
    const withKept = await row('K2d-kept', '--driver', 'gmi', '--agent-memory', 'default', '--keep-prompts');
    for (const c of withKept.run.cases) {
      expect(c.metadata.keptRequests).toHaveLength(1);
      expect(c.metadata.keptRequests[0].request.model).toBe('gpt-4o-mini');
      expect(c.metadata.keptRequests[0].model).toBe('gpt-4o-mini');
    }
  }, TIMEOUT);

  it('refuses a memory mode the driver has no use for, recall settings without cognitive memory, and frozen without its file', async () => {
    const refused = async (...args: string[]) => {
      const errors: string[] = [];
      const original = console.error;
      console.error = (...a: unknown[]) => {
        errors.push(a.join(' '));
      };
      try {
        await cli('--results-dir', path.join(resultsDir, 'x'), ...args);
      } catch (error) {
        errors.push(String(error));
      } finally {
        console.error = original;
      }
      const code = process.exitCode;
      process.exitCode = 0;
      return { code, errors: errors.join('\n') };
    };
    expect((await refused('--driver', 'gmi', '--agent-memory', 'gold')).errors).toMatch(/not a mode of this driver/);
    expect((await refused('--driver', 'agent', '--agent-memory', 'on', '--budget', '1600')).errors).toMatch(/only --driver gmi with memory on/);
    expect((await refused('--driver', 'gmi', '--agent-memory', 'default', '--recall', 'dense')).errors).toMatch(/only --driver gmi with memory on/);
    expect((await refused('--driver', 'agent', '--agent-memory', 'frozen')).errors).toMatch(/go together/);
    expect((await refused('--agent-memory', 'on')).errors).toMatch(/take effect only with --driver/);
    expect((await refused('--driver', 'agent', '--spend-stop', '0')).errors).toMatch(/a number above 0/);
    expect(stub.chat).toEqual([]);
  }, TIMEOUT);

  it('keys each row in its own cache and its own summary row', async () => {
    await row('K1d', '--driver', 'agent', '--agent-memory', 'default');
    const second = await during(() => row('K1m', '--driver', 'agent', '--agent-memory', 'on'));
    // K1m did not take K1d's cached answers: it asked again
    expect(second.chat).toHaveLength(2);
    for (const c of second.value.run.cases) expect(c.answerFrom).toBe('fresh');
    await row('K2d', '--driver', 'gmi', '--agent-memory', 'default');
    const labels = [];
    for (const name of ['K1d', 'K1m', 'K2d']) {
      const summary = JSON.parse(await fs.readFile(path.join(resultsDir, name, 'summary.json'), 'utf8'));
      labels.push(...Object.values(summary.latest).map((e) => (e as { driver: string }).driver));
      const files = await fs.readdir(path.join(resultsDir, name, 'runs'));
      expect(files[0]).toMatch(new RegExp(`--(agent-default|agent-on|gmi-default)\\.json$`));
    }
    expect(labels).toEqual(['agent-default', 'agent-on', 'gmi-default']);
    // The same row again answers from the cache
    const again = await during(() => row('K1d-again', '--driver', 'agent', '--agent-memory', 'default'));
    expect(again.chat).toEqual([]);
    for (const c of again.value.run.cases) expect([c.answerFrom, c.gradeFrom]).toEqual(['cache', 'cache']);
  }, TIMEOUT);

  it('grades a case again from its cached answer when its judge failed, and never counts the failure as a grade', async () => {
    let fail = true;
    const judge = new LongMemEvalJudge({
      reader: new MockReader('gpt-4o').on(
        () => true,
        () => {
          if (fail) throw new Error('judge request failed (HTTP 500)');
          return { text: 'yes', tokensIn: 0, tokensOut: 1, model: 'gpt-4o', latencyMs: 0 };
        },
      ),
    });
    const runOnce = () =>
      new BenchmarkRunner({ dataDir, resultsDir, judge, scratchRoot: path.join(tmp, 'scratch') }).run(
        new LongMemEvalS({ reader: new MockReader('gpt-4o-mini'), variant: 's' }),
        { reader: 'gpt-4o-mini', memoryMode: 'full-cognitive', replayMode: 'observe', concurrency: 1, driver: 'agent', agentMemory: 'default' } as RunConfig,
      );
    const first = await during(runOnce);
    expect(first.chat).toHaveLength(2);
    for (const c of first.value.cases) {
      expect(c.passed).toBe(false);
      expect(c.scoreMetadata?.scoringError).toMatch(/judge request failed/);
    }
    fail = false;
    const second = await during(runOnce);
    // The answers came from the cache; the grades did not
    expect(second.chat).toEqual([]);
    for (const c of second.value.cases) {
      expect([c.answerFrom, c.gradeFrom]).toEqual(['cache', 'fresh']);
      expect(c.passed).toBe(true);
      expect(c.scoreMetadata?.scoringError).toBeUndefined();
    }
  }, TIMEOUT);

  it('--spend-stop leaves a case unstarted when its reserve would reach the limit, and starts it when it would not', async () => {
    const stopped = await during(() => row('K1d', '--driver', 'agent', '--agent-memory', 'default', '--spend-stop', '0.01'));
    // Before any case has booked a cost, a case holds $0.02 in reserve: $0.01 starts none. An unstarted case is
    // listed, and is neither a case of the run nor a miss in its statistics
    expect(stopped.chat).toEqual([]);
    expect(stopped.value.run.notRunCaseIds).toEqual(['kind-1', 'kind-2']);
    expect(stopped.value.run.cases).toEqual([]);
    expect(stopped.value.run.totalCases).toBe(0);
    const ran = await during(() => row('K1d-2', '--driver', 'agent', '--agent-memory', 'default', '--spend-stop', '0.05'));
    expect(ran.chat).toHaveLength(2);
    expect(ran.value.run.cases.map((c: { error?: string }) => c.error)).toEqual([undefined, undefined]);
    expect(ran.value.run.notRunCaseIds ?? []).toEqual([]);
  }, TIMEOUT);

  it('--spend-stop waits for a running case to finish before it gives up on the next one', async () => {
    // Two workers: the second case cannot start beside the first ($0.02 reserve twice reaches $0.03), but fits once
    // the first has finished and booked its real cost
    const both = await during(() =>
      row('K1d', '--driver', 'agent', '--agent-memory', 'default', '--concurrency', '2', '--spend-stop', '0.03'),
    );
    expect(both.value.run.notRunCaseIds ?? []).toEqual([]);
    expect(both.chat).toHaveLength(2);
  }, TIMEOUT);

  it('refuses a programmatic run whose memory mode its driver has no use for, and leaves no scratch folder for a bad --frozen-from', async () => {
    const scratchRoot = path.join(tmp, 'scratch');
    const runner = new BenchmarkRunner({
      dataDir,
      resultsDir,
      judge: new LongMemEvalJudge({ reader: new MockReader('gpt-4o') }),
      scratchRoot,
    });
    const bench = new LongMemEvalS({ reader: new MockReader('gpt-4o-mini'), variant: 's' });
    const base = { reader: 'gpt-4o-mini', memoryMode: 'full-cognitive', replayMode: 'observe', concurrency: 1 } as RunConfig;
    await expect(runner.run(bench, { ...base, driver: 'gmi', agentMemory: 'gold' })).rejects.toThrow(/not a mode of --driver gmi/);
    await expect(runner.run(bench, { ...base, driver: 'agent', agentMemory: 'frozen' })).rejects.toThrow(/--frozen-from/);
    const notJson = path.join(tmp, 'not-a-run.json');
    await fs.writeFile(notJson, 'not json');
    await expect(runner.run(bench, { ...base, driver: 'agent', agentMemory: 'frozen', frozenFrom: notJson })).rejects.toThrow();
    await expect(runner.run(bench, { ...base, driver: 'agent', agentMemory: 'frozen', frozenFrom: path.join(tmp, 'missing.json') })).rejects.toThrow();
    const left = await fs.readdir(path.join(scratchRoot, 'agentos-bench')).catch(() => [] as string[]);
    expect(left).toEqual([]);
    expect(stub.chat).toEqual([]);
  }, TIMEOUT);

  it('keeps a run that --spend-stop cut short from replacing a fuller summary row', async () => {
    const dir = path.join(resultsDir, 'shared');
    await cli('--results-dir', dir, '--driver', 'agent', '--agent-memory', 'default');
    const full = JSON.parse(await fs.readFile(path.join(dir, 'summary.json'), 'utf8'));
    const [key] = Object.keys(full.latest);
    expect(full.latest[key!].totalCases).toBe(2);
    // The same row again, from a fresh cache, with too little money for any case
    await fs.rm(path.join(dataDir, 'cache'), { recursive: true, force: true });
    await cli('--results-dir', dir, '--driver', 'agent', '--agent-memory', 'default', '--spend-stop', '0.01');
    const after = JSON.parse(await fs.readFile(path.join(dir, 'summary.json'), 'utf8'));
    expect(after.latest[key!]).toEqual(full.latest[key!]);
  }, TIMEOUT);

  it("refuses to replay a --frozen-from file whose bytes are not the ones the run's cache keys name", async () => {
    const { runAgentCase } = await import('../src/drivers/agentDriver.js');
    const file = path.join(tmp, 'k2m.json');
    await fs.writeFile(file, JSON.stringify({ config: { driver: 'gmi', agentMemory: 'on' }, cases: [{ caseId: 'kind-1', metadata: { keptRequests: [{ request: { messages: [] } }] } }] }));
    const ctx = {
      config: resolveRunConfig({ reader: 'gpt-4o-mini', memoryMode: 'full-cognitive', replayMode: 'observe', driver: 'agent', agentMemory: 'frozen', frozenFrom: file } as RunConfig),
      costTracker: new CostTracker(),
      cache: new Cache(path.join(dataDir, 'cache')),
      dataDir,
      scratchDir: tmp,
      frozenFromSha256: 'f'.repeat(64),
    } as unknown as BenchContext;
    const c = { id: 'kind-1', type: 'single-session-user', question: 'q', expected: 'x', haystack: [] } as unknown as Parameters<typeof runAgentCase>[0];
    await expect(runAgentCase(c, ctx)).rejects.toThrow(/--frozen-from changed/);
    expect(stub.chat).toEqual([]);
  }, TIMEOUT);

  it('keeps the two-call reader\'s prompt on the bench\'s own path with --keep-prompts', async () => {
    const { run } = await row('two-call', '--memory', 'full-cognitive', '--replay', 'ingest', '--two-call-reader', '--keep-prompts');
    for (const c of run.cases) {
      if (c.metadata?.twoCallFallbackUsed === undefined) continue;
      expect(c.metadata.keptPrompt).toEqual(expect.objectContaining({ twoCall: true, user: expect.any(String) }));
    }
    expect(run.cases.some((c: { metadata?: { twoCallFallbackUsed?: unknown } }) => c.metadata?.twoCallFallbackUsed !== undefined)).toBe(true);
  }, TIMEOUT);

  it('books the embedding share a case filed when it fails partway through filing', async () => {
    const ctx = {
      config: resolveRunConfig({ reader: 'gpt-4o-mini', memoryMode: 'full-cognitive', replayMode: 'observe', driver: 'gmi', embedderModel: 'text-embedding-3-small' } as RunConfig),
      costTracker: new CostTracker(),
      cache: new Cache(path.join(dataDir, 'cache')),
      dataDir,
      scratchDir: tmp,
    } as unknown as BenchContext;
    const c = (await new LongMemEvalS({ reader: new MockReader('gpt-4o-mini'), variant: 's' }).loadTestCases({ ...ctx, config: { ...ctx.config, caseIdsFile: undefined } } as BenchContext))[0]!;
    let sends = 0;
    const run = runDriverCase(c, ctx, {
      driver: 'gmi',
      driverVersion: 'test',
      embeds: true,
      usesStore: false,
      build: async () => ({
        session: () => ({
          send: async () => {
            sends += 1;
            if (sends === 2) throw new Error('the second filing turn failed');
            return { text: 'Noted.', usage: { promptTokens: 0, completionTokens: 0 } };
          },
          clear: () => undefined,
        }),
        close: async () => undefined,
      }),
    });
    await expect(run).rejects.toThrow('the second filing turn failed');
    const embedding = ctx.costTracker.events.filter((e) => e.category === 'embedding');
    expect(embedding).toHaveLength(1);
    expect(embedding[0]!.tag).toBe(`${c.id}:gmi-embedding-estimate`);
    expect(embedding[0]!.tokensIn).toBeGreaterThan(0);
    expect(embedding[0]!.usd).toBeGreaterThan(0);
  }, TIMEOUT);
});
