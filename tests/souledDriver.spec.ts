/**
 * @file souledDriver.spec.ts
 * @description `run <benchmark> --driver souled` end to end with the provider stubbed: `souledAgent()` on the legacy
 * runtime (`--souled-mode legacy`), on the GMI runtime with cognitive memory off (`gmi`, the library's default) and on
 * the GMI runtime with cognitive memory (`gmi-memory`). Each case gets a workspace soul of its own (SOUL.md's body is
 * the instructions the other drivers send), files its haystack through the agent's session as the other drivers do,
 * and removes the workspace when it ends.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { agent } from '@framers/agentos/api/agent';
import { buildCli } from '../src/cli.js';
import { BenchmarkRunner, computeCaseRunKeyParts, resolveRunConfig } from '../src/core/BenchmarkRunner.js';
import { Cache } from '../src/core/Cache.js';
import { CostTracker } from '../src/core/CostTracker.js';
import type { BenchCase, BenchContext, RunConfig } from '../src/core/IBenchmark.js';
import { SetupFaultError } from '../src/core/setupFault.js';
import { canonicalGmiRerank, driverLabel } from '../src/drivers/agentMemory.js';
import { resetGmiDriver } from '../src/drivers/gmiDriver.js';
import { runSouledCase, soulLoadFault, souledRecallOf } from '../src/drivers/souledDriver.js';
import { LongMemEvalJudge, LongMemEvalS, MockReader } from '../src/index.js';
import { gmiMemoryBlockOf } from '../src/drivers/agentDriver.js';
import { startOpenAiStub, type OpenAiStub } from './helpers/openaiStub.js';

// Exercise the real session with a malformed continuation supplied to its hook.
const probe = vi.hoisted(() => ({ fault: '' }));
vi.mock('@framers/agentos/api/souledAgent', async (load) => {
  const sdk = await load<typeof import('@framers/agentos/api/souledAgent')>();
  return { ...sdk, souledAgent: (options: Parameters<typeof sdk.souledAgent>[0]) => {
    const hook = options.onBeforeGeneration;
    if (!hook || !probe.fault) return sdk.souledAgent(options);
    let first: unknown;
    return sdk.souledAgent({ ...options, onBeforeGeneration: (ctx) => {
      if (!ctx.step) first = structuredClone(ctx.messages.at(-1));
      else {
        const messages = [...ctx.messages];
        const at = messages.findIndex((m) => m.role === 'assistant') - 1;
        if (probe.fault === 'occupied') messages[at] = first as typeof messages[number];
        else messages.splice(at, 0, messages[at]!);
        return hook({ ...ctx, messages });
      }
      return hook(ctx);
    } });
  } };
});

/** The installed library's version: every driver case records it. */
const AGENTOS_VERSION: string = createRequire(import.meta.url)('@framers/agentos/package.json').version;

const CASES = [
  {
    question_id: 'soul-1',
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
    question_id: 'soul-2',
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
 * The items of the `<memory_recall>` block a request carries: the soul's provider's recall, sent as JSON in a user-role
 * message, each item's text with `^` in place of each run of whitespace. `raw` is the text as sent; `text` has the
 * marks read back as spaces.
 */
function recallItems(body: { messages: Array<{ role?: string; content: unknown }> }): Array<{ speaker?: string; when?: string; raw: string; text: string }> {
  const user = body.messages.filter((m) => m.role === 'user').map((m) => textOf(m.content)).join('\n');
  const match = /<memory_recall>(\{[\s\S]*?\})<\/memory_recall>/.exec(user);
  if (!match) return [];
  const block = JSON.parse(match[1]!) as { items: Array<{ speaker?: string; when?: string; text: string }> };
  return block.items.map((item) => ({ ...item, raw: item.text, text: item.text.replace(/\^/g, ' ') }));
}

/** The names of the function tools a request offers the model. */
const toolNames = (body: { tools?: unknown[] }): string[] =>
  (body.tools ?? []).map((tool) => (tool as { function?: { name?: string } }).function?.name ?? '');

/** The library's own token estimate: about four characters a token. */
const tokensOf = (text: string): number => Math.ceil(text.length / 4);

const TIMEOUT = 180_000;

const ROWS = [
  { row: 'K3', mode: 'legacy', runtime: 'legacy', embeds: false },
  { row: 'K4d', mode: 'gmi', runtime: 'gmi', embeds: false },
  { row: 'K4m', mode: 'gmi-memory', runtime: 'gmi', embeds: true },
] as const;

describe('the souled-agent driver', () => {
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
  /** Runs the CLI with its error lines captured. */
  const quietly = async (fn: () => Promise<unknown>): Promise<string> => {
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
  /** A row's run: its own results folder, its one run file. */
  const row = async (name: string, ...args: string[]) => {
    const dir = path.join(resultsDir, name);
    const errors = await quietly(() => cli('--results-dir', dir, ...args));
    expect(process.exitCode ?? 0, errors).toBe(0);
    const files = await fs.readdir(path.join(dir, 'runs'));
    expect(files).toHaveLength(1);
    return { file: path.join(dir, 'runs', files[0]!), run: JSON.parse(await fs.readFile(path.join(dir, 'runs', files[0]!), 'utf8')) };
  };
  /** The stub's chat requests and embedding requests a block of code made. */
  const during = async <T>(fn: () => Promise<T>) => {
    const chats = stub.chat.length;
    const embeddings = stub.embeddingCalls;
    const value = await fn();
    return { value, chat: stub.chat.slice(chats), embeddings: stub.embeddingCalls - embeddings };
  };
  /** A souled run's context and its first case, for runSouledCase. */
  const caseContext = async (mode: 'legacy' | 'gmi' | 'gmi-memory', caseIndex = 0) => {
    const scratchDir = path.join(tmp, 'scratch');
    await fs.mkdir(scratchDir, { recursive: true });
    const ctx = {
      config: resolveRunConfig({
        reader: 'gpt-4o-mini',
        memoryMode: 'full-cognitive',
        replayMode: 'observe',
        driver: 'souled',
        souledMode: mode,
        embedderModel: 'text-embedding-3-small',
      } as RunConfig),
      costTracker: new CostTracker(),
      cache: new Cache(path.join(dataDir, 'cache')),
      dataDir,
      scratchDir,
    } as unknown as BenchContext;
    const cases = await new LongMemEvalS({ reader: new MockReader('gpt-4o-mini'), variant: 's' }).loadTestCases({
      ...ctx,
      config: { ...ctx.config, caseIdsFile: undefined },
    } as BenchContext);
    return { ctx, c: cases[caseIndex]! as BenchCase, scratchDir };
  };
  /** The souled workspaces left under a scratch folder. */
  const workspacesIn = async (dir: string): Promise<string[]> =>
    existsSync(dir) ? (await fs.readdir(dir)).filter((name) => name.startsWith('souled-')) : [];

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-bench-souled-'));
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

  const cognitive = ['--driver', 'souled', '--souled-mode', 'gmi-memory', '--keep-prompts'];

  async function scriptQuestion(rounds: number, preamble?: string) {
    const coffee = structuredClone(CASES[0]!);
    Object.assign(coffee.haystack_sessions[0]![0]!, { has_answer: true });
    await fs.writeFile(path.join(dataDir, 'longmemeval', 'longmemeval_s.json'), JSON.stringify([coffee]));
    await stub.close();
    stub = await startOpenAiStub(({ body }) => {
      const round = body.messages.filter((m) => m.role === 'assistant').length;
      if (round >= rounds) return 'An oat flat white.';
      // The missing page's error echoes the evidence back into the conversation as tool output.
      const args = { id: coffee.haystack_sessions[0]![0]!.content };
      return { text: preamble, calls: Array.from({ length: round === 0 ? 2 : 1 }, () => ({ name: 'read_memory_page', args })) };
    });
    process.env.OPENAI_BASE_URL = stub.url;
  }

  it('leaves a one-request question intact and gives replay distinct answer and grade keys', async () => {
    await scriptQuestion(0);
    const plain = await during(() => row('plain-single', ...cognitive));
    const replay = await during(() => row('replay-single', ...cognitive, '--gmi-resend-memory'));
    expect(replay.chat.map((request) => request.body)).toEqual(plain.chat.map((request) => request.body));
    expect(replay.value.run.config.gmiResendMemory).toBe(true);
    expect(replay.value.run.cases[0]).toMatchObject({ answerFrom: 'fresh', gradeFrom: 'fresh',
      metadata: { replayCapture: 'captured', questionTurn: { modelCalls: 1, toolCalls: [], outcome: 'answered' } } });
    const key = { benchmarkId: 'longmemeval-s', benchmarkVersion: '1', caseId: 'coffee', judgeModel: 'judge', judgeRubricVersion: '1' };
    const parts = (on: boolean) => computeCaseRunKeyParts(resolveRunConfig({
      ...plain.value.run.config, gmiResendMemory: on,
    }), key);
    expect(parts(true).runKeyParts).not.toEqual(parts(false).runKeyParts);
    expect(parts(true).resultKeyParts).not.toEqual(parts(false).resultKeyParts);
    expect(driverLabel(replay.value.run.config)).toBe('souled-gmi-memory-resend-memory');
  }, TIMEOUT);

  it('restores the original dated user on each tool continuation and measures only that seat', async () => {
    await scriptQuestion(2);
    const plain = await during(() => row('plain', ...cognitive));
    const first = plain.chat[0]!.body.messages.at(-1)!;
    expect(first.role).toBe('user');
    expect(textOf(first.content)).toContain('My coffee order is an oat flat white.');
    expect(plain.chat).toHaveLength(3);
    const index = plain.chat[0]!.body.messages.length - 1;
    const words = '(Today is 2026-04-18.)\nWhat is my coffee order?';
    for (const { body } of plain.chat.slice(1)) {
      expect(body.messages[index]).toMatchObject({ role: 'user', content: words });
      expect(body.messages[index + 1]!.role).toBe('assistant');
      expect(textOf(body.messages[index + 2]!.content)).toContain('My coffee order is an oat flat white.');
    }
    const replay = await during(() => row('replay', ...cognitive, '--gmi-resend-memory'));
    expect(replay.chat).toHaveLength(3);
    const original = replay.chat[0]!.body.messages[index]!;
    expect(original).toEqual(first);
    for (const { body } of replay.chat.slice(1)) {
      expect(body.messages[index]).toEqual(original);
      expect(body.messages[index + 1]!.role).toBe('assistant');
      expect(body.messages[index + 2]!.role).toBe('tool');
    }
    for (const [arm, resend] of [[plain, false], [replay, true]] as const) {
      const c = arm.value.run.cases[0];
      expect(c.metadata.questionTurn).toEqual({
        modelCalls: 3, outcome: 'answered',
        toolCalls: Array(3).fill({ name: 'read_memory_page', failed: true }),
      });
      expect(c.metadata.evidenceDelivery.request.status).toBe(resend ? 'direct' : 'none');
      expect(c.metadata.wireMemory.blocks).toBe(resend ? 1 : 0);
      expect(c.metadata.gmiResendMemory).toBe(resend);
    }
    const second = await during(() => row('second', ...cognitive, '--gmi-resend-memory', '--judge-model', 'gpt-4o-mini'));
    expect(second.chat).toHaveLength(0);
    expect(second.value.run.cases[0].actualOutput).toBe(replay.value.run.cases[0].actualOutput);
    expect(second.value.run.cases[0].gradeFrom).toBe('fresh');
  }, TIMEOUT);

  it.each(['occupied', 'ambiguous'])('leaves no reusable answer or grade on a %s memory seat', async (fault) => {
    await scriptQuestion(1);
    probe.fault = fault;
    try {
      await expect(cli('--results-dir', resultsDir, ...cognitive, '--gmi-resend-memory')).rejects.toThrow(/memory replay/i);
      expect(stub.chat).toHaveLength(2);
      for (const ns of ['case-run', 'case-result', 'judge']) {
        const files = await fs.readdir(path.join(dataDir, 'cache', ns), { recursive: true }).catch(() => []);
        expect(files.filter((name) => name.endsWith('.json'))).toEqual([]);
      }
    } finally { probe.fault = ''; }
  }, TIMEOUT);

  it.each([
    [5, undefined, 'step_limit'], [5, 'An oat flat white.', 'step_limit'], [4, undefined, 'answered'],
  ] as const)('scores the final permitted step for %i tool rounds with %s', async (rounds, preamble, outcome) => {
    await scriptQuestion(rounds, preamble);
    const { run } = await row('terminal', ...cognitive, '--gmi-resend-memory');
    const c = run.cases[0];
    expect(c.metadata.questionTurn).toMatchObject({ outcome, modelCalls: 5 });
    expect(c.metadata.questionTurn.toolCalls).toHaveLength(rounds + 1);
    expect(c.passed).toBe(outcome === 'answered');
    expect(c.metadata.wireMemory.blocks).toBe(outcome === 'answered' ? 1 : 0);
    expect(c.metadata.evidenceDelivery.request.status).toBe(outcome === 'answered' ? 'direct' : 'none');
    expect(run.totalCases).toBe(1);
    expect(run.accuracy).toBe(outcome === 'answered' ? 1 : 0);
    expect(run.byType['single-session-user']).toMatchObject({ n: 1, accuracy: run.accuracy });
    const second = await during(() => row('terminal-second', ...cognitive, '--gmi-resend-memory', '--judge-model', 'gpt-4o-mini'));
    expect(second.chat).toHaveLength(0);
    expect(second.value.run.totalCases).toBe(1);
    expect(second.value.run.accuracy).toBe(run.accuracy);
  }, TIMEOUT);

  for (const { row: name, mode, runtime, embeds } of ROWS) {
    it(
      `${name} (--souled-mode ${mode}): files through the soul, sends only the question upstream, and records its driver, mode and runtime`,
      async () => {
        const { value: { run }, chat, embeddings } = await during(() => row(name, '--driver', 'souled', '--souled-mode', mode, '--keep-prompts'));
        expect(run.config.driver).toBe('souled');
        expect(run.config.souledMode).toBe(mode);
        expect(run.cases.map((c: { error?: string }) => c.error)).toEqual([undefined, undefined]);
        expect(run.cases.map((c: { actualOutput: string }) => c.actualOutput)).toEqual(['An oat flat white.', 'The 7:15 ferry.']);

        // Keyword recall through the soul store embeds nothing; cognitive memory embeds what it files and the question.
        if (embeds) expect(embeddings).toBeGreaterThan(0);
        else expect(embeddings).toBe(0);

        // One chat request a case reached the provider, the question's: every filing turn was the replay proxy's, and
        // close() compiled no wiki page (compile: false), which would have been a model call of its own.
        expect(chat).toHaveLength(2);
        for (const seen of chat) expect(seen.authorization).toBe('Bearer stub-upstream-key');

        // The soul's page tool is offered with the question.
        for (const seen of chat) expect(toolNames(seen.body)).toContain('read_memory_page');

        for (const c of run.cases) {
          expect(c.metadata.driver).toBe('souled');
          expect(c.metadata.souledMode).toBe(mode);
          expect(c.metadata.runtime).toBe(runtime);
          expect(c.metadata.agentosVersion).toBe(AGENTOS_VERSION);
          expect(c.metadata.forwardedRequests).toBe(1);
          expect(c.metadata.ingest.extraModelRequests).toBe(0);
          expect(c.metadata.keptRequests).toHaveLength(1);
          // Every filed turn went at its session's date and the question at its own (--turn-dates all, the default).
          expect(c.metadata.turnDates).toMatchObject({ mode: 'all', undatedSessions: 0, question: 'dated', undated: false });
          expect(c.metadata.turnDates.datedSessions).toBeGreaterThan(0);
          // The memory the answering request carried was counted as sent.
          expect(c.metadata.wireMemory.blocks).toBeGreaterThan(0);
          expect(c.metadata.wireMemory.tokens).toBeGreaterThan(0);
        }

        const [coffee] = run.cases;
        // Every filed side was written: both sides of both turns, each mapped to its dataset session.
        expect(coffee.metadata.ingest.userTurns).toBe(2);
        expect(coffee.metadata.ingest.writes).toEqual({ written: 4, skipped: 0, failed: 0 });
        expect(Object.values(coffee.metadata.filingMap).sort()).toEqual(['s0', 's0', 's1', 's1']);

        expect(requestText(chat[0]!.body)).toContain('Today is 2026-04-18');
        // The history was cleared after each haystack session: memory is the only source.
        expect(chat[0]!.body.messages.filter((m) => m.role === 'assistant')).toEqual([]);

        if (mode === 'gmi-memory') {
          // The question's request carries the answer turn, in the GMI runtime's application note.
          expect(requestText(chat[0]!.body)).toContain('oat flat white');
          // Cognitive memory's own capture names its candidates.
          expect(coffee.metadata.memoryRecall).not.toBeNull();
          expect(coffee.metadata.souledCandidates).toBe('memoryRecall');
        } else {
          // The soul store's recall as the provider sends it: keyword recall, at most 8 traces, within 2,000 tokens,
          // the answer turn among them, dated at its session's date.
          const items = recallItems(chat[0]!.body);
          expect(items.length).toBeGreaterThan(0);
          expect(items.length).toBeLessThanOrEqual(8);
          expect(tokensOf(items.map((item) => `[${item.speaker}, ${item.when}] ${item.text}`).join('\n'))).toBeLessThanOrEqual(2000);
          const answer = items.find((item) => item.text.includes('My coffee order is an oat flat white.'));
          expect(answer).toBeDefined();
          expect(answer!.speaker).toBe('user');
          expect(answer!.when).toContain('2026-04-01');
          // The library returns the provider's kept lines alone, not what its recall ranked: the case says so.
          expect(coffee.metadata.souledCandidates).toBe('not resolved');

          // The ferry case's answer is the assistant's side: recalled too, as the assistant's, at its session's date.
          const ferry = recallItems(chat[1]!.body).find((item) => item.text.includes('Take the 7:15 ferry to the island'));
          expect(ferry).toBeDefined();
          expect(ferry!.speaker).toBe('assistant');
          expect(ferry!.when).toContain('2026-04-03');
          expect(run.cases[1].metadata.souledCandidates).toBe('not resolved');
        }
      },
      TIMEOUT,
    );
  }

  for (const mode of ['legacy', 'gmi'] as const) {
    it(
      `--souled-mode ${mode}: the soul store's recall reads at most 8 traces of the case's user, within 2,000 tokens`,
      async () => {
        // Twelve sessions whose person's side all match the question: the recall limit, not the haystack, binds.
        const many = (filler: string) => [
          {
            question_id: 'soul-many',
            question_type: 'single-session-user',
            question: 'What is my coffee order?',
            answer: 'oat flat white',
            question_date: '2026-04-18',
            answer_session_ids: ['m0'],
            haystack_sessions: Array.from({ length: 12 }, (_, i) => [
              { role: 'user', content: `My coffee order on day ${i + 1} is an oat flat white.${filler}` },
              { role: 'assistant', content: 'Noted.' },
            ]),
            haystack_dates: Array.from({ length: 12 }, (_, i) => `2026-04-${String(i + 1).padStart(2, '0')}`),
            haystack_session_ids: Array.from({ length: 12 }, (_, i) => `m${i}`),
          },
        ];
        const recallOf = async (filler: string) => {
          await fs.writeFile(path.join(dataDir, 'longmemeval', 'longmemeval_s.json'), JSON.stringify(many(filler)));
          const { ctx, c } = await caseContext(mode);
          const { chat } = await during(() => runSouledCase(c, ctx));
          expect(chat).toHaveLength(1);
          return recallItems(chat[0]!.body);
        };

        const short = await recallOf('');
        expect(short).toHaveLength(8);
        for (const item of short) expect(item.text).toMatch(/My coffee order on day \d+ is an oat flat white\./);

        // Each person's side about 300 tokens: eight would be about 2,400, so the 2,000-token budget binds first.
        const long = await recallOf(` ${'The cafe on the corner steams the oat milk slowly and pours a careful rosetta. '.repeat(15)}`);
        expect(long.length).toBeGreaterThan(0);
        expect(long.length).toBeLessThan(8);
        expect(tokensOf(long.map((item) => `[${item.speaker}, ${item.when}] ${item.text}`).join('\n'))).toBeLessThanOrEqual(2000);
      },
      TIMEOUT,
    );
  }

  it('asks again a case whose cached answer was filed while its memory failed to write a side, and grades it again', async () => {
    await row('K3', '--driver', 'souled', '--souled-mode', 'legacy');
    // An answer and a grade cached by a run that scored a case on a haystack short of a side (before such a case
    // failed): marked here as such a run would have left them.
    const marked: string[] = [];
    for (const namespace of ['case-run', 'case-result']) {
      const root = path.join(dataDir, 'cache', namespace);
      for (const fan of await fs.readdir(root)) {
        for (const name of await fs.readdir(path.join(root, fan))) {
          const file = path.join(root, fan, name);
          const value = JSON.parse(await fs.readFile(file, 'utf8'));
          if (!value?.metadata?.ingest?.writes) continue;
          value.metadata.ingest.writes.failed = 1;
          await fs.writeFile(file, JSON.stringify(value));
          marked.push(`${namespace}/${name}`);
        }
      }
    }
    expect(marked.filter((m) => m.startsWith('case-run/'))).toHaveLength(2);
    expect(marked.filter((m) => m.startsWith('case-result/'))).toHaveLength(2);

    const again = await during(() => row('K3-again', '--driver', 'souled', '--souled-mode', 'legacy'));
    expect(again.chat).toHaveLength(2);
    for (const c of again.value.run.cases) {
      expect([c.answerFrom, c.gradeFrom]).toEqual(['fresh', 'fresh']);
      expect(c.metadata.ingest.writes.failed).toBe(0);
    }
  }, TIMEOUT);

  it('labels and keys each mode apart', () => {
    expect(driverLabel({ driver: 'souled', souledMode: 'legacy' })).toBe('souled-legacy');
    expect(driverLabel({ driver: 'souled', souledMode: 'gmi' })).toBe('souled-gmi');
    expect(driverLabel({ driver: 'souled', souledMode: 'gmi-memory' })).toBe('souled-gmi-memory');
    // Unset is the library's default, the GMI runtime with cognitive memory off.
    expect(driverLabel({ driver: 'souled' })).toBe('souled-gmi');
    expect(driverLabel({ driver: 'souled', souledMode: 'legacy', turnDates: 'off' })).toBe('souled-legacy-turn-dates-off');

    const key = { benchmarkId: 'longmemeval-s', benchmarkVersion: '1.0.0', caseId: 'c1', judgeModel: 'gpt-4o', judgeRubricVersion: '1' };
    const base = { reader: 'gpt-4o-mini', memoryMode: 'full-cognitive', replayMode: 'observe', driver: 'souled' } as RunConfig;
    const parts = (cfg: RunConfig) =>
      JSON.stringify(computeCaseRunKeyParts(resolveRunConfig(cfg) as Parameters<typeof computeCaseRunKeyParts>[0], key).runKeyParts);
    const keys = ['legacy', 'gmi', 'gmi-memory'].map((mode) => parts({ ...base, souledMode: mode } as RunConfig));
    expect(new Set(keys).size).toBe(3);
    expect(parts(base)).toBe(keys[1]);
    // The keyword modes embed nothing: the embedder named for the run neither splits nor joins their keys.
    for (const mode of ['legacy', 'gmi']) {
      expect(parts({ ...base, souledMode: mode, embedderModel: 'text-embedding-3-large' } as RunConfig)).toBe(
        parts({ ...base, souledMode: mode, embedderModel: 'text-embedding-3-small' } as RunConfig),
      );
    }
    // gmi-memory embeds with it: another embedder is another answer.
    expect(parts({ ...base, souledMode: 'gmi-memory', embedderModel: 'text-embedding-3-large' } as RunConfig)).not.toBe(
      parts({ ...base, souledMode: 'gmi-memory', embedderModel: 'text-embedding-3-small' } as RunConfig),
    );
    // No souled key is another driver's.
    expect(keys).not.toContain(parts({ ...base, driver: 'agent' } as RunConfig));
    expect(keys).not.toContain(parts({ ...base, driver: 'gmi', agentMemory: 'default' } as RunConfig));
  });

  it('refuses a memory mode, recall settings and the agent driver\'s controls under --driver souled, and --souled-mode elsewhere', async () => {
    for (const args of [
      ['--driver', 'souled', '--agent-memory', 'on'],
      ['--gmi-resend-memory'],
      ['--driver', 'gmi', '--gmi-resend-memory'],
      ['--driver', 'souled', '--souled-mode', 'gmi', '--gmi-resend-memory'],
      ['--driver', 'souled', '--souled-mode', 'legacy', '--gmi-resend-memory'],
      ['--driver', 'souled', '--souled-mode', 'gmi', '--budget', '600'],
      ['--driver', 'souled', '--souled-mode', 'legacy', '--store-recall-limit', '4'],
      ['--driver', 'agent', '--souled-mode', 'legacy'],
      ['--souled-mode', 'legacy'],
    ]) {
      process.exitCode = 0;
      await quietly(() => cli('--results-dir', path.join(resultsDir, 'refused'), ...args));
      expect(process.exitCode, args.join(' ')).toBe(2);
    }
    expect(existsSync(path.join(resultsDir, 'refused', 'runs'))).toBe(false);
    expect(stub.chat).toHaveLength(0);

    // Every --agent-memory value gets the souled driver's own reason, never a list of modes it then refuses too.
    for (const value of ['on', 'default']) {
      process.exitCode = 0;
      const errors = await quietly(() => cli('--results-dir', path.join(resultsDir, 'refused'), '--driver', 'souled', '--agent-memory', value));
      expect(process.exitCode, value).toBe(2);
      expect(errors, value).toMatch(/--agent-memory is not a setting of this driver/);
      expect(errors, value).not.toMatch(/is not a mode of this driver/);
    }
  });

  it('removes the case\'s workspace when the case ends, and when it fails', async () => {
    const ok = await caseContext('legacy');
    const answered = await runSouledCase(ok.c, ok.ctx);
    expect(answered.actualOutput).toBe('An oat flat white.');
    expect(await workspacesIn(ok.scratchDir)).toEqual([]);

    // A gmi-memory case: its workspace goes too, and the embedding of what it filed is booked under the driver's tag.
    await resetGmiDriver();
    const memoryCase = await caseContext('gmi-memory');
    const remembered = await runSouledCase(memoryCase.c, memoryCase.ctx);
    expect(remembered.metadata?.memoryRecall).not.toBeNull();
    expect(await workspacesIn(memoryCase.scratchDir)).toEqual([]);
    const embedded = memoryCase.ctx.costTracker.events.filter((e) => e.category === 'embedding');
    expect(embedded).toHaveLength(1);
    expect(embedded[0]!.tag).toBe(`${memoryCase.c.id}:souled-embedding-estimate`);
    expect(embedded[0]!.model).toBe('text-embedding-3-small');
    expect(embedded[0]!.tokensIn).toBeGreaterThan(0);
    // The keyword modes embed nothing and book no embedding.
    expect(ok.ctx.costTracker.events.filter((e) => e.category === 'embedding')).toEqual([]);

    // A provider that refuses the question: the case fails after its haystack was filed in the workspace.
    await resetGmiDriver();
    const refusing = await startOpenAiStub(() => 'unused', {
      error: () => ({ status: 400, code: 'invalid_request_error', message: 'the stub refuses every question' }),
    });
    try {
      process.env.OPENAI_BASE_URL = refusing.url;
      const failing = await caseContext('gmi');
      await expect(runSouledCase(failing.c, failing.ctx)).rejects.toThrow();
      expect(refusing.chat.length).toBeGreaterThan(0);
      expect(await workspacesIn(failing.scratchDir)).toEqual([]);
    } finally {
      await resetGmiDriver();
      await refusing.close();
    }
  }, TIMEOUT);

  it('reads a plain agent built in place of the soul as a setup fault, never as a souled answer', () => {
    // souledAgent builds a plain agent when the soul gives no workspace (an inline soul) or an optional one fails to
    // load: no memory store, no page tool, no soul framing.
    const plain = agent({ provider: 'openai', model: 'gpt-4o-mini', apiKey: 'stub', baseUrl: stub.url, fallbackProviders: [] });
    const fault = soulLoadFault(plain);
    expect(fault).toBeInstanceOf(SetupFaultError);
    expect(fault!.message).toMatch(/soul/);
    expect(soulLoadFault({ memory: {} })).toBeNull();
  });

  describe('a souled recall budget, layout and retrieval mode (--souled-mode gmi-memory)', () => {
    /**
     * One case whose person told the agent their coffee order on sixteen days, each side about 270 tokens: some
     * 4,300 tokens of matching memory, so a 2,000-token budget and a 400-token one each bind.
     */
    const BUDGET_CASES = [
      {
        question_id: 'soul-budget',
        question_type: 'single-session-user',
        question: 'What is my coffee order?',
        answer: 'oat flat white',
        question_date: '2026-04-18',
        answer_session_ids: ['b0'],
        haystack_sessions: Array.from({ length: 16 }, (_, i) => [
          {
            role: 'user',
            content: `My coffee order on day ${i + 1} is an oat flat white. ${Array.from(
              { length: 15 },
              (_, k) => `On visit ${i + 1}-${k + 1} the cafe on street ${k + 1} steamed the oat milk slowly and poured a careful rosetta.`,
            ).join(' ')}`,
          },
          { role: 'assistant', content: 'Noted.' },
        ]),
        haystack_dates: Array.from({ length: 16 }, (_, i) => `2026-04-${String(i + 1).padStart(2, '0')}`),
        haystack_session_ids: Array.from({ length: 16 }, (_, i) => `b${i}`),
      },
    ];
    const souledMemory = ['--driver', 'souled', '--souled-mode', 'gmi-memory', '--keep-prompts'];
    const budgetRow = (name: string, budget: number) =>
      during(() => row(name, ...souledMemory, '--budget', String(budget), '--gmi-memory-layout', 'split'));

    beforeEach(async () => {
      await fs.writeFile(path.join(dataDir, 'longmemeval', 'longmemeval_s.json'), JSON.stringify(BUDGET_CASES));
    });

    it(
      'through the CLI: the block goes as a message of its own before the question, within --budget, and a smaller budget sends a smaller block',
      async () => {
        const wide = await budgetRow('budget-2000', 2000);
        const run2000 = wide.value.run;
        expect(run2000.cases.map((c: { error?: string }) => c.error)).toEqual([undefined]);
        expect(run2000.config.gmiRecall).toEqual({ budgetTokens: 2000, layout: 'split' });
        expect(path.basename(wide.value.file)).toMatch(/--souled-gmi-memory-budget-2000-layout-split\.json$/);
        expect(wide.chat).toHaveLength(1);
        const request = wide.chat[0]!.body;
        // The split layout: the memory note is a user message of its own, right before the question's.
        const block = gmiMemoryBlockOf(request, 'split');
        expect(block, 'the split layout puts the memory note in a message of its own').not.toBeNull();
        expect(block).toContain('oat flat white');
        const messages = request.messages;
        expect(textOf(messages[messages.length - 1]!.content)).toContain('What is my coffee order?');
        expect(textOf(messages[messages.length - 1]!.content)).not.toContain('oat flat white');
        const wire2000 = run2000.cases[0].metadata.wireMemory;
        expect(wire2000.blocks).toBe(1);
        expect(wire2000.tokens).toBeGreaterThan(0);
        expect(wire2000.tokens, 'the block the request carried, in o200k tokens').toBeLessThanOrEqual(2000);
        expect(run2000.cases[0].metadata.gmiRecall).toEqual({ budgetTokens: 2000, layout: 'split' });

        // The value reaches the driver and the library honours it: the same command at 400 sends a smaller block.
        const narrow = await budgetRow('budget-400', 400);
        const run400 = narrow.value.run;
        expect(run400.cases.map((c: { error?: string }) => c.error)).toEqual([undefined]);
        expect(path.basename(narrow.value.file)).toMatch(/--souled-gmi-memory-budget-400-layout-split\.json$/);
        expect(narrow.chat).toHaveLength(1);
        // The narrow row sends a block of its own too: a release that sent none fails here rather than passing as a
        // block smaller than the wide row's.
        const narrowBlock = gmiMemoryBlockOf(narrow.chat[0]!.body, 'split');
        expect(narrowBlock, 'the 400-token row puts its memory note in a message of its own').not.toBeNull();
        const wire400 = run400.cases[0].metadata.wireMemory;
        expect(wire400.blocks).toBe(1);
        expect(wire400.tokens).toBeGreaterThan(0);
        expect(wire400.tokens, `400-token budget sent ${wire400.tokens} tokens; 2,000 sent ${wire2000.tokens}`).toBeLessThan(wire2000.tokens);
        expect(narrowBlock!.length).toBeLessThan(block!.length);
        expect(run400.cases[0].metadata.gmiRecall).toEqual({ budgetTokens: 400, layout: 'split' });
        // The library's own record of the block it assembled: the budget each row asked for reached it, and the block
        // was rendered within it (in the library's unit, about four characters a token).
        expect(run2000.cases[0].metadata.memoryRecall?.budget?.requested).toBe(2000);
        expect(run2000.cases[0].metadata.memoryRecall.budget.effective).toBeLessThanOrEqual(2000);
        expect(run400.cases[0].metadata.memoryRecall?.budget?.requested).toBe(400);
        expect(run400.cases[0].metadata.memoryRecall.budget.effective).toBeLessThanOrEqual(400);
      },
      TIMEOUT,
    );

    it(
      'through BenchmarkRunner.run(): the same settings pass both runner guards and send the block the CLI sent',
      async () => {
        const viaCli = await budgetRow('budget-cli', 2000);
        expect(viaCli.chat).toHaveLength(1);
        const cliBlock = gmiMemoryBlockOf(viaCli.chat[0]!.body, 'split');
        expect(cliBlock).not.toBeNull();

        // A data folder of its own, so the runner's case is asked again rather than read from the CLI run's cache.
        const runnerData = path.join(tmp, 'runner-data');
        await fs.mkdir(path.join(runnerData, 'longmemeval'), { recursive: true });
        await fs.writeFile(path.join(runnerData, 'longmemeval', 'longmemeval_s.json'), JSON.stringify(BUDGET_CASES));
        const judge = new LongMemEvalJudge({
          reader: new MockReader('gpt-4o').on(
            () => true,
            () => ({ text: 'yes', tokensIn: 0, tokensOut: 1, model: 'gpt-4o', latencyMs: 0 }),
          ),
        });
        const runner = new BenchmarkRunner({ dataDir: runnerData, resultsDir: path.join(resultsDir, 'runner'), judge });
        const viaRunner = await during(() =>
          runner.run(new LongMemEvalS({ reader: new MockReader('gpt-4o-mini'), variant: 's' }), {
            reader: 'gpt-4o-mini',
            memoryMode: 'full-cognitive',
            replayMode: 'observe',
            concurrency: 1,
            driver: 'souled',
            souledMode: 'gmi-memory',
            embedderModel: 'text-embedding-3-small',
            keepPrompts: true,
            gmiRecall: { budgetTokens: 2000, layout: 'split' },
          } as RunConfig),
        );
        expect(viaRunner.value.cases.map((c) => c.error)).toEqual([undefined]);
        expect(viaRunner.chat).toHaveLength(1);
        expect(gmiMemoryBlockOf(viaRunner.chat[0]!.body, 'split')).toBe(cliBlock);
        expect((viaRunner.value.cases[0]!.metadata as { wireMemory: { tokens: number } }).wireMemory.tokens).toBe(
          viaCli.value.run.cases[0].metadata.wireMemory.tokens,
        );
      },
      TIMEOUT,
    );

    it(
      '--recall hybrid reaches the soul\'s cognitive memory through CLI and BenchmarkRunner: exact-words runs over the soul\'s durable full-text index',
      async () => {
        const hybrid = await during(() => row('hybrid-cli', ...souledMemory, '--recall', 'hybrid'));
        const runHybrid = hybrid.value.run;
        expect(runHybrid.cases.map((c: { error?: string }) => c.error)).toEqual([undefined]);
        expect(runHybrid.config.gmiRecall).toEqual({ retrieval: 'hybrid' });
        expect(path.basename(hybrid.value.file)).toMatch(/--souled-gmi-memory-recall-hybrid\.json$/);
        expect(hybrid.chat).toHaveLength(1);
        expect(JSON.stringify(hybrid.chat[0]!.body.messages)).toContain('oat flat white');
        const recallRecord = runHybrid.cases[0].metadata.memoryRecall as {
          retrieval: string;
          lexicalBackend: string;
          legs: Array<{ leg: string; ran: boolean; candidates: number }>;
          candidates: Array<{ id: string; ranks?: { dense?: number; exact_words?: number; recency?: number } }>;
        };
        expect(runHybrid.cases[0].metadata.gmiRecall).toEqual({ retrieval: 'hybrid' });
        expect(recallRecord.retrieval).toBe('hybrid');
        expect(['fts5', 'fts4']).toContain(recallRecord.lexicalBackend);
        for (const leg of ['dense', 'exact_words', 'recency']) {
          expect(recallRecord.legs.find((l) => l.leg === leg), leg).toMatchObject({ ran: true });
        }
        const exactLeg = recallRecord.legs.find((l) => l.leg === 'exact_words');
        expect(exactLeg?.candidates).toBeGreaterThan(0);
        expect(recallRecord.candidates.some((c) => c.ranks?.exact_words !== undefined)).toBe(true);

        const runnerData = path.join(tmp, 'runner-hybrid-data');
        await fs.mkdir(path.join(runnerData, 'longmemeval'), { recursive: true });
        await fs.writeFile(path.join(runnerData, 'longmemeval', 'longmemeval_s.json'), JSON.stringify(BUDGET_CASES));
        const judge = new LongMemEvalJudge({
          reader: new MockReader('gpt-4o').on(
            () => true,
            () => ({ text: 'yes', tokensIn: 0, tokensOut: 1, model: 'gpt-4o', latencyMs: 0 }),
          ),
        });
        const runner = new BenchmarkRunner({ dataDir: runnerData, resultsDir: path.join(resultsDir, 'runner-hybrid'), judge });
        // Pass an inherited stateful prototype getter to confirm single-read materialization reaches execution and disk.
        let getterReads = 0;
        class InheritedHybridRecall {
          get retrieval(): 'hybrid' | 'dense' {
            getterReads += 1;
            return getterReads === 1 ? 'hybrid' : 'dense';
          }
        }
        const inherited = new InheritedHybridRecall();
        const viaRunner = await during(() =>
          runner.run(new LongMemEvalS({ reader: new MockReader('gpt-4o-mini'), variant: 's' }), {
            reader: 'gpt-4o-mini',
            memoryMode: 'full-cognitive',
            replayMode: 'observe',
            concurrency: 1,
            driver: 'souled',
            souledMode: 'gmi-memory',
            embedderModel: 'text-embedding-3-small',
            keepPrompts: true,
            gmiRecall: inherited as RunConfig['gmiRecall'],
          } as RunConfig),
        );
        expect(getterReads).toBe(1);
        expect(viaRunner.value.cases.map((c) => c.error)).toEqual([undefined]);
        expect(viaRunner.value.config.gmiRecall).toEqual({ retrieval: 'hybrid' });
        expect(viaRunner.chat).toHaveLength(1);
        const runnerRecall = (
          viaRunner.value.cases[0]!.metadata as {
            memoryRecall: {
              retrieval: string;
              lexicalBackend: string;
              legs: Array<{ leg: string; ran: boolean; candidates: number }>;
              candidates: Array<{ id: string; ranks?: { exact_words?: number } }>;
            };
          }
        ).memoryRecall;
        expect(runnerRecall.retrieval).toBe('hybrid');
        expect(['fts5', 'fts4']).toContain(runnerRecall.lexicalBackend);
        expect(runnerRecall.legs.find((l) => l.leg === 'exact_words')).toMatchObject({ ran: true });
        expect(runnerRecall.legs.find((l) => l.leg === 'exact_words')?.candidates).toBeGreaterThan(0);
        expect(runnerRecall.candidates.some((c) => c.ranks?.exact_words !== undefined)).toBe(true);
        const savedRunnerFiles = await fs.readdir(path.join(resultsDir, 'runner-hybrid', 'runs'));
        expect(savedRunnerFiles).toHaveLength(1);
        const savedRunnerRun = JSON.parse(
          await fs.readFile(path.join(resultsDir, 'runner-hybrid', 'runs', savedRunnerFiles[0]!), 'utf8'),
        );
        expect(savedRunnerRun.config.gmiRecall).toEqual({ retrieval: 'hybrid' });
      },
      TIMEOUT,
    );

    it(
      '--recall hybrid rescues a lexical-only turn via FTS when embeddings are orthogonal and dense/recency exclude it',
      async () => {
        const dim = 1536;
        const axis = (i: number) => {
          const v = new Array<number>(dim).fill(0);
          v[i] = 1;
          return v;
        };
        // File 35 filler sessions (70 traces > hybrid's dense overFetch cap of 60 and recency cap of 10), using dates
        // strictly in Aug/Sep 2025 days 10..29 (zero overlap with question_date '2026-04-05' tokens '2026','04','05').
        // Place the target after 25 earlier fillers (so dense top-20 fillers 100..109 have no 1-hop temporal graph
        // edge to it) with oldest timestamp '2025-07-10' (outside recency top-10) and orthogonal axis 1 (outside dense).
        const fillerBefore = 25;
        const fillerAfter = 10;
        const fillerSession = (idx: number) => [
          {
            role: 'user',
            content: `Filler session ${100 + idx}: routine weekly notes covering schedules, errands, weather, groceries, and travel logistics batch ${100 + idx}.`,
          },
          {
            role: 'assistant',
            content: `Noted routine weekly log ${100 + idx} covering schedules, errands, weather, groceries, and travel logistics.`,
          },
        ];
        // Safe dates with day in 10..29 (never '04' or '05') and months 08/09 in 2025 (never '2026').
        const fillerDates: string[] = [
          ...Array.from({ length: 20 }, (_, i) => `2025-08-${String(10 + i).padStart(2, '0')}`),
          ...Array.from({ length: 15 }, (_, i) => `2025-09-${String(10 + i).padStart(2, '0')}`),
        ];
        const targetSession = [
          { role: 'user', content: 'The HAMT optimization raised framerate by 20 percent in our latest profile.' },
          { role: 'assistant', content: 'Recorded the 20 percent HAMT framerate improvement.' },
        ];
        const lexicalCase = {
          question_id: 'lexical-rescue',
          question_type: 'single-session-user',
          question: 'Do you remember how much the HAMT optimization raised framerate?',
          answer: '20 percent',
          question_date: '2026-04-05',
          answer_session_ids: ['s-hamt'],
          haystack_sessions: [
            ...Array.from({ length: fillerBefore }, (_, i) => fillerSession(i)),
            targetSession,
            ...Array.from({ length: fillerAfter }, (_, i) => fillerSession(fillerBefore + i)),
          ],
          haystack_dates: [
            ...fillerDates.slice(0, fillerBefore),
            '2025-07-10',
            ...fillerDates.slice(fillerBefore, fillerBefore + fillerAfter),
          ],
          haystack_session_ids: [
            ...Array.from({ length: fillerBefore }, (_, i) => `s-fill-${100 + i}`),
            's-hamt',
            ...Array.from({ length: fillerAfter }, (_, i) => `s-fill-${100 + fillerBefore + i}`),
          ],
        };
        await fs.writeFile(path.join(dataDir, 'longmemeval', 'longmemeval_s.json'), JSON.stringify([lexicalCase]));
        await stub.close();
        stub = await startOpenAiStub(
          (chat) => (JSON.stringify(chat.body.messages).includes('20 percent') ? '20 percent.' : 'I do not know.'),
          {
            // Target memory sits on axis 1 (orthogonal to axis 0), while query + all 70 fillers share axis 0 (cosine 1.0).
            embed: (text) => (text.includes('20 percent') ? axis(1) : axis(0)),
          },
        );
        process.env.OPENAI_BASE_URL = stub.url;

        const dense = await during(() => row('lexical-dense', ...souledMemory, '--budget', '2000', '--recall', 'dense'));
        const hybrid = await during(() => row('lexical-hybrid', ...souledMemory, '--budget', '2000', '--recall', 'hybrid'));
        expect(dense.chat).toHaveLength(1);
        expect(hybrid.chat).toHaveLength(1);
        const denseSent = JSON.stringify(dense.chat[0]!.body.messages);
        const hybridSent = JSON.stringify(hybrid.chat[0]!.body.messages);
        expect(denseSent).not.toContain('20 percent');
        expect(hybridSent).toContain('20 percent');
        const hybridRecall = hybrid.value.run.cases[0].metadata.memoryRecall as {
          lexicalBackend: string;
          legs: Array<{ leg: string; ran: boolean; candidates: number }>;
          candidates: Array<{
            id: string;
            ranks?: { dense?: number; exact_words?: number; recency?: number };
            reserve?: boolean;
            outcome?: string;
          }>;
        };
        expect(['fts5', 'fts4']).toContain(hybridRecall.lexicalBackend);
        expect(hybridRecall.legs.find((l) => l.leg === 'exact_words')?.candidates).toBe(2);
        // Prove the rescued candidate came strictly from exact_words (absent from both dense and recency legs) and was included.
        const ftsOnly = hybridRecall.candidates.filter(
          (c) => c.ranks?.exact_words !== undefined && c.ranks?.dense === undefined && c.ranks?.recency === undefined,
        );
        expect(ftsOnly.length).toBeGreaterThan(0);
        expect(ftsOnly.some((c) => c.reserve === true && c.outcome === 'included')).toBe(true);
      },
      TIMEOUT,
    );

    it('refuses the budget, layout, retrieval mode and reranker under the keyword modes, and the store under souled, by name', async () => {
      for (const [args, named] of [
        [['--driver', 'souled', '--souled-mode', 'legacy', '--budget', '2000'], '--budget'],
        [['--driver', 'souled', '--souled-mode', 'gmi', '--budget', '2000'], '--budget'],
        [['--driver', 'souled', '--budget', '2000'], '--budget'],
        [['--driver', 'souled', '--souled-mode', 'legacy', '--gmi-memory-layout', 'split'], '--gmi-memory-layout'],
        [['--driver', 'souled', '--souled-mode', 'gmi', '--gmi-memory-layout', 'split'], '--gmi-memory-layout'],
        [['--driver', 'souled', '--souled-mode', 'legacy', '--recall', 'hybrid'], '--recall'],
        [['--driver', 'souled', '--souled-mode', 'gmi', '--recall', 'dense'], '--recall'],
        [['--driver', 'souled', '--recall', 'hybrid'], '--recall'],
        [['--driver', 'souled', '--souled-mode', 'legacy', '--rerank', 'none'], '--rerank'],
        [['--driver', 'souled', '--souled-mode', 'gmi', '--rerank', 'none'], '--rerank'],
        [['--driver', 'souled', '--souled-mode', 'legacy', '--rerank-max-candidates', '60'], '--rerank-max-candidates'],
        [['--driver', 'souled', '--souled-mode', 'gmi', '--rerank-timeout-ms', '10000'], '--rerank-timeout-ms'],
        [['--driver', 'souled', '--souled-mode', 'gmi-memory', '--rerank-max-candidates', '60'], '--rerank-max-candidates'],
        [['--driver', 'souled', '--souled-mode', 'gmi-memory', '--rerank', 'none', '--rerank-timeout-ms', '10000'], '--rerank-timeout-ms'],
        [['--driver', 'souled', '--souled-mode', 'gmi-memory', '--gmi-store', 'sqlite'], '--gmi-store'],
      ] as const) {
        process.exitCode = 0;
        const errors = await quietly(() => cli('--results-dir', path.join(resultsDir, 'refused'), ...args));
        expect(process.exitCode, args.join(' ')).toBe(2);
        expect(errors, args.join(' ')).toContain(named);
      }
      // A budget that is not a whole number written in digits is refused, never read by its numeric prefix (2e3 as 2).
      for (const value of ['2e3', '2.5', '08x', '0']) {
        process.exitCode = 0;
        await expect(
          cli('--results-dir', path.join(resultsDir, 'refused'), '--driver', 'souled', '--souled-mode', 'gmi-memory', '--budget', value),
        ).rejects.toThrow(`--budget must be a positive integer (>= 1), got '${value}'`);
      }
      process.exitCode = 0;
      await expect(
        cli('--results-dir', path.join(resultsDir, 'refused'), '--driver', 'souled', '--souled-mode', 'gmi-memory', '--recall', 'sparse'),
      ).rejects.toThrow("--recall must be 'dense' | 'hybrid', got 'sparse'");
      expect(existsSync(path.join(resultsDir, 'refused', 'runs'))).toBe(false);
      expect(stub.chat).toHaveLength(0);
      expect(stub.embeddingCalls).toBe(0);
    });

    it('refuses, in the runner, a souled gmiRecall holding anything but the budget, layout, retrieval mode and reranker, and any under the keyword modes', async () => {
      const judge = new LongMemEvalJudge({ reader: new MockReader('gpt-4o') });
      const runner = new BenchmarkRunner({ dataDir, resultsDir: path.join(resultsDir, 'runner-refused'), judge });
      const attempt = (config: Partial<RunConfig>) =>
        runner.run(new LongMemEvalS({ reader: new MockReader('gpt-4o-mini'), variant: 's' }), {
          reader: 'gpt-4o-mini',
          memoryMode: 'full-cognitive',
          replayMode: 'observe',
          concurrency: 1,
          driver: 'souled',
          embedderModel: 'text-embedding-3-small',
          ...config,
        } as RunConfig);
      await expect(attempt({ souledMode: 'gmi-memory', gmiRecall: { store: 'sqlite' } })).rejects.toThrow(/gmiRecall\.store/);
      await expect(attempt({ souledMode: 'gmi-memory', gmiRecall: { rerank: 'bogus' as unknown as 'none' } })).rejects.toThrow(/gmiRecall\.rerank/);
      const validRev = 'a'.repeat(40);
      for (const bad of [0, -5, 1.5, 2_147_483_648, '60']) {
        await expect(
          attempt({
            souledMode: 'gmi-memory',
            gmiRecall: { rerank: { kind: 'local', model: 'org/model', revision: validRev, maxCandidates: bad as number } },
          }),
          `maxCandidates=${String(bad)}`,
        ).rejects.toThrow(/gmiRecall\.rerank/);
        await expect(
          attempt({
            souledMode: 'gmi-memory',
            gmiRecall: { rerank: { kind: 'local', model: 'org/model', revision: validRev, timeoutMs: bad as number } },
          }),
          `timeoutMs=${String(bad)}`,
        ).rejects.toThrow(/gmiRecall\.rerank/);
      }
      await expect(attempt({ souledMode: 'legacy', gmiRecall: { rerank: 'none' } })).rejects.toThrow(/only --souled-mode gmi-memory/);
      await expect(attempt({ souledMode: 'legacy', gmiRecall: { budgetTokens: 2000 } })).rejects.toThrow(/only --souled-mode gmi-memory/);
      await expect(attempt({ souledMode: 'gmi', gmiRecall: { budgetTokens: 2000 } })).rejects.toThrow(/only --souled-mode gmi-memory/);
      await expect(attempt({ souledMode: 'legacy', gmiRecall: { layout: 'split' } })).rejects.toThrow(/--gmi-memory-layout/);
      await expect(attempt({ souledMode: 'legacy', gmiRecall: { retrieval: 'hybrid' } })).rejects.toThrow(/only --souled-mode gmi-memory/);
      await expect(attempt({ souledMode: 'gmi', gmiRecall: { retrieval: 'dense' } })).rejects.toThrow(/only --souled-mode gmi-memory/);
      // A budget or retrieval mode the CLI would refuse is refused by the runner too, before anything is sent.
      for (const budgetTokens of [0, -400, 2.5, Number.NaN, Number.POSITIVE_INFINITY, '2000']) {
        await expect(
          attempt({ souledMode: 'gmi-memory', gmiRecall: { budgetTokens } as unknown as RunConfig['gmiRecall'] }),
          String(budgetTokens),
        ).rejects.toThrow(/gmiRecall\.budgetTokens must be a positive integer/);
      }
      for (const retrieval of ['sparse', '', 123, null]) {
        await expect(
          attempt({ souledMode: 'gmi-memory', gmiRecall: { retrieval } as unknown as RunConfig['gmiRecall'] }),
          String(retrieval),
        ).rejects.toThrow(/gmiRecall\.retrieval must be 'dense' \| 'hybrid'/);
      }
      for (const badRecall of [null, 123, 1n, Symbol('bad'), true, 'hybrid', ['hybrid']]) {
        await expect(
          attempt({ souledMode: 'gmi-memory', gmiRecall: badRecall as unknown as RunConfig['gmiRecall'] }),
          String(badRecall),
        ).rejects.toThrow(/gmiRecall must be an object/);
      }
      // Own enumerable __proto__ key and symbol keys must not bypass allowlist validation.
      const protoPayload = JSON.parse('{"__proto__":{"layout":"split"},"retrieval":"hybrid"}');
      await expect(attempt({ souledMode: 'gmi-memory', gmiRecall: protoPayload })).rejects.toThrow(/gmiRecall\.__proto__/);
      await expect(
        attempt({ souledMode: 'gmi-memory', gmiRecall: { [Symbol('store')]: 'sqlite' } as unknown as RunConfig['gmiRecall'] }),
      ).rejects.toThrow(/gmiRecall\.Symbol\(store\)/);
      // Bogus layout rejected at preflight before scratch allocation.
      await expect(
        attempt({ souledMode: 'gmi-memory', gmiRecall: { layout: 'bogus' as unknown as 'split' } }),
      ).rejects.toThrow(/gmiRecall\.layout must be/);
      // Inherited/non-enumerable settings on the config itself remain enforced when gmiRecall is snapshotted.
      const inheritedResend = Object.assign(Object.create({ gmiResendMemory: true }), {
        reader: 'gpt-4o-mini',
        memoryMode: 'full-cognitive',
        replayMode: 'observe',
        concurrency: 1,
        driver: 'souled',
        souledMode: 'gmi',
        embedderModel: 'text-embedding-3-small',
        gmiRecall: {},
      }) as RunConfig;
      await expect(
        runner.run(new LongMemEvalS({ reader: new MockReader('gpt-4o-mini'), variant: 's' }), inheritedResend),
      ).rejects.toThrow(/--gmi-resend-memory/);
      // Inherited/non-enumerable getters exposing recall settings must not slip past validation under keyword modes.
      class InheritedRecall {
        get retrieval(): 'hybrid' {
          return 'hybrid';
        }
      }
      await expect(attempt({ souledMode: 'legacy', gmiRecall: new InheritedRecall() as RunConfig['gmiRecall'] })).rejects.toThrow(
        /only --souled-mode gmi-memory/,
      );
      await expect(attempt({ souledMode: 'gmi', gmiRecall: new InheritedRecall() as RunConfig['gmiRecall'] })).rejects.toThrow(
        /only --souled-mode gmi-memory/,
      );
      expect(stub.chat).toHaveLength(0);
      expect(existsSync(path.join(resultsDir, 'runner-refused', 'runs'))).toBe(false);
    });

    it('reads an outer gmiRecall getter once and drops an empty gmiRecall object on keyword souled modes', async () => {
      const judge = new LongMemEvalJudge({
        reader: new MockReader('gpt-4o').on(
          () => true,
          () => ({ text: 'yes', tokensIn: 0, tokensOut: 1, model: 'gpt-4o', latencyMs: 0 }),
        ),
      });
      const outDir = path.join(resultsDir, 'runner-empty-recall');
      const runner = new BenchmarkRunner({ dataDir, resultsDir: outDir, judge });
      let outerReads = 0;
      const cfg = {
        reader: 'gpt-4o-mini',
        memoryMode: 'full-cognitive',
        replayMode: 'observe',
        concurrency: 1,
        driver: 'souled',
        souledMode: 'gmi',
        embedderModel: 'text-embedding-3-small',
      } as RunConfig;
      Object.defineProperty(cfg, 'gmiRecall', {
        enumerable: true,
        configurable: true,
        get() {
          outerReads += 1;
          return outerReads === 1 ? {} : { retrieval: 'hybrid' };
        },
      });
      const res = await runner.run(new LongMemEvalS({ reader: new MockReader('gpt-4o-mini'), variant: 's' }), cfg);
      expect(outerReads).toBe(1);
      expect(res.cases.map((c) => c.error)).toEqual([undefined]);
      expect(res.config.gmiRecall).toBeUndefined();
      const files = await fs.readdir(path.join(outDir, 'runs'));
      expect(files).toHaveLength(1);
      const persisted = JSON.parse(await fs.readFile(path.join(outDir, 'runs', files[0]!), 'utf8'));
      expect(persisted.config.gmiRecall).toBeUndefined();
    }, TIMEOUT);

    it('hands the soul only the budget, layout, retrieval mode and reranker, and labels and keys each combination apart', () => {
      expect(
        souledRecallOf({ gmiRecall: { budgetTokens: 2000, layout: 'split', retrieval: 'hybrid', store: 'sqlite', rerank: 'none' } }),
      ).toEqual({
        budgetTokens: 2000,
        layout: 'split',
        retrieval: 'hybrid',
        rerank: 'none',
      });
      expect(souledRecallOf({})).toEqual({});

      expect(driverLabel({ driver: 'souled', souledMode: 'gmi-memory', gmiRecall: { budgetTokens: 2000, layout: 'split' } })).toBe(
        'souled-gmi-memory-budget-2000-layout-split',
      );
      expect(
        driverLabel({ driver: 'souled', souledMode: 'gmi-memory', gmiRecall: { budgetTokens: 2000, layout: 'split', retrieval: 'hybrid' } }),
      ).toBe('souled-gmi-memory-budget-2000-layout-split-recall-hybrid');
      expect(
        driverLabel({ driver: 'souled', souledMode: 'gmi-memory', gmiRecall: { budgetTokens: 2000, layout: 'split', retrieval: 'hybrid', rerank: 'none' } }),
      ).toBe('souled-gmi-memory-budget-2000-layout-split-recall-hybrid-rerank-none');

      // Slash vs underscore model IDs and same-prefix revisions get distinct digest-backed labels.
      const revA = 'a'.repeat(40);
      const revB = `${'a'.repeat(8)}${'b'.repeat(32)}`;
      const slashLabel = driverLabel({
        driver: 'souled',
        souledMode: 'gmi-memory',
        gmiRecall: { rerank: { kind: 'local', model: 'org/model', revision: revA } },
      });
      const underscoreLabel = driverLabel({
        driver: 'souled',
        souledMode: 'gmi-memory',
        gmiRecall: { rerank: { kind: 'local', model: 'org_model', revision: revA } },
      });
      const samePrefixRevLabel = driverLabel({
        driver: 'souled',
        souledMode: 'gmi-memory',
        gmiRecall: { rerank: { kind: 'local', model: 'org/model', revision: revB } },
      });
      expect(slashLabel).toContain('rerank-local-');
      expect(slashLabel).not.toBe(underscoreLabel);
      expect(slashLabel).not.toBe(samePrefixRevLabel);

      // Canonicalizes plain objects with different property insertion orders identically.
      const reordered = { revision: revA, model: 'org/model', kind: 'local' } as const;
      expect(JSON.stringify(souledRecallOf({ gmiRecall: { rerank: reordered } }))).toBe(
        JSON.stringify(souledRecallOf({ gmiRecall: { rerank: { kind: 'local', model: 'org/model', revision: revA } } })),
      );

      // canonicalGmiRerank preserves optional maxCandidates/timeoutMs in fixed order and omits them when unset.
      expect(canonicalGmiRerank('none')).toBe('none');
      const baseCanonical = canonicalGmiRerank({
        kind: 'local',
        model: 'org/model',
        revision: revA,
        maxCandidates: undefined,
        timeoutMs: undefined,
      });
      expect(baseCanonical).toEqual({ kind: 'local', model: 'org/model', revision: revA });
      expect(Object.keys(baseCanonical as object)).toEqual(['kind', 'model', 'revision']);
      const reorderedWindow = canonicalGmiRerank({
        timeoutMs: 10000,
        revision: revA,
        maxCandidates: 60,
        model: 'org/model',
        kind: 'local',
      });
      expect(reorderedWindow).toEqual({
        kind: 'local',
        model: 'org/model',
        revision: revA,
        maxCandidates: 60,
        timeoutMs: 10000,
      });
      expect(Object.keys(reorderedWindow as object)).toEqual(['kind', 'model', 'revision', 'maxCandidates', 'timeoutMs']);

      // Backwards-compatible digest when maxCandidates/timeoutMs are unset; distinct labels when either is set.
      const expectedLegacyDigest = createHash('sha256').update(`org/model@${revA}`).digest('hex').slice(0, 12);
      expect(slashLabel).toBe(`souled-gmi-memory-rerank-local-org-model-${expectedLegacyDigest}`);
      const c20Label = driverLabel({
        driver: 'souled',
        souledMode: 'gmi-memory',
        gmiRecall: { rerank: { kind: 'local', model: 'org/model', revision: revA, maxCandidates: 20 } },
      });
      const c60Label = driverLabel({
        driver: 'souled',
        souledMode: 'gmi-memory',
        gmiRecall: { rerank: { kind: 'local', model: 'org/model', revision: revA, maxCandidates: 60 } },
      });
      const t10kLabel = driverLabel({
        driver: 'souled',
        souledMode: 'gmi-memory',
        gmiRecall: { rerank: { kind: 'local', model: 'org/model', revision: revA, timeoutMs: 10000 } },
      });
      const c60t10kLabel = driverLabel({
        driver: 'souled',
        souledMode: 'gmi-memory',
        gmiRecall: { rerank: { kind: 'local', model: 'org/model', revision: revA, maxCandidates: 60, timeoutMs: 10000 } },
      });
      expect(new Set([slashLabel, c20Label, c60Label, t10kLabel, c60t10kLabel]).size).toBe(5);
      expect(driverLabel({ driver: 'souled', souledMode: 'gmi-memory', gmiRecall: { retrieval: 'hybrid' } })).toBe(
        'souled-gmi-memory-recall-hybrid',
      );
      expect(driverLabel({ driver: 'souled', souledMode: 'gmi-memory', gmiRecall: { budgetTokens: 400 } })).toBe('souled-gmi-memory-budget-400');
      expect(driverLabel({ driver: 'souled', souledMode: 'gmi-memory', gmiRecall: { layout: 'split' } })).toBe('souled-gmi-memory-layout-split');
      expect(driverLabel({ driver: 'souled', souledMode: 'gmi-memory' })).toBe('souled-gmi-memory');
      // A --driver gmi row keeps the label it always had.
      expect(driverLabel({ driver: 'gmi', gmiRecall: { budgetTokens: 2000, layout: 'split', retrieval: 'hybrid' } })).toBe('gmi');

      const key = { benchmarkId: 'longmemeval-s', benchmarkVersion: '1.0.0', caseId: 'c1', judgeModel: 'gpt-4o', judgeRubricVersion: '1' };
      const base = { reader: 'gpt-4o-mini', memoryMode: 'full-cognitive', replayMode: 'observe', driver: 'souled', souledMode: 'gmi-memory' } as RunConfig;
      const parts = (gmiRecall: RunConfig['gmiRecall']) =>
        computeCaseRunKeyParts(resolveRunConfig({ ...base, gmiRecall } as RunConfig) as Parameters<typeof computeCaseRunKeyParts>[0], key);
      const keys = [
        parts(undefined),
        parts({ retrieval: 'dense' }),
        parts({ retrieval: 'hybrid' }),
        parts({ budgetTokens: 2000 }),
        parts({ budgetTokens: 400 }),
        parts({ budgetTokens: 2000, layout: 'split' }),
        parts({ budgetTokens: 2000, layout: 'split', retrieval: 'hybrid' }),
      ];
      for (const which of ['runKeyParts', 'resultKeyParts'] as const) {
        expect(new Set(keys.map((k) => JSON.stringify(k[which]))).size).toBe(keys.length);
      }
      expect(JSON.stringify(parts(undefined).runKeyParts)).toContain('souled-driver/3');
      // The same settings in another order, or with an unset key, share the keys of the CLI's run.
      // Compared as the serialised keys, since an object comparison would pass whatever the order.
      const serialised = (gmiRecall: RunConfig['gmiRecall']) => JSON.stringify(parts(gmiRecall));
      for (const same of [
        { retrieval: 'hybrid', layout: 'split', budgetTokens: 2000 },
        { layout: 'split', budgetTokens: 2000, retrieval: 'hybrid', store: undefined },
      ]) {
        expect(serialised(same as RunConfig['gmiRecall'])).toBe(serialised({ budgetTokens: 2000, layout: 'split', retrieval: 'hybrid' }));
      }
      expect(serialised({ layout: 'split' })).not.toBe(serialised({ budgetTokens: 2000, layout: 'split' }));
      expect(serialised({ retrieval: 'hybrid' })).not.toBe(serialised(undefined));

      // Layer 1 (--graph-activation) and Layer 2 (--graphrag) labels, canonical souled recall, and distinct cache keys.
      expect(driverLabel({ driver: 'souled', souledMode: 'gmi-memory', gmiRecall: { graphActivation: true } })).toBe(
        'souled-gmi-memory-graph-act',
      );
      expect(
        driverLabel({
          driver: 'souled',
          souledMode: 'gmi-memory',
          gmiRecall: { retrieval: 'hybrid', graphActivation: true, graphRag: true },
        }),
      ).toBe('souled-gmi-memory-recall-hybrid-graph-act-graphrag');
      expect(driverLabel({ driver: 'gmi', gmiRecall: { graphActivation: true, graphRag: true } })).toBe(
        'gmi-graph-act-graphrag',
      );
      expect(souledRecallOf({ gmiRecall: { retrieval: 'hybrid', graphActivation: true, graphRag: true } })).toEqual({
        retrieval: 'hybrid',
        graphActivation: true,
        graphRag: true,
      });
      expect(souledRecallOf({ gmiRecall: { retrieval: 'hybrid', graphActivation: false, graphRag: false } })).toEqual({
        retrieval: 'hybrid',
      });
      const graphKeys = [
        serialised({ retrieval: 'hybrid' }),
        serialised({ retrieval: 'hybrid', graphActivation: true }),
        serialised({ retrieval: 'hybrid', graphRag: true }),
        serialised({ retrieval: 'hybrid', graphActivation: true, graphRag: true }),
      ];
      expect(new Set(graphKeys).size).toBe(graphKeys.length);

      // Rerank candidate window and timeout partition the cache key and canonicalize insertion order.
      const rerankWindowKeys = [
        serialised({ rerank: { kind: 'local', model: 'org/model', revision: revA } }),
        serialised({ rerank: { kind: 'local', model: 'org/model', revision: revA, maxCandidates: 20 } }),
        serialised({ rerank: { kind: 'local', model: 'org/model', revision: revA, maxCandidates: 60 } }),
        serialised({ rerank: { kind: 'local', model: 'org/model', revision: revA, timeoutMs: 10000 } }),
        serialised({ rerank: { kind: 'local', model: 'org/model', revision: revA, maxCandidates: 60, timeoutMs: 10000 } }),
      ];
      expect(new Set(rerankWindowKeys).size).toBe(rerankWindowKeys.length);
      expect(
        serialised({ rerank: { timeoutMs: 10000, maxCandidates: 60, revision: revA, model: 'org/model', kind: 'local' } }),
      ).toBe(
        serialised({ rerank: { kind: 'local', model: 'org/model', revision: revA, maxCandidates: 60, timeoutMs: 10000 } }),
      );
    });
  });
});
