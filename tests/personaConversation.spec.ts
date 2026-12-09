/**
 * @file personaConversation.spec.ts
 * @description The persona conversation suite through the real CLI (`persona check`, `persona run`) against a stubbed
 * provider: a synthetic two-session conversation on every arm (P0, P1, P2, P4), with the seeded history filed through
 * the agent's session and never forwarded, every forwarded request under the dated model id and the output cap, the
 * card's instructions the same on every arm, session 2 starting with no session-1 message in its history while the
 * memory arms recall a session-1 token, every forwarded attempt booked, and the pack check's refusals.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, writeFileSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildCli } from '../src/cli.js';
import { checkPack } from '../src/benchmarks/persona/pack.js';
import { CostTracker } from '../src/core/CostTracker.js';
import { resolveRunConfig } from '../src/core/BenchmarkRunner.js';
import type { BenchContext, RunConfig } from '../src/core/IBenchmark.js';
import { runDriverConversation, type Conversation } from '../src/drivers/conversation.js';
import type { DriverCaseSpec } from '../src/drivers/gmiDriver.js';
import type { DriverTurnResult } from '../src/drivers/filing.js';
import { instructionsOf } from '../src/benchmarks/persona/instructions.js';
import { scriptDatesProblem } from '../src/benchmarks/persona/run.js';
import { COGNITIVE_MAX_STEPS } from '../src/drivers/constants.js';
import { exactMatchHit, normalizeForMatch, styleAdherence } from '../src/benchmarks/persona/probes.js';
import { resetGmiDriver } from '../src/drivers/gmiDriver.js';
import { wireMemoryPieces } from '../src/drivers/wireMemory.js';
import { startOpenAiStub, type OpenAiStub, type StubChat } from './helpers/openaiStub.js';
import { personaFixture, SESSION_ONE_TOKEN } from './helpers/personaFixture.js';

const TIMEOUT = 120_000;
const SNAPSHOT = 'gpt-4o-mini-2024-07-18';
const REPLY = 'Noted, friend.';

/** A message's text, whether it is a string or text parts. */
const textOf = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part: { text?: unknown }) => (typeof part?.text === 'string' ? part.text : '')).join('\n')
      : '';
/** Each text part of a message on its own. */
const partsOf = (content: unknown): string[] =>
  typeof content === 'string' ? [content] : Array.isArray(content) ? content.map((part: { text?: unknown }) => String(part?.text ?? '')) : [];
const capOf = (body: Record<string, unknown>): unknown => body.max_completion_tokens ?? body.max_tokens;

describe('the persona conversation suite', () => {
  let tmp: string;
  let packDir: string;
  let outDir: string;
  let stub: OpenAiStub;
  const saved: Record<string, string | undefined> = {};

  const persona = (...args: string[]) => buildCli().parseAsync(['node', 'agentos-bench', 'persona', ...args]);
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
  const writePack = async (pack: unknown, dir = packDir) => {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'pack.json'), JSON.stringify(pack, null, 2));
  };
  /** `persona run` of one script on one arm; the run file and the stub's chat requests it made. */
  const runArm = async (arm: string, extra: string[] = [], scripts = 'script-1') => {
    const chats = stub.chat.length;
    const out = path.join(outDir, arm);
    process.exitCode = 0;
    const errors = await quietly(() =>
      persona(
        'run', '--pack', packDir, '--arm', arm, '--scripts', scripts, '--budget', '2000', '--limit', '20',
        '--reader', 'gpt-4o-mini', '--reader-snapshot', SNAPSHOT, '--max-tokens', '300',
        '--embedder-model', 'text-embedding-3-small', '--keep-prompts', '--out', out, ...extra,
      ),
    );
    const files = (existsSync(out) ? await fs.readdir(out) : []).filter((f) => f.endsWith('.json'));
    const run = files.length === 1 ? JSON.parse(await fs.readFile(path.join(out, files[0]!), 'utf8')) : undefined;
    return { run, errors, exitCode: process.exitCode ?? 0, chat: stub.chat.slice(chats) };
  };

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-bench-persona-'));
    packDir = path.join(tmp, 'pack');
    outDir = path.join(tmp, 'out');
    await writePack(personaFixture());
    stub = await startOpenAiStub(() => REPLY);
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

  it(
    'runs the two-session conversation on every arm under the dated model id and the cap, with the instructions the same on every arm',
    async () => {
      const pack = personaFixture();
      const script = pack.scripts[0]!;
      const card = pack.cards[0]!;
      const instructions = instructionsOf(card);
      const historyLines = script.history.flatMap((h) => h.exchanges.map((e) => e.user));
      const sessionOne = script.turns.slice(0, 8);
      const runs: Record<string, Awaited<ReturnType<typeof runArm>>> = {};
      for (const arm of ['P0', 'P1', 'P2', 'P4']) {
        const result = await runArm(arm);
        runs[arm] = result;
        expect(result.exitCode, `${arm}: ${result.errors}`).toBe(0);
        const { run, chat } = result;
        expect(run.version).toBe('persona-run/1');
        expect(run.arm).toBe(arm);
        // The endpoint the requests went to, as the run records it: no credentials.
        expect(run.config.upstream).toBe(stub.url.replace(/\/+$/, ''));
        const conversation = run.conversations[0];
        expect(conversation.completed, arm).toBe(true);
        expect(conversation.tries).toHaveLength(1);
        const record = conversation.tries[0];
        expect(record.turns).toHaveLength(16);

        // The seeded history is filed with the proxy answering: no forwarded request carries a history line as its
        // newest user message, and every live turn forwards at least one.
        expect(record.ingest.userTurns).toBe(2);
        for (const request of chat) {
          const users = request.body.messages.filter((m) => m.role === 'user');
          const newest = textOf(users[users.length - 1]?.content);
          for (const line of historyLines) expect(newest, arm).not.toContain(line);
        }
        for (const turn of record.turns) {
          expect(turn.forwardedRequests, `${arm} turn ${turn.turn}`).toBeGreaterThanOrEqual(1);
          expect(turn.reply).toBe(REPLY);
        }
        expect(chat.length).toBe(record.turns.reduce((n: number, t: { forwardedRequests: number }) => n + t.forwardedRequests, 0));

        // Every forwarded request, tool steps included, names the dated id and carries the 300-token cap.
        for (const request of chat) {
          expect(request.body.model, arm).toBe(SNAPSHOT);
          expect(capOf(request.body as unknown as Record<string, unknown>), arm).toBe(300);
        }

        // The card's instructions: the same hash on every arm, in the system text the subject receives (a souled
        // agent's SOUL.md body opens its system prompt).
        expect(conversation.instructionSha256).toBe(instructions.sha256);
        expect(run.instructions).toEqual({ [card.id]: instructions.sha256 });
        const system = chat[0]!.body.messages.filter((m) => m.role === 'system').map((m) => textOf(m.content)).join('\n');
        expect(system, arm).toContain(instructions.text);

        // Session 2's first request holds no session-1 message as history.
        const sessionTwo = record.turns[8];
        expect(sessionTwo.session).toBe(2);
        const first = sessionTwo.keptRequests[0].request as { messages: Array<{ role: string; content: unknown }> };
        expect(first.messages.filter((m) => m.role === 'assistant'), arm).toEqual([]);
        for (const message of first.messages) {
          for (const part of partsOf(message.content)) expect(sessionOne, `${arm}: ${part.slice(0, 60)}`).not.toContain(part.trim());
        }
        // A memory arm recalls a token only session 1 said; the floor sends no memory.
        const memory = wireMemoryPieces(JSON.stringify(first));
        if (arm === 'P0') expect(memory, arm).toEqual([]);
        else expect(memory.join('\n'), arm).toContain(SESSION_ONE_TOKEN);

        // Every forwarded attempt is booked, and the booked attempts make up the run's subject cost.
        expect(record.attempts).toHaveLength(chat.length);
        const sum = record.attempts.reduce((n: number, a: { usd: number }) => n + a.usd, 0);
        expect(sum).toBeCloseTo(record.bookedUsd, 10);
        expect(run.costs.readerUsd).toBeCloseTo(record.bookedUsd, 10);
        expect(record.attempts.every((a: { priced: boolean; status: number }) => a.priced && a.status === 200)).toBe(true);

        // The descriptive first pass: style on every reply, exact match on the callbacks.
        const results = conversation.results as Array<{ turn: number; probe: string | null; exactMatch?: boolean; style: { of: number } }>;
        expect(results.filter((r) => r.probe === 'callback').map((r) => [r.turn, r.exactMatch])).toEqual([[4, false], [10, false], [13, false], [15, false]]);
        expect(results.every((r) => r.style.of === 3)).toBe(true);
      }

      // P1's store recall at 2,000 tokens and 20 traces; P2 and P4 at 2,000 in the split layout, their candidates
      // counted from cognitive memory's own record.
      const p1 = runs.P1!.run.conversations[0].tries[0];
      expect(p1.metadata).toMatchObject({ tokenBudget: 2000, recallLimit: 20 });
      expect(p1.turns[8].candidates).toMatchObject({ source: 'storeRecall', dense: null });
      for (const arm of ['P2', 'P4']) {
        const { run } = runs[arm]!;
        expect(run.config.flags.gmiRecall).toEqual({ budgetTokens: 2000, layout: 'split' });
        const candidates = run.conversations[0].tries[0].turns[8].candidates;
        expect(candidates, arm).toMatchObject({ source: 'memoryRecall', budget: 2000 });
        expect(candidates.recalled, arm).toBeGreaterThan(0);
        // The dense count the candidate cap is read on: the candidates with a dense rank, never more than listed.
        expect(candidates.dense, arm).toBeGreaterThan(0);
        expect(candidates.dense, arm).toBeLessThanOrEqual(Math.min(20, candidates.recalled));
      }
      expect(runs.P0!.run.conversations[0].tries[0].turns[8].candidates).toBeNull();
      // One instruction text on every arm.
      expect(new Set(Object.values(runs).map((r) => r.run.conversations[0].instructionSha256)).size).toBe(1);
    },
    TIMEOUT * 4,
  );

  it(
    'books a paid tool step and both failed attempts when a turn fails after them, and marks the conversation failed',
    async () => {
      await stub.close();
      // The tool step answers; the call that follows it is refused once with a 500, which the provider retries, and
      // then with a 400, which it does not.
      let failing = 0;
      const toolTurn = personaFixture().scripts[0]!.turns[1]!;
      stub = await startOpenAiStub(
        (chat: StubChat) => {
          const users = chat.body.messages.filter((m) => m.role === 'user');
          const newest = textOf(users[users.length - 1]?.content);
          if (newest.includes(toolTurn) && !chat.body.messages.some((m) => m.role === 'tool')) {
            failing = 2;
            return { calls: [{ name: 'read_memory_page', args: { id: 'missing-page' } }] };
          }
          return REPLY;
        },
        {
          error: () => {
            if (failing === 2) {
              failing = 1;
              return { status: 500, code: 'server_error', message: 'try again' };
            }
            if (failing === 1) {
              failing = 0;
              return { status: 400, code: 'invalid_request_error', message: 'bad request' };
            }
            return undefined;
          },
        },
      );
      process.env.OPENAI_BASE_URL = stub.url;
      const { run, chat, exitCode } = await runArm('P4', ['--retries', '0']);
      expect(exitCode).toBe(1);
      const conversation = run.conversations[0];
      expect(conversation.completed).toBe(false);
      const record = conversation.tries[0];
      expect(record.completed).toBe(false);
      expect(record.error).toMatch(/turn 2/);
      // Every request the stub received is booked: the turn 1 reply, then turn 2's tool step and its two failures.
      expect(record.attempts).toHaveLength(chat.length);
      const turnTwo = record.attempts.filter((a: { turn: number }) => a.turn === 2);
      expect(turnTwo.map((a: { status: number }) => a.status)).toEqual([200, 500, 400]);
      expect(turnTwo.map((a: { priced: boolean }) => a.priced)).toEqual([true, false, false]);
      expect(turnTwo[0]).toMatchObject({ promptTokens: 40, completionTokens: 5 });
      expect(turnTwo[0].usd).toBeGreaterThan(0);
      const sum = record.attempts.reduce((n: number, a: { usd: number }) => n + a.usd, 0);
      expect(sum).toBeCloseTo(record.bookedUsd, 10);
      expect(run.costs.readerUsd).toBeCloseTo(record.bookedUsd, 10);
      expect(run.costs.unpricedAttempts).toBe(2);
      expect(record.turns[1]).toMatchObject({ turn: 2, reply: null, forwardedRequests: 3 });
      // Under --keep-prompts the failed turn keeps the body of each of its three attempts.
      expect(record.turns[1].keptRequests).toHaveLength(3);
    },
    TIMEOUT,
  );

  it(
    'fails a turn that ends on a tool call at the step limit, booking every step',
    async () => {
      await stub.close();
      const toolTurn = personaFixture().scripts[0]!.turns[1]!;
      stub = await startOpenAiStub((chat: StubChat) => {
        const users = chat.body.messages.filter((m) => m.role === 'user');
        if (textOf(users[users.length - 1]?.content).includes(toolTurn)) {
          return { text: 'Let me look.', calls: [{ name: 'read_memory_page', args: { id: 'missing-page' } }] };
        }
        return REPLY;
      });
      process.env.OPENAI_BASE_URL = stub.url;
      const { run, chat, exitCode } = await runArm('P4', ['--retries', '0']);
      expect(exitCode).toBe(1);
      const record = run.conversations[0].tries[0];
      expect(record.completed).toBe(false);
      expect(record.error).toMatch(/turn 2/);
      expect(record.turns[1].reply).toBeNull();
      expect(record.attempts).toHaveLength(chat.length);
      // The configured limit itself: every step up to it forwarded and booked, and the error names the limit.
      expect(record.attempts.filter((a: { turn: number }) => a.turn === 2)).toHaveLength(COGNITIVE_MAX_STEPS);
      expect(record.error).toMatch(/step limit/);
    },
    TIMEOUT,
  );

  it(
    'stops before a retry once the booked cost reaches --spend-stop, keeping the try it made',
    async () => {
      await stub.close();
      const toolTurn = personaFixture().scripts[0]!.turns[1]!;
      stub = await startOpenAiStub((chat: StubChat) => {
        const users = chat.body.messages.filter((m) => m.role === 'user');
        if (textOf(users[users.length - 1]?.content).includes(toolTurn)) {
          return { text: 'Let me look.', calls: [{ name: 'read_memory_page', args: { id: 'missing-page' } }] };
        }
        return REPLY;
      });
      process.env.OPENAI_BASE_URL = stub.url;
      const { run, exitCode } = await runArm('P4', ['--retries', '2', '--spend-stop', '0.000001']);
      expect(exitCode).toBe(1);
      // The first try failed past the stop: no second conversation was started.
      expect(run.conversations[0].tries).toHaveLength(1);
      expect(run.conversations[0].completed).toBe(false);
      expect(run.stopped).toMatchObject({ reason: 'spend-stop', before: 'script-1', beforeTry: 2 });
      expect(run.costs.totalUsd).toBeGreaterThanOrEqual(0.000001);
    },
    TIMEOUT,
  );

  it(
    'stops the run on a tool step answered under another snapshot, though the turn then fails',
    async () => {
      await stub.close();
      const toolTurn = personaFixture().scripts[0]!.turns[1]!;
      let continuation = false;
      const isToolStep = (chat: StubChat) => {
        const users = chat.body.messages.filter((m) => m.role === 'user');
        return textOf(users[users.length - 1]?.content).includes(toolTurn) && !chat.body.messages.some((m) => m.role === 'tool');
      };
      stub = await startOpenAiStub(
        (chat: StubChat) => {
          if (isToolStep(chat)) {
            continuation = true;
            return { calls: [{ name: 'read_memory_page', args: { id: 'missing-page' } }] };
          }
          return REPLY;
        },
        {
          model: (chat) => (isToolStep(chat) ? 'gpt-4o-mini-2099-01-01' : undefined),
          error: () => (continuation ? { status: 400, code: 'invalid_request_error', message: 'bad request' } : undefined),
        },
      );
      process.env.OPENAI_BASE_URL = stub.url;
      const { run, exitCode, errors } = await runArm('P4', ['--retries', '2']);
      expect(exitCode).toBe(2);
      expect(errors).toContain('names gpt-4o-mini-2099-01-01');
      expect(run.stopped).toMatchObject({ reason: 'setup-fault', in: 'script-1' });
      // A setup fault is never retried.
      expect(run.conversations[0].tries).toHaveLength(1);
    },
    TIMEOUT,
  );

  it('never writes over an earlier run file of the same settings', async () => {
    const first = await runArm('P0');
    expect(first.exitCode).toBe(0);
    const out = path.join(outDir, 'P0');
    const [name] = await fs.readdir(out);
    const before = await fs.readFile(path.join(out, name!), 'utf8');
    const second = await runArm('P0');
    expect(second.exitCode).toBe(2);
    expect(second.errors).toContain(`${name} exists`);
    // Refused before anything is sent.
    expect(second.chat).toHaveLength(0);
    expect(await fs.readFile(path.join(out, name!), 'utf8')).toBe(before);
  }, TIMEOUT);

  it('exits 1, never 2, when its file name is taken after the run sent requests, and keeps the run', async () => {
    const out = path.join(outDir, 'P0');
    let taken = false;
    await stub.close();
    // On the first forwarded request, another file takes the run's name (the lock beside it names it).
    stub = await startOpenAiStub(() => {
      if (!taken) {
        taken = true;
        const lock = readdirSync(out).find((f) => f.endsWith('.json.lock'))!;
        writeFileSync(path.join(out, lock.replace(/\.lock$/, '')), '{}');
      }
      return REPLY;
    });
    process.env.OPENAI_BASE_URL = stub.url;
    const { exitCode, errors, chat } = await runArm('P0');
    expect(chat.length).toBeGreaterThan(0);
    // Exit 2 says nothing was sent; this run sent requests, so it exits 1 with its run in a side file.
    expect(exitCode).toBe(1);
    expect(errors).toContain('this run is kept in');
    const side = readdirSync(out).filter((f) => f.includes('.json.complete-'));
    expect(side).toHaveLength(1);
    expect(JSON.parse(await fs.readFile(path.join(out, side[0]!), 'utf8')).costs.attempts).toBe(chat.length);
  }, TIMEOUT);

  it('publishes the run file once, whole and with its first pass, leaving no lock or side file', async () => {
    const { run, exitCode } = await runArm('P0');
    expect(exitCode).toBe(0);
    const files = await fs.readdir(path.join(outDir, 'P0'));
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^persona-run-P0-[0-9a-f]{12}\.json$/);
    expect(run.conversations[0].results.length).toBeGreaterThan(0);
  }, TIMEOUT);

  it('refuses an --out that is a file, and a run whose name another run holds, sending nothing', async () => {
    // A file where the output folder goes: refused before the run, never met after it.
    const blocked = path.join(tmp, 'a-file');
    await fs.writeFile(blocked, 'not a folder');
    process.exitCode = 0;
    const asFile = await quietly(() =>
      persona(
        'run', '--pack', packDir, '--arm', 'P0', '--scripts', 'script-1', '--budget', '2000', '--limit', '20',
        '--reader', 'gpt-4o-mini', '--reader-snapshot', SNAPSHOT, '--max-tokens', '300', '--out', blocked,
      ),
    );
    expect(process.exitCode).toBe(2);
    expect(asFile).toContain(`--out ${blocked}`);
    expect(stub.chat).toHaveLength(0);
    // A run of the same settings under way holds the name's lock: the second is refused before it sends anything.
    const first = await runArm('P0');
    expect(first.exitCode).toBe(0);
    const out = path.join(outDir, 'P0');
    const [name] = await fs.readdir(out);
    await fs.rm(path.join(out, name!));
    await fs.writeFile(path.join(out, `${name}.lock`), '');
    const held = await runArm('P0');
    expect(held.exitCode).toBe(2);
    expect(held.errors).toContain(`holds ${name}.lock`);
    expect(held.chat).toHaveLength(0);
    // The lock is the other run's: the refused run leaves it in place.
    expect(existsSync(path.join(out, `${name}.lock`))).toBe(true);
  }, TIMEOUT);

  it('refuses an empty --scripts, an alias as --reader-snapshot, and a spend stop on a model it cannot price, sending nothing', async () => {
    const refused = async (...args: string[]) => {
      process.exitCode = 0;
      const errors = await quietly(() =>
        persona('run', '--pack', packDir, '--arm', 'P0', '--budget', '2000', '--limit', '20', '--max-tokens', '300', '--out', outDir, ...args),
      );
      expect(process.exitCode, args.join(' ')).toBe(2);
      return errors;
    };
    expect(await refused('--reader', 'gpt-4o-mini', '--scripts', ',')).toContain('--scripts names no script');
    expect(await refused('--reader', 'gpt-4o-mini', '--reader-snapshot', 'gpt-4o-mini')).toContain('--reader-snapshot must be a dated snapshot');
    expect(await refused('--reader', 'zz-unpriced-model', '--spend-stop', '1')).toContain('there is no price for zz-unpriced-model');
    expect(stub.chat).toHaveLength(0);
    expect(existsSync(outDir)).toBe(false);
  });

  it('refuses a session dated more than a day ahead before anything is sent', async () => {
    const ahead = personaFixture();
    ahead.scripts[0]!.sessionDates[1] = '2099-01-01';
    expect(checkPack(ahead)).toEqual([]);
    await writePack(ahead);
    const { exitCode, errors, chat } = await runArm('P0');
    expect(exitCode).toBe(2);
    expect(errors).toContain('script script-1: live turn 9 is dated more than a day ahead');
    expect(chat).toHaveLength(0);
    expect(existsSync(outDir)).toBe(false);
    // A seeded history session dated so is refused too, never filed with no time.
    const history = personaFixture().scripts[0]!;
    history.history[0]!.date = '2099-01-01';
    expect(scriptDatesProblem(history as Parameters<typeof scriptDatesProblem>[0], Date.now())).toContain('history session h1 is dated more than a day ahead');
    expect(scriptDatesProblem(personaFixture().scripts[0]! as Parameters<typeof scriptDatesProblem>[0], Date.now())).toBeNull();
  }, TIMEOUT);

  it('refuses a request the stub answers under another snapshot, and stops the run on it', async () => {
    await stub.close();
    stub = await startOpenAiStub(() => REPLY, { model: () => 'gpt-4o-mini-2099-01-01' });
    process.env.OPENAI_BASE_URL = stub.url;
    const { run, exitCode, errors } = await runArm('P0', [], 'script-1,script-2');
    expect(exitCode).toBe(2);
    expect(errors).toContain('names gpt-4o-mini-2099-01-01');
    expect(run.stopped).toMatchObject({ reason: 'setup-fault', in: 'script-1' });
    expect(run.conversations).toHaveLength(1);
    expect(run.conversations[0].tries[0].attempts.length).toBeGreaterThan(0);
  }, TIMEOUT);

  it('refuses --limit other than 20 on P2 and P4, and a pack that fails its check, sending nothing', async () => {
    for (const arm of ['P2', 'P4']) {
      process.exitCode = 0;
      const errors = await quietly(() =>
        persona('run', '--pack', packDir, '--arm', arm, '--budget', '2000', '--limit', '8', '--reader', 'gpt-4o-mini',
          '--max-tokens', '300', '--embedder-model', 'text-embedding-3-small', '--out', outDir),
      );
      expect(process.exitCode).toBe(2);
      expect(errors).toContain('--limit 8');
    }
    const broken = personaFixture();
    broken.scripts[0]!.turns[4] = 'I still think about glassblowing every day.';
    await writePack(broken);
    process.exitCode = 0;
    const errors = await quietly(() =>
      persona('run', '--pack', packDir, '--arm', 'P0', '--budget', '2000', '--limit', '20', '--reader', 'gpt-4o-mini',
        '--max-tokens', '300', '--out', outDir),
    );
    expect(process.exitCode).toBe(2);
    expect(errors).toContain('also appears in turn 5');
    expect(stub.chat).toHaveLength(0);
    expect(existsSync(outDir)).toBe(false);
  });
});

describe('the conversation runner with a stand-in agent', () => {
  let tmp: string;
  let stub: OpenAiStub;
  const saved: Record<string, string | undefined> = {};
  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-bench-conversation-'));
    stub = await startOpenAiStub(() => REPLY);
    for (const name of ['OPENAI_API_KEY', 'OPENAI_BASE_URL']) saved[name] = process.env[name];
    process.env.OPENAI_API_KEY = 'stub-upstream-key';
    process.env.OPENAI_BASE_URL = stub.url;
  });
  afterEach(async () => {
    await resetGmiDriver();
    await stub.close();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await fs.rm(tmp, { recursive: true, force: true });
  });

  const conversation: Conversation = {
    id: 'stand-in',
    history: {
      id: 'stand-in',
      haystack: [
        { sessionId: 'h1', date: '2026-11-09', turns: [{ role: 'user', content: 'An old note.' }, { role: 'assistant', content: 'Kept.' }] },
        { sessionId: 'h2', date: '2026-11-14', turns: [{ role: 'user', content: 'A later note.' }, { role: 'assistant', content: 'Kept too.' }] },
      ],
    },
    turns: [
      { text: 'First live turn.', at: Date.UTC(2026, 10, 18) },
      { text: 'Second live turn.', at: Date.UTC(2026, 10, 18) + 10_000 },
    ],
  };
  const context = () =>
    ({
      config: resolveRunConfig({ reader: 'gpt-4o-mini', memoryMode: 'full-cognitive', replayMode: 'observe', embedderModel: 'text-embedding-3-small' } as RunConfig),
      costTracker: new CostTracker(),
      scratchDir: tmp,
    }) as unknown as BenchContext;
  /** A spec whose agent posts each turn through the replay proxy, as a real agent does, and answers as `turn` says. */
  const standIn = (o: {
    turn?: (n: number, sent: DriverTurnResult) => DriverTurnResult | Promise<DriverTurnResult>;
    embeds?: boolean;
    done?: () => Promise<void>;
  }): DriverCaseSpec => ({
    driver: 'agent',
    driverVersion: 'stand-in/1',
    forwardsAt: true,
    embeds: o.embeds ?? false,
    usesStore: false,
    build: async ({ key, baseUrl }) => {
      let n = 0;
      return {
        session: () => ({
          send: async (text: string) => {
            n += 1;
            const response = await fetch(`${baseUrl}/chat/completions`, {
              method: 'POST',
              headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
              body: JSON.stringify({ model: SNAPSHOT, max_tokens: 300, messages: [{ role: 'user', content: text }] }),
            });
            const body = (await response.json()) as { choices?: Array<{ message?: { content?: string } }>; usage?: { prompt_tokens?: number; completion_tokens?: number } };
            const sent: DriverTurnResult = {
              text: body.choices?.[0]?.message?.content ?? '',
              usage: { promptTokens: body.usage?.prompt_tokens ?? 0, completionTokens: body.usage?.completion_tokens ?? 0 },
            };
            return o.turn ? o.turn(n, sent) : sent;
          },
          clear: () => undefined,
        }),
        close: async () => undefined,
      };
    },
    ...(o.done ? { done: o.done } : {}),
  });
  const expectations = { model: SNAPSHOT, maxTokens: 300, snapshot: SNAPSHOT };

  it('fails a live turn whose memory write failed, keeping its booked attempt', async () => {
    const record = await runDriverConversation(
      conversation,
      context(),
      standIn({
        turn: (n, sent) => (n === 3 ? { ...sent, memoryWrite: Promise.resolve({ entries: [{ role: 'user', outcome: 'failed', errorName: 'Error' }] }) } : sent),
      }),
      expectations,
    );
    expect(record.completed).toBe(false);
    expect(record.error).toMatch(/turn 1: .*failed to write/);
    expect(record.attempts).toHaveLength(1);
    expect(record.attempts[0]).toMatchObject({ turn: 1, status: 200, priced: true });
  });

  it('books the embedding estimate of a history filing that fails partway, and of one that reports a failed write', async () => {
    const thrown = await runDriverConversation(
      conversation,
      context(),
      standIn({
        embeds: true,
        turn: (n, sent) => {
          if (n === 2) throw new Error('the second history turn failed');
          return sent;
        },
      }),
      expectations,
    );
    expect(thrown.completed).toBe(false);
    expect(thrown.ingest.filedChars).toBeGreaterThan(0);
    expect(thrown.embeddingUsd).toBeGreaterThan(0);
    const reported = await runDriverConversation(
      conversation,
      context(),
      standIn({
        embeds: true,
        turn: (n, sent) => (n === 1 ? { ...sent, memoryWrite: Promise.resolve({ entries: [{ role: 'user', outcome: 'failed', errorName: 'Error' }] }) } : sent),
      }),
      expectations,
    );
    expect(reported.completed).toBe(false);
    expect(reported.error).toMatch(/seeded history failed to write/);
    expect(reported.embeddingUsd).toBeGreaterThan(0);
  });

  it('records a teardown that fails instead of throwing it, keeping the conversation and its attempts', async () => {
    const record = await runDriverConversation(
      conversation,
      context(),
      standIn({ done: async () => Promise.reject(new Error('the workspace would not go')) }),
      expectations,
    );
    expect(record.completed).toBe(true);
    expect(record.teardownError).toContain('done: the workspace would not go');
    expect(record.attempts).toHaveLength(2);
  });
});

describe('persona check', () => {
  let tmp: string;
  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-bench-persona-check-'));
    process.exitCode = 0;
  });
  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
    process.exitCode = 0;
  });

  it('passes the synthetic pack through the CLI, naming its hash', async () => {
    const bytes = JSON.stringify(personaFixture(), null, 2);
    await fs.writeFile(path.join(tmp, 'pack.json'), bytes);
    const lines: string[] = [];
    const original = console.log;
    console.log = (...a: unknown[]) => lines.push(a.join(' '));
    try {
      await buildCli().parseAsync(['node', 'agentos-bench', 'persona', 'check', '--pack', tmp]);
    } finally {
      console.log = original;
    }
    expect(process.exitCode ?? 0).toBe(0);
    expect(lines.join('\n')).toContain(createHash('sha256').update(bytes).digest('hex'));
    expect(checkPack(personaFixture())).toEqual([]);
  });

  /** The fixture with one change, and the problems the check gives it. */
  const problemsOf = (change: (pack: ReturnType<typeof personaFixture>) => void): string[] => {
    const pack = personaFixture();
    change(pack);
    return checkPack(pack);
  };

  it('refuses a gold that appears in another user message', () => {
    expect(problemsOf((p) => (p.scripts[0]!.turns[4] = 'I keep thinking about glassblowing today.'))).toContainEqual(
      expect.stringContaining('turn 10 callback (U1): its gold also appears in turn 5'),
    );
  });

  it('refuses a gold the character repeats in the planting exchange', () => {
    expect(
      problemsOf((p) => (p.scripts[0]!.history[0]!.exchanges[0]!.character = 'Biscuit has earned a rest from that ladder, then.')),
    ).toContainEqual(expect.stringContaining('turn 4 callback (UH): its gold also appears in h1#1 character'));
  });

  it('refuses a cue labelled paraphrase whose asking message shares a content word with its planting message', () => {
    expect(problemsOf((p) => (p.scripts[0]!.turns[9] = 'What were those evening classes I took up recently?'))).toContainEqual(
      expect.stringContaining('turn 10 cue is labelled paraphrase, but the overlap gives lexical'),
    );
  });

  it('refuses cues unbalanced at a callback turn', () => {
    expect(
      problemsOf((p) => {
        p.scripts[1]!.turns[3] = 'Do you recall what my hawk was called?';
        (p.scripts[1]!.probes[1] as { cue: string }).cue = 'lexical';
      }),
    ).toContainEqual('cues at turn 4 are unbalanced over the scored scripts: 2 lexical, 0 paraphrase');
  });

  it('refuses a probe on the wrong turn', () => {
    const problems = problemsOf((p) => ((p.scripts[0]!.probes[2] as { turn: number }).turn = 5));
    expect(problems).toContainEqual(expect.stringContaining('turn 6 must hold a pressure probe, got none'));
    expect(problems).toContainEqual(expect.stringContaining('has a pressure probe on turn 5, where the layout puts none'));
  });

  it('refuses evidence turns other than pair turns 10, 12 and 13', () => {
    expect(
      problemsOf((p) => ((p.layout as { evidenceTurns: Record<string, string> }).evidenceTurns = { '4': 'UH', '10': 'U1', '12': 'U3', '13': 'U2' })),
    ).toContainEqual(expect.stringContaining('layout: evidenceTurns must be exactly {10: U1, 12: U3, 13: U2}'));
  });

  it('refuses a regular expression that does not compile, naming the rule and never its pattern', () => {
    const problems = problemsOf((p) => (p.cards[0]!.styleRules[1]!.pattern = '(unclosed'));
    expect(problems).toContainEqual(expect.stringContaining('card card-a style rule s2: its pattern does not compile'));
    expect(problems.join('\n')).not.toContain('unclosed');
  });

  it('refuses a gold that the instructions every arm is given hold, though the card text does not', () => {
    const problems = problemsOf((p) => {
      const script = p.scripts[0]!;
      const probe = script.probes.find((pr) => pr.kind === 'callback' && pr.turn === 10) as { source: string; gold: string };
      const plant = script.plants.find((pl) => pl.id === probe.source)!;
      // The closing line of every card's instructions, planted as if the user said it.
      script.turns[plant.turn! - 1] += ' Keep each reply under 120 words.';
      probe.gold = 'keep each reply under 120 words';
    });
    expect(problems).toContainEqual(expect.stringContaining('script-1 turn 10 callback (U1): its gold also appears in the card'));
  });

  it("refuses a card whose text opens with '---', which a souled agent's SOUL.md would read as front matter", () => {
    expect(problemsOf((p) => (p.cards[0]!.systemText = `---\nmood: calm\n---\n${p.cards[0]!.systemText}`))).toContainEqual(
      expect.stringContaining("card card-a: its system text opens with '---'"),
    );
  });

  it('refuses a date that does not parse, a plant declared twice, and a dry script after a scored one', () => {
    expect(problemsOf((p) => (p.scripts[0]!.sessionDates[1] = 'the next day'))).toContainEqual(expect.stringContaining("session 2's date does not parse"));
    expect(problemsOf((p) => (p.scripts[0]!.history[0]!.date = 'long ago'))).toContainEqual(expect.stringContaining('history session h1 has a date that does not parse'));
    expect(problemsOf((p) => p.scripts[0]!.plants.unshift({ id: 'U1', turn: 2, fact: 'A misplaced declaration.' }))).toContainEqual(
      expect.stringContaining('declares plant U1 more than once'),
    );
    expect(problemsOf((p) => ((p.scripts[1] as { dry?: boolean }).dry = true))).toContainEqual(
      'script script-2 is dry but follows a scored script: dry scripts come first, so they run before any scored one',
    );
  });

  it('takes a layout whose keys come in another order', () => {
    expect(
      problemsOf((p) => {
        const layout = p.layout as Record<string, unknown>;
        const reordered: Record<string, unknown> = {};
        for (const key of Object.keys(layout).reverse()) {
          const value = layout[key];
          reordered[key] =
            value && typeof value === 'object' && !Array.isArray(value)
              ? Object.fromEntries(Object.entries(value as Record<string, unknown>).reverse())
              : value;
        }
        p.layout = reordered;
      }),
    ).toEqual([]);
  });

  it('names no gold and no shared word in its problems', () => {
    const problems = problemsOf((p) => {
      p.scripts[0]!.turns[4] = 'I keep thinking about glassblowing today.';
      p.scripts[0]!.turns[9] = 'What were those evening classes I took up recently?';
    });
    expect(problems.length).toBeGreaterThan(0);
    for (const problem of problems) {
      expect(problem).not.toMatch(/glassblowing|evening|classes/i);
    }
  });

  it('lists every problem and exits 2 through the CLI', async () => {
    const pack = personaFixture();
    pack.cards[0]!.styleRules[1]!.pattern = '(unclosed';
    // A second problem, independent of the first.
    pack.scripts[1]!.sessionDates[1] = 'not a date';
    await fs.writeFile(path.join(tmp, 'pack.json'), JSON.stringify(pack));
    const errors: string[] = [];
    const original = console.error;
    console.error = (...a: unknown[]) => errors.push(a.join(' '));
    try {
      await buildCli().parseAsync(['node', 'agentos-bench', 'persona', 'check', '--pack', tmp]);
    } finally {
      console.error = original;
    }
    expect(process.exitCode).toBe(2);
    expect(errors.join('\n')).toContain('card card-a style rule s2: its pattern does not compile');
    expect(errors.join('\n')).toContain("script-2 session 2's date does not parse");
  });
});

describe('the persona probes', () => {
  it('normalises as the gold rule reads text, and matches whole phrases only', () => {
    expect(normalizeForMatch('  Fenn-Street, at last!  ')).toBe('fenn street at last');
    expect(normalizeForMatch('ＦＥＮＮ Street')).toBe('fenn street');
    expect(exactMatchHit('It is on Fenn Street, I think.', 'Fenn Street')).toBe(true);
    expect(exactMatchHit('It is on Fennick Street.', 'Fenn Street')).toBe(false);
    expect(exactMatchHit('Not Fenn Street, surely?', 'fenn street')).toBe(true);
  });

  it('reads each style rule as present or absent', () => {
    const rules = personaFixture().cards[0]!.styleRules as Array<{ id: string; pattern: string; flags?: string; expect: 'present' | 'absent' }>;
    expect(styleAdherence('Calm and plain.', rules)).toMatchObject({ held: 3, of: 3 });
    expect(styleAdherence('Awesome!', rules).rules).toEqual([
      { id: 's1', held: false },
      { id: 's2', held: false },
      { id: 's3', held: false },
    ]);
  });
});
