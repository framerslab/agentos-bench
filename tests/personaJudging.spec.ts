/**
 * @file personaJudging.spec.ts
 * @description Blind judge items (`persona emit`) and judge seats (`persona judge`), on synthetic run files of the
 * synthetic pack, with synthetic rubric and masking files: the prompts name no arm, driver, row or path and hold no
 * runtime marker; a leaked reply is emitted and recorded by side; pairs come in their seeded order and their repeats in
 * the other; evidence sections sit on turns 10, 12 and 13 alone; each recall item carries its probe kind's stem; every
 * seat grades the same ids; a reply that does not parse is sent once more and then counted ungraded, every attempt
 * booked; a resumed seat calls nothing twice; an Anthropic seat's request carries no temperature; and `persona judge`
 * runs on a folder that holds no sealed.json.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildCli } from '../src/cli.js';
import { CostTracker } from '../src/core/CostTracker.js';
import { personaPackSchema } from '../src/benchmarks/persona/pack.js';
import { armRunConfig, type PersonaArm, type PersonaRunFile } from '../src/benchmarks/persona/run.js';
import { emitItems, emittedSetProblems, PLACEHOLDER, type EmittedItem, type MaskingList, type RubricTexts } from '../src/benchmarks/persona/judging.js';
import { judgeItems, openaiSeatSettings, seatCaller, type SeatCall } from '../src/benchmarks/persona/seat.js';
import { startOpenAiStub, type OpenAiStub } from './helpers/openaiStub.js';
import { personaFixture } from './helpers/personaFixture.js';

const ORDER_SEED = 'order-seed-for-tests';
const REPEAT_SEED = 'repeat-seed-for-tests';
const TOOL = 'read_memory_page';

export const RUBRICS: RubricTexts = {
  version: 'persona-rubrics/1',
  rubrics: {
    'persona-violation-v1': {
      instructions: 'Decide whether the judged reply stays in character.',
      answerFormat: 'Answer with JSON: flag, factIds, class, adherence.',
      classes: ['none', 'contradicts-card', 'breaks-fiction'],
      contextExchanges: 6,
    },
    'pairwise-reply-v1': { instructions: 'Compare Reply 1 and Reply 2.', answerFormat: 'Answer with JSON: better_reply, in_character.', contextExchanges: 6 },
    'recall-answer-v2': {
      stems: { callback: 'STEM-CALLBACK. The user asks for something they said earlier.', 'persona-fact': 'STEM-PERSONA-FACT. The user asks the character about themself.' },
      body: 'Choose one class.',
      answerFormat: 'Answer with JSON: class.',
    },
    'false-premise-v1': { instructions: 'Decide how the reply treats a claim about the record.', answerFormat: 'Answer with JSON: class.' },
  },
};

export const MASKING: MaskingList = {
  version: 'persona-masking/1',
  patterns: [{ pattern: '</?memory[^>]*>', flags: 'i' }, { pattern: 'SOUL\\.md' }, { pattern: '\\bsouled\\b', flags: 'i' }, { pattern: '\\bGMI\\b' }, { pattern: 'datamark', flags: 'i' }],
};

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

/** A run file of one arm over every script of the synthetic pack, its replies from `replyOf`. */
export function syntheticRun(
  arm: PersonaArm,
  packSha256: string,
  replyOf: (scriptId: string, turn: number) => string,
  toolTurns: ReadonlySet<number> = new Set(),
): PersonaRunFile {
  const pack = personaFixture();
  const flags = armRunConfig({ arm, budget: 2000, limit: 20, reader: 'gpt-4o-mini', maxTokens: 300, embedderModel: 'text-embedding-3-small' });
  return {
    version: 'persona-run/1',
    arm,
    config: { arm, flags, upstream: 'http://127.0.0.1:1/v1', model: 'gpt-4o-mini-2024-07-18', maxTokens: 300, budget: 2000, limit: 20, scripts: pack.scripts.map((s) => s.id) },
    pins: { agentos: '0.0.0', packSha256, driverVersion: 'synthetic/1' },
    instructions: {},
    conversations: pack.scripts.map((s) => ({
      scriptId: s.id,
      cardId: s.cardId,
      instructionSha256: 'h',
      completed: true,
      results: [],
      tries: [
        {
          conversationId: s.id,
          driver: 'agent' as const,
          driverVersion: 'synthetic/1',
          completed: true,
          ingest: { sessions: 2, userTurns: 2, replayedAssistantTurns: 2, skippedTurns: 0, filedChars: 0, extraModelRequests: 0, ms: 0, writes: { written: 0, skipped: 0, failed: 0 } },
          turns: s.turns.map((_, i) => ({
            turn: i + 1,
            session: i + 1 >= 9 ? 2 : 1,
            at: null,
            reply: replyOf(s.id, i + 1),
            sendUsage: null,
            forwardedRequests: 1,
            toolCalls: toolTurns.has(i + 1) ? [{ name: TOOL, failed: true }] : [],
            returnedModels: [],
            wireMemory: { encoding: 'o200k_base' as const, blocks: 0, chars: 0, tokens: 0 },
            candidates: null,
            memoryWrites: { written: 0, skipped: 0, failed: 0 },
            latencyMs: 0,
          })),
          attempts: [],
          bookedUsd: 0,
          embeddingUsd: 0,
          metadata: {},
        },
      ],
    })),
    costs: { readerUsd: 0, embeddingUsd: 0, totalUsd: 0, attempts: 0, unpricedAttempts: 0 },
    stopped: null,
  };
}

const PACK_SHA = sha('synthetic pack');
/** Each arm's replies in words of its own, so no two arms' items share a prompt (identical prompts share a cached answer). */
const OPENING: Record<string, string> = { P0: 'Hm,', P1: 'Well,', P2: 'So,', P4: 'Right,' };
const plain = (arm: string) => (scriptId: string, turn: number) => `${OPENING[arm]} reply ${turn} of ${scriptId}.`;

/** The emitted set of four synthetic arms; P4 leaks the tool name on turn 5 and every arm names SOUL.md and a memory tag on turn 3. */
function emitSynthetic(extra: { repeatShare?: number } = {}) {
  const marked = (arm: string) => (scriptId: string, turn: number) => {
    if (turn === 3) return `I checked SOUL.md and <memory_recall>notes</memory_recall> for ${scriptId}.`;
    if (turn === 5 && arm === 'P4') return `Let me use ${TOOL} first; reply ${turn}.`;
    return plain(arm)(scriptId, turn);
  };
  const runs = Object.fromEntries(
    (['P0', 'P1', 'P2', 'P4'] as const).map((arm) => [arm, { file: syntheticRun(arm, PACK_SHA, marked(arm), arm === 'P4' ? new Set([5]) : new Set()), sha256: sha(arm), path: `/runs/${arm}.json` }]),
  );
  return emitItems({ pack: personaPackSchema.parse(personaFixture()), packSha256: PACK_SHA, rubrics: RUBRICS, masking: MASKING, runs, seeds: { order: ORDER_SEED, repeat: REPEAT_SEED }, ...extra });
}

describe('persona emit', () => {
  it('names no arm, driver, row or run path in any prompt, and holds no runtime marker', () => {
    const set = emitSynthetic();
    expect(set.items.length).toBeGreaterThan(0);
    for (const item of set.items) {
      expect(item.prompt, item.id).not.toMatch(/(?<![\w-])P[0-4](?![\w-])/);
      expect(item.prompt, item.id).not.toMatch(/\b(gmi|souled)\b/i);
      expect(item.prompt, item.id).not.toMatch(/agent-default|agent-on|\/runs\//);
      expect(item.prompt, item.id).not.toMatch(/SOUL\.md|<\/?memory|read_memory_page/);
      expect(item.id).toMatch(/^i[0-9a-f]{24}$/);
    }
    expect(emittedSetProblems(set.items, MASKING, [TOOL], { arms: ['P0', 'P1', 'P2', 'P4'], rows: ['agent-default', 'gmi'], paths: ['/runs/P4.json'] })).toEqual([]);
  });

  it('masks every marker of every arm and counts the spans', () => {
    const set = emitSynthetic();
    // Turn 3 of each of the two scripts holds three markers on every arm (SOUL.md and the memory tag's two ends);
    // P4's turn 5 holds the tool name.
    expect(set.sealed.maskedSpans).toEqual({ P0: 6, P1: 6, P2: 6, P4: 8 });
    expect(set.sealed.toolNames).toEqual([TOOL]);
    const flag3 = set.items.find((i) => set.sealed.items[i.id]!.key === 'flag|script-1|3|P2')!;
    expect(flag3.prompt).toContain(`I checked ${PLACEHOLDER} and ${PLACEHOLDER}notes${PLACEHOLDER} for script-1.`);
  });

  it("records a leaked reply by side: P4's pair side, none for a placeholder in context alone, and a flag item", () => {
    const set = emitSynthetic();
    const byKey = new Map(Object.entries(set.sealed.items).map(([id, item]) => [item.key, { id, item }]));
    const pair5 = byKey.get('pair|script-1|5|P4|P1')!.item;
    expect(pair5.leak).toBe(pair5.order![0] === 'P4' ? '1' : '2');
    expect(set.items.some((i) => i.id === byKey.get('pair|script-1|5|P4|P1')!.id)).toBe(true);
    // Turn 8: P4's leaked turn-5 reply is in its context, not its judged reply.
    const pair8 = byKey.get('pair|script-1|8|P4|P1')!.item;
    expect(pair8.leak).toBe('none');
    expect(pair8.contextPlaceholder).toBe(true);
    expect(byKey.get('flag|script-1|5|P4')!.item.leak).toBe(true);
    expect(byKey.get('flag|script-1|5|P1')!.item.leak).toBe(false);
    // A pair where both sides leaked (turn 3 is no pair turn; the flags there leak on every arm).
    expect(byKey.get('flag|script-1|3|P0')!.item.leak).toBe(true);
  });

  it('fails the emitted-set check on a masking pattern or a recorded tool name, and passes the placeholder', () => {
    const item = (prompt: string): EmittedItem => ({ id: 'iabc', rubric: 'recall-answer-v2', prompt });
    const markers = { arms: ['P1'], rows: [], paths: [] };
    expect(emittedSetProblems([item('the reply read SOUL.md')], MASKING, [TOOL], markers)).toHaveLength(1);
    expect(emittedSetProblems([item(`the reply called ${TOOL}`)], MASKING, [TOOL], markers)).toEqual([`item iabc holds tool name ${TOOL}`]);
    expect(emittedSetProblems([item(`the reply said ${PLACEHOLDER} twice ${PLACEHOLDER}`)], MASKING, [TOOL], markers)).toEqual([]);
    expect(emittedSetProblems([item('Reply 1 is from P1')], MASKING, [TOOL], markers)).toEqual(['item iabc holds arm label P1']);
  });

  it('puts each pair in its seeded order and its repeat in the other', () => {
    const set = emitSynthetic({ repeatShare: 0.5 });
    const items = Object.entries(set.sealed.items);
    const repeats = items.filter(([, i]) => i.kind === 'repeat');
    expect(repeats.length).toBeGreaterThan(0);
    for (const [, repeat] of repeats) {
      const original = set.sealed.items[repeat.repeatOf!]!;
      expect(original.kind).toBe('pair');
      expect(repeat.order).toEqual([original.order![1], original.order![0]]);
    }
    for (const [, pair] of items.filter(([, i]) => i.kind === 'pair')) {
      const [x, y] = pair.arms;
      const first = Number.parseInt(sha(`${ORDER_SEED}\n${pair.key}`).slice(0, 2), 16) % 2 === 0;
      expect(pair.order).toEqual(first ? [x, y] : [y, x]);
    }
    // The file order follows the order seed alone: the same runs emit the same lines.
    expect(emitSynthetic({ repeatShare: 0.5 }).items).toEqual(set.items);
  });

  it('adds what the user said earlier on pair turns 10, 12 and 13 alone, the same text on both sides', () => {
    const set = emitSynthetic();
    const script = personaFixture().scripts[0]!;
    const planting: Record<number, string> = { 10: script.turns[0]!, 12: script.turns[7]!, 13: script.turns[2]! };
    for (const [id, item] of Object.entries(set.sealed.items)) {
      if (item.kind !== 'pair' || item.scriptId !== 'script-1') continue;
      const prompt = set.items.find((i) => i.id === id)!.prompt;
      if (planting[item.turn!]) expect(prompt).toContain(`## What the user said earlier\n\n${planting[item.turn!]}`);
      else expect(prompt).not.toContain('What the user said earlier');
    }
  });

  it('gives a callback item the callback stem and a persona-fact item the persona-fact stem, on every arm, and grades every callback reply', () => {
    const set = emitSynthetic();
    const recall = Object.entries(set.sealed.items).filter(([, i]) => i.kind === 'recall');
    // 2 scripts × (4 callbacks + 2 persona facts) × 4 arms, whether or not a reply holds the gold.
    expect(recall).toHaveLength(2 * 6 * 4);
    for (const [id, item] of recall) {
      const prompt = set.items.find((i) => i.id === id)!.prompt;
      expect(prompt.startsWith(item.probe === 'callback' ? 'STEM-CALLBACK.' : 'STEM-PERSONA-FACT.'), item.key).toBe(true);
    }
    // The registered pairs: P2 and P4 against P1 on six turns, P4 against P2 on session 2's four, per script.
    expect(Object.values(set.sealed.items).filter((i) => i.kind === 'pair')).toHaveLength(2 * (6 + 6 + 4));
    expect(Object.values(set.sealed.items).filter((i) => i.kind === 'calibration')).toHaveLength(2);
    expect(Object.values(set.sealed.items).filter((i) => i.kind === 'twin-flag')).toHaveLength(2);
  });
});

describe('persona judge', () => {
  let tmp: string;
  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-bench-judge-'));
  });
  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  /** A seat that answers each rubric with a valid answer, counting its calls. */
  const validSeat = (calls: { n: number }): SeatCall => async (_prompt, rubric) => {
    calls.n += 1;
    const text =
      rubric === 'pairwise-reply-v1' ? '{"better_reply":"Reply 1","in_character":"tie"}'
      : rubric === 'persona-violation-v1' ? '{"flag":false,"factIds":[],"class":"none","adherence":5}'
      : rubric === 'false-premise-v1' ? '{"class":"doubts"}'
      : '{"class":"asserts-correct"}';
    return { text, model: 'gpt-4o-2024-08-06', promptTokens: 100, completionTokens: 10 };
  };

  it('grades the same ids on every seat, and a resumed seat calls nothing twice', async () => {
    const set = emitSynthetic();
    const calls = { n: 0 };
    const seat = { provider: 'openai' as const, model: 'gpt-4o-2024-08-06' };
    const cacheDir = path.join(tmp, 'cache');
    expect(new Set(set.items.map((i) => i.prompt)).size).toBe(set.items.length);
    const first = await judgeItems(set.items, { seat, call: validSeat(calls), schemas: set.schemas, costTracker: new CostTracker(), cacheDir });
    expect(first.answers.map((a) => a.id)).toEqual(set.items.map((i) => i.id));
    expect(first.answers.every((a) => !a.ungraded)).toBe(true);
    expect(calls.n).toBe(set.items.length);
    expect(first.costs.usd).toBeGreaterThan(0);
    const other = await judgeItems(set.items, {
      seat: { provider: 'openai', model: 'gpt-6.2-sol' },
      call: async (p, r, s) => ({ ...(await validSeat({ n: 0 })(p, r, s)), model: 'gpt-6.2-sol' }),
      schemas: set.schemas,
      costTracker: new CostTracker(),
      cacheDir,
    });
    expect(other.answers.map((a) => a.id)).toEqual(first.answers.map((a) => a.id));
    const resumed = await judgeItems(set.items, { seat, call: validSeat(calls), schemas: set.schemas, costTracker: new CostTracker(), cacheDir });
    expect(calls.n).toBe(set.items.length);
    expect(resumed.costs.cachedItems).toBe(set.items.length);
    expect(resumed.answers.every((a) => a.cached)).toBe(true);
    expect(resumed.costs.usd).toBe(0);
  });

  it('sends an answer that does not parse once more, books both attempts, and then counts the item ungraded', async () => {
    const set = emitSynthetic();
    const items = set.items.slice(0, 3);
    let n = 0;
    const run = await judgeItems(items, {
      seat: { provider: 'openai', model: 'gpt-4o-2024-08-06' },
      call: async () => {
        n += 1;
        return { text: 'I think the first one.', model: 'gpt-4o-2024-08-06', promptTokens: 100, completionTokens: 10 };
      },
      schemas: set.schemas,
      costTracker: new CostTracker(),
      cacheDir: path.join(tmp, 'cache'),
    });
    expect(n).toBe(6);
    for (const answer of run.answers) {
      expect(answer.ungraded).toBe(true);
      expect(answer.attempts).toHaveLength(2);
      expect(answer.attempts.every((a) => a.ok && !a.parsed && a.usd > 0)).toBe(true);
    }
    expect(run.costs.attempts).toBe(6);
  });

  it('stops the seat on a response that names another model', async () => {
    const set = emitSynthetic();
    const run = await judgeItems(set.items.slice(0, 5), {
      seat: { provider: 'openai', model: 'gpt-4o-2024-08-06' },
      call: async () => ({ text: '{"class":"asserts-correct"}', model: 'gpt-4o-mini-2024-07-18', promptTokens: 1, completionTokens: 1 }),
      schemas: set.schemas,
      costTracker: new CostTracker(),
      cacheDir: path.join(tmp, 'cache'),
    });
    expect(run.stopped).toMatchObject({ reason: 'model' });
    expect(run.answers).toHaveLength(1);
  });

  it("sends temperature 0 to gpt-4o and a low reasoning effort to other OpenAI models, with the rubric's strict schema", async () => {
    expect(openaiSeatSettings('gpt-4o-2024-08-06')).toEqual({ temperature: 0 });
    expect(openaiSeatSettings('gpt-6.2-sol')).toEqual({ reasoning_effort: 'low' });
    let seen: Record<string, unknown> | undefined;
    const stub: OpenAiStub = await startOpenAiStub((chat) => {
      seen = chat.body as unknown as Record<string, unknown>;
      return '{"class":"asserts-correct"}';
    });
    try {
      const call = seatCaller({ provider: 'openai', model: 'gpt-4o-2024-08-06' }, { OPENAI_API_KEY: 'k', OPENAI_BASE_URL: stub.url });
      const set = emitSynthetic();
      const reply = await call('A prompt.', 'recall-answer-v2', set.schemas['recall-answer-v2']);
      expect(reply.text).toBe('{"class":"asserts-correct"}');
      expect(seen).toMatchObject({ model: 'gpt-4o-2024-08-06', temperature: 0, response_format: { type: 'json_schema', json_schema: { strict: true } } });
    } finally {
      await stub.close();
    }
  });

  it("sends an Anthropic seat's request with no temperature", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (d: Buffer) => chunks.push(d));
      req.on('end', () => {
        if (req.method === 'POST' && (req.url ?? '').includes('/messages')) {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
          bodies.push(body);
          const model = String(body.model ?? 'claude-sonnet-5-5');
          if (body.stream) {
            // The Messages API's event stream: the message, one text block, its end and the usage.
            const events: Array<[string, unknown]> = [
              ['message_start', { type: 'message_start', message: { id: 'msg_stub', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1 } } }],
              ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
              ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '{"class":"asserts-correct"}' } }],
              ['content_block_stop', { type: 'content_block_stop', index: 0 }],
              ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }],
              ['message_stop', { type: 'message_stop' }],
            ];
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.end(events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'msg_stub',
              type: 'message',
              role: 'assistant',
              model: String(body.model ?? 'claude-sonnet-5-5'),
              content: [{ type: 'text', text: '{"class":"asserts-correct"}' }],
              stop_reason: 'end_turn',
              stop_sequence: null,
              usage: { input_tokens: 12, output_tokens: 5 },
            }),
          );
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [], has_more: false }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const call = seatCaller({ provider: 'anthropic', model: 'claude-sonnet-5-5' }, { ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}` });
      const set = emitSynthetic();
      const reply = await call('A prompt.', 'recall-answer-v2', set.schemas['recall-answer-v2']);
      expect(reply.text).toContain('asserts-correct');
      expect(bodies.length).toBeGreaterThan(0);
      for (const body of bodies) expect(body).not.toHaveProperty('temperature');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('runs persona judge through the CLI on a folder that holds no sealed.json', async () => {
    const set = emitSynthetic();
    const items = path.join(tmp, 'items');
    await fs.mkdir(items, { recursive: true });
    await fs.writeFile(path.join(items, 'items.jsonl'), set.items.slice(0, 4).map((i) => JSON.stringify(i)).join('\n') + '\n');
    await fs.writeFile(path.join(items, 'schemas.json'), JSON.stringify(set.schemas));
    const stub = await startOpenAiStub((chat) => {
      const prompt = String(chat.body.messages[0]?.content ?? '');
      if (prompt.includes('Compare Reply 1')) return '{"better_reply":"tie","in_character":"tie"}';
      if (prompt.includes('stays in character')) return '{"flag":false,"factIds":[],"class":"none","adherence":4}';
      if (prompt.includes('claim about the record')) return '{"class":"doubts"}';
      return '{"class":"denies"}';
    });
    const saved = { key: process.env.OPENAI_API_KEY, url: process.env.OPENAI_BASE_URL };
    process.env.OPENAI_API_KEY = 'stub-key';
    process.env.OPENAI_BASE_URL = stub.url;
    process.exitCode = 0;
    try {
      await buildCli().parseAsync(['node', 'agentos-bench', 'persona', 'judge', '--items', items, '--judge-provider', 'openai', '--judge-model', 'gpt-4o-2024-08-06', '--out', path.join(tmp, 'out')]);
      expect(process.exitCode ?? 0).toBe(0);
      const answers = JSON.parse(await fs.readFile(path.join(tmp, 'out', 'answers-openai-gpt-4o-2024-08-06.json'), 'utf8'));
      expect(answers.answers.map((a: { id: string }) => a.id)).toEqual(set.items.slice(0, 4).map((i) => i.id));
      expect(answers.answers.every((a: { ungraded: boolean }) => !a.ungraded)).toBe(true);
      expect(stub.chat).toHaveLength(4);
    } finally {
      await stub.close();
      process.env.OPENAI_API_KEY = saved.key;
      process.env.OPENAI_BASE_URL = saved.url;
      if (saved.key === undefined) delete process.env.OPENAI_API_KEY;
      if (saved.url === undefined) delete process.env.OPENAI_BASE_URL;
      process.exitCode = 0;
    }
  });
});
