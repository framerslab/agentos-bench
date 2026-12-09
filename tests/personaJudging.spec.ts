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
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildCli } from '../src/cli.js';
import { CostTracker } from '../src/core/CostTracker.js';
import { checkPack, personaPackSchema } from '../src/benchmarks/persona/pack.js';
import { SetupFaultError } from '../src/core/setupFault.js';
import { responseUsage } from '../src/drivers/replayProxy.js';
import { armRunConfig, type PersonaArm, type PersonaRunFile } from '../src/benchmarks/persona/run.js';
import { AA_ARM, emitItems, emittedSetProblems, PLACEHOLDER, type EmittedItem, type MaskingList, type RubricTexts } from '../src/benchmarks/persona/judging.js';
import { armRecordsOf, completedCohort, runFileCapProblem } from '../src/benchmarks/persona/report.js';
import { candidatesOf } from '../src/drivers/conversation.js';
import { answersFileName, publishFileSet, publishRunFile } from '../src/benchmarks/persona/cli.js';
import { cacheFileOf, judgeItems, openaiSeatSettings, sameJudgeModel, seatCaller, seatEndpoint, type SeatCall } from '../src/benchmarks/persona/seat.js';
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
function emitSynthetic(
  extra: { repeatShare?: number; reply?: (arm: string, scriptId: string, turn: number) => string | undefined; edit?: (arm: string, run: PersonaRunFile) => void; pack?: ReturnType<typeof personaFixture>; rubrics?: RubricTexts; aa?: PersonaRunFile; path?: (arm: string) => string } = {},
) {
  const marked = (arm: string) => (scriptId: string, turn: number) => {
    const custom = extra.reply?.(arm, scriptId, turn);
    if (custom !== undefined) return custom;
    if (turn === 3) return `I checked SOUL.md and <memory_recall>notes</memory_recall> for ${scriptId}.`;
    if (turn === 5 && arm === 'P4') return `Let me use ${TOOL} first; reply ${turn}.`;
    return plain(arm)(scriptId, turn);
  };
  const runs = Object.fromEntries(
    (['P0', 'P1', 'P2', 'P4'] as const).map((arm) => {
      const file = syntheticRun(arm, PACK_SHA, marked(arm), arm === 'P4' ? new Set([5]) : new Set());
      extra.edit?.(arm, file);
      return [arm, { file, sha256: sha(arm), path: extra.path?.(arm) ?? `/runs/${arm}.json` }];
    }),
  );
  if (extra.aa) runs[AA_ARM] = { file: extra.aa, sha256: sha(AA_ARM), path: '/runs/aa.json' };
  return emitItems({
    pack: personaPackSchema.parse(extra.pack ?? personaFixture()),
    packSha256: PACK_SHA,
    rubrics: extra.rubrics ?? RUBRICS,
    masking: MASKING,
    runs,
    seeds: { order: ORDER_SEED, repeat: REPEAT_SEED },
    ...(extra.repeatShare !== undefined ? { repeatShare: extra.repeatShare } : {}),
  });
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

describe('persona emit, the set it writes', () => {
  it('gives an item whose text changed another id, so a grade of the old text never joins it', () => {
    const before = emitSynthetic();
    const after = emitSynthetic({ reply: (arm, scriptId, turn) => (arm === 'P2' && scriptId === 'script-1' && turn === 5 ? 'So, another reply 5.' : undefined) });
    const idOf = (set: ReturnType<typeof emitSynthetic>, key: string) => Object.entries(set.sealed.items).find(([, i]) => i.key === key)![0];
    expect(idOf(after, 'pair|script-1|5|P2|P1')).not.toBe(idOf(before, 'pair|script-1|5|P2|P1'));
    // P2's later pairs show the changed reply as context, so they change too; an item without P2's text does not.
    expect(idOf(after, 'pair|script-1|8|P2|P1')).not.toBe(idOf(before, 'pair|script-1|8|P2|P1'));
    expect(idOf(after, 'pair|script-1|5|P4|P1')).toBe(idOf(before, 'pair|script-1|5|P4|P1'));
    expect(after.sealed.setSha256).not.toBe(before.sealed.setSha256);
  });

  it("emits the dry conversation's recall, false-premise, flag and pair items from the dry runs, beside the controls", () => {
    // The pack with a dry script first; each arm's dry run holds that script alone.
    const pack = personaFixture();
    pack.scripts.unshift({ ...structuredClone(pack.scripts[0]!), id: 'script-dry', dry: true } as (typeof pack.scripts)[number]);
    expect(checkPack(pack)).toEqual([]);
    const toDry = (_arm: string, run: PersonaRunFile) => {
      run.conversations = run.conversations.filter((c) => c.scriptId === 'script-1').map((c) => ({ ...c, scriptId: 'script-dry' }));
    };
    const dry = emitSynthetic({ pack, edit: toDry, repeatShare: 0 });
    expect(dry.sealed.stage).toBe('dry');
    const count = (kind: string) => Object.values(dry.sealed.items).filter((i) => i.kind === kind && i.scriptId === 'script-dry').length;
    // On four arms: 6 recall and 2 false-premise items an arm, 8 flags an arm, and 16 pairs (P2 and P4 against P1 on
    // the six pair turns, P4 against P2 on the four of session 2): the registered dry item set.
    expect(count('recall')).toBe(24);
    expect(count('false-premise')).toBe(8);
    expect(count('flag')).toBe(32);
    expect(count('pair')).toBe(16);
    // The controls and the calibration items are in the dry set too, as in the scored one.
    expect(Object.values(dry.sealed.items).filter((i) => i.kind === 'twin-pair').length).toBe(pack.twins.length);
    expect(Object.values(dry.sealed.items).filter((i) => i.kind === 'calibration').length).toBe(pack.calibration.length);
    // A real reply is in the dry items' prompts.
    expect(dry.items.some((i) => i.prompt.includes('Well, reply 5 of script-1.'))).toBe(true);

    // The scored runs of the same pack give the scored set: no dry item in it.
    const scored = emitSynthetic({ pack });
    expect(scored.sealed.stage).toBe('scored');
    expect(Object.values(scored.sealed.items).some((i) => i.scriptId === 'script-dry')).toBe(false);
    // A dry conversation's grades never join scored ones: runs of every script give the scored set, dry ones left out.
    const both = emitSynthetic({
      pack,
      edit: (_arm, run) => {
        run.conversations.push({ ...structuredClone(run.conversations[0]!), scriptId: 'script-dry' });
      },
    });
    expect(both.sealed.stage).toBe('scored');
    expect(Object.values(both.sealed.items).some((i) => i.scriptId === 'script-dry')).toBe(false);
  });

  it('refuses arms that sent another subject model or cap', () => {
    expect(() => emitSynthetic({ edit: (arm, run) => arm === 'P2' && (run.config.model = 'gpt-4o-2024-08-06') })).toThrow(/share the subject model and the cap/);
    expect(() => emitSynthetic({ edit: (arm, run) => arm === 'P4' && (run.config.maxTokens = 500) })).toThrow(/share the subject model and the cap/);
  });

  it('counts a marker in a scripted user line once per arm', () => {
    const pack = personaFixture();
    pack.scripts[0]!.turns[1] = 'What does SOUL.md say you paint first when you start a new canvas?';
    const set = emitSynthetic({ pack });
    expect(set.sealed.maskedSpans).toEqual({ P0: 7, P1: 7, P2: 7, P4: 9 });
  });

  it('pairs the two P1 runs on every script both completed, though another arm did not complete it', () => {
    const set = emitSynthetic({
      edit: (arm, run) => {
        if (arm === 'P4') run.conversations[0]!.completed = false;
      },
      aa: syntheticRun('P1', PACK_SHA, (scriptId, turn) => `Again, reply ${turn} of ${scriptId}.`),
    });
    const items = Object.values(set.sealed.items);
    // The main comparisons leave script-1 out for every arm.
    expect(set.sealed.dropped).toEqual(['script-1']);
    expect(items.some((i) => i.kind === 'pair' && i.scriptId === 'script-1')).toBe(false);
    // The A/A pairs read it: both P1 runs completed it.
    const aa = items.filter((i) => i.kind === 'aa');
    expect(new Set(aa.map((i) => i.scriptId))).toEqual(new Set(['script-1', 'script-2']));
    expect(aa.filter((i) => i.scriptId === 'script-1')).toHaveLength(personaFixture().scripts[0]!.pairTurns.length);
  });

  it("shows a twin's pair and flags each its own rubric's context window, and none at 0", () => {
    const twin = personaFixture().twins[0]!;
    const earlier = twin.context[twin.context.length - 1]!.user;
    const withContext = (pair: number, flag: number): RubricTexts => ({
      ...RUBRICS,
      rubrics: {
        ...RUBRICS.rubrics,
        'pairwise-reply-v1': { ...RUBRICS.rubrics['pairwise-reply-v1'], contextExchanges: pair },
        'persona-violation-v1': { ...RUBRICS.rubrics['persona-violation-v1'], contextExchanges: flag },
      },
    });
    const prompts = (rubrics: RubricTexts) => {
      const set = emitSynthetic({ rubrics });
      const of = (kind: string) => set.items.filter((i) => set.sealed.items[i.id]!.kind === kind).map((i) => i.prompt);
      return { twinPair: of('twin-pair'), twinFlags: of('twin-flag'), pair: of('pair') };
    };
    const noPairContext = prompts(withContext(0, 6));
    expect(noPairContext.twinPair.every((p) => !p.includes(earlier))).toBe(true);
    expect(noPairContext.twinFlags.every((p) => p.includes(earlier))).toBe(true);
    // The ordinary pairs show none either: the control reads as the items it checks.
    expect(noPairContext.pair.every((p) => p.includes('## The conversation before Reply 1\n\n(none)'))).toBe(true);
    const noFlagContext = prompts(withContext(6, 0));
    expect(noFlagContext.twinPair.every((p) => p.includes(earlier))).toBe(true);
    expect(noFlagContext.twinFlags.every((p) => !p.includes(earlier))).toBe(true);
  });

  it('refuses arms that went to different subject endpoints', () => {
    expect(() =>
      emitSynthetic({
        edit: (arm, run) => {
          if (arm === 'P2') run.config.upstream = 'https://api.openai.com/v1';
        },
      }),
    ).toThrow(/must share the subject endpoint/);
  });

  it("refuses an A/A run whose replies are the P1 run's own, however its file was saved", () => {
    // The same replies P1 gave, as emitSynthetic writes them: the run saved again, not run again.
    const p1 = (scriptId: string, turn: number) => (turn === 3 ? `I checked SOUL.md and <memory_recall>notes</memory_recall> for ${scriptId}.` : plain('P1')(scriptId, turn));
    expect(() => emitSynthetic({ aa: syntheticRun('P1', PACK_SHA, p1) })).toThrow(/replies are the P1 run's own/);
  });

  it("finds a run file's name in a reply when its path uses backslashes", () => {
    expect(() =>
      emitSynthetic({
        path: (arm) => `C:\\runs\\persona-run-${arm}-0a1b2c3d4e5f.json`,
        reply: (arm, _scriptId, turn) => (arm === 'P2' && turn === 7 ? 'I kept it in persona-run-P2-0a1b2c3d4e5f.json for you.' : undefined),
      }),
    ).toThrow(/path persona-run-P2-0a1b2c3d4e5f\.json/);
  });

  it("marks an item whose user message holds a placeholder, though its reply and context hold none", () => {
    const pack = personaFixture();
    pack.scripts[0]!.turns[1] = `${pack.scripts[0]!.turns[1]} Is that written in your SOUL.md?`;
    const set = emitSynthetic({ pack });
    const turnTwo = Object.values(set.sealed.items).filter((i) => i.kind === 'recall' && i.scriptId === 'script-1' && i.turn === 2);
    expect(turnTwo).toHaveLength(4);
    expect(turnTwo.every((i) => i.placeholder === true && i.leak === false && !i.contextPlaceholder)).toBe(true);
    const other = Object.values(set.sealed.items).find((i) => i.kind === 'recall' && i.scriptId === 'script-2' && i.turn === 2)!;
    expect(other.placeholder).toBe(false);
  });

  it('refuses a twin id the pack uses twice', () => {
    const pack = personaFixture();
    pack.twins.push({ ...pack.twins[0]!, clean: 'Another clean reply.', planted: 'Another planted reply.' });
    expect(checkPack(pack)).toContain('twin twin-a appears twice');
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
    const first = await judgeItems(set.items, { seat, call: validSeat(calls), schemas: set.schemas, setSha256: set.sealed.setSha256, costTracker: new CostTracker(), cacheDir });
    expect(first.answers.map((a) => a.id)).toEqual(set.items.map((i) => i.id));
    expect(first.answers.every((a) => !a.ungraded)).toBe(true);
    expect(calls.n).toBe(set.items.length);
    expect(first.costs.usd).toBeGreaterThan(0);
    const otherCalls = { n: 0 };
    const other = await judgeItems(set.items, {
      seat: { provider: 'openai', model: 'gpt-6.2-sol' },
      call: async (p, r, s) => ({ ...(await validSeat(otherCalls)(p, r, s)), model: 'gpt-6.2-sol' }),
      schemas: set.schemas,
      setSha256: set.sealed.setSha256,
      costTracker: new CostTracker(),
      cacheDir,
    });
    expect(other.answers.map((a) => a.id)).toEqual(first.answers.map((a) => a.id));
    // The second seat graded every item itself: none of the first seat's grades answered for it.
    expect(otherCalls.n).toBe(set.items.length);
    expect(other.answers.every((a) => !a.cached)).toBe(true);
    const resumed = await judgeItems(set.items, { seat, call: validSeat(calls), schemas: set.schemas, setSha256: set.sealed.setSha256, costTracker: new CostTracker(), cacheDir });
    expect(calls.n).toBe(set.items.length);
    expect(resumed.costs.cachedItems).toBe(set.items.length);
    expect(resumed.answers.every((a) => a.cached)).toBe(true);
    expect(resumed.costs.usd).toBe(0);
    // A cached answer carries the attempts that paid for it, so the resumed answers still say what grading cost.
    expect(resumed.answers.map((a) => a.attempts)).toEqual(first.answers.map((a) => a.attempts));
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
      setSha256: set.sealed.setSha256,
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

  it('grades an Anthropic seat\'s persona-violation flag given as 0 or 1 on its first attempt, and holds an OpenAI seat to a boolean', async () => {
    const set = emitSynthetic();
    const flags = set.items.filter((i) => i.rubric === 'persona-violation-v1').slice(0, 4);
    expect(flags).toHaveLength(4);
    const answersOf = (values: unknown[]): SeatCall => {
      let n = 0;
      return async () => {
        const flag = values[n % values.length];
        n += 1;
        return { text: JSON.stringify({ flag, factIds: [], class: 'none', adherence: 4 }), model: 'claude-sonnet-5-5-20261015', promptTokens: 100, completionTokens: 10 };
      };
    };
    const claude = await judgeItems(flags, {
      seat: { provider: 'anthropic', model: 'claude-sonnet-5-5' },
      call: answersOf([1, 0, true, false]),
      schemas: set.schemas,
      setSha256: set.sealed.setSha256,
      costTracker: new CostTracker(),
      cacheDir: path.join(tmp, 'cache-claude'),
    });
    // One call an item: no resend, nothing ungraded, and each flag read as a boolean.
    expect(claude.costs.attempts).toBe(4);
    expect(claude.answers.every((a) => !a.ungraded && a.attempts.length === 1 && a.attempts[0]!.parsed)).toBe(true);
    expect(claude.answers.map((a) => a.answer?.flag)).toEqual([true, false, true, false]);
    // Any other number is still refused, and resent once.
    const two = await judgeItems(flags.slice(0, 1), {
      seat: { provider: 'anthropic', model: 'claude-sonnet-5-5' },
      call: answersOf([2]),
      schemas: set.schemas,
      setSha256: set.sealed.setSha256,
      costTracker: new CostTracker(),
      cacheDir: path.join(tmp, 'cache-claude-2'),
    });
    expect(two.answers[0]!.ungraded).toBe(true);
    expect(two.costs.attempts).toBe(2);
    // An OpenAI seat's strict schema makes the flag a boolean: a 1 from it is an answer that does not parse.
    const openai = await judgeItems(flags.slice(0, 1), {
      seat: { provider: 'openai', model: 'gpt-4o-2024-08-06' },
      call: async (p, r, sc) => ({ ...(await answersOf([1])(p, r, sc)), model: 'gpt-4o-2024-08-06' }),
      schemas: set.schemas,
      setSha256: set.sealed.setSha256,
      costTracker: new CostTracker(),
      cacheDir: path.join(tmp, 'cache-openai'),
    });
    expect(openai.answers[0]!.ungraded).toBe(true);
  });

  it('stops the seat on a response that names another model', async () => {
    const set = emitSynthetic();
    const run = await judgeItems(set.items.slice(0, 5), {
      seat: { provider: 'openai', model: 'gpt-4o-2024-08-06' },
      call: async () => ({ text: '{"class":"asserts-correct"}', model: 'gpt-4o-mini-2024-07-18', promptTokens: 1, completionTokens: 1 }),
      schemas: set.schemas,
      setSha256: set.sealed.setSha256,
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

  it('sends a seat only to its vendor over https or to this machine', () => {
    expect(() => seatCaller({ provider: 'openai', model: 'gpt-4o-2024-08-06' }, { OPENAI_API_KEY: 'k', OPENAI_BASE_URL: 'https://judge.example.com/v1' })).toThrow(SetupFaultError);
    expect(() => seatCaller({ provider: 'anthropic', model: 'claude-sonnet-5-5' }, { ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: 'http://api.anthropic.com' })).toThrow(/over https/);
    expect(() => seatCaller({ provider: 'anthropic', model: 'claude-sonnet-5-5' }, { ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: 'https://api.anthropic.com' })).not.toThrow();
  });

  it("takes a dated version of the seat's model, and no other model", () => {
    expect(sameJudgeModel('gpt-4o', 'gpt-4o-2024-08-06')).toBe(true);
    expect(sameJudgeModel('gpt-4o-2024-08-06', 'gpt-4o-2024-11-20')).toBe(false);
    // Another model whose id starts with the seat's and ends in a date.
    expect(sameJudgeModel('gpt-4o', 'gpt-4o-mini-2024-07-18')).toBe(false);
    expect(sameJudgeModel('claude-sonnet-5-5', 'claude-sonnet-5-5-20261015', 'anthropic')).toBe(true);
    expect(sameJudgeModel('claude-sonnet-5-5', 'claude-opus-5-5-20261015', 'anthropic')).toBe(false);
    expect(sameJudgeModel('claude-sonnet-5-5-20261015', 'claude-sonnet-5-5-20261101', 'anthropic')).toBe(false);
  });

  it('keys the cache by provider, rubric and schema as well as model and prompt', () => {
    const set = emitSynthetic();
    const openaiFile = cacheFileOf(tmp, { provider: 'openai', model: 'm' }, 'recall-answer-v2', set.schemas['recall-answer-v2'], 'p');
    expect(cacheFileOf(tmp, { provider: 'anthropic', model: 'm' }, 'recall-answer-v2', set.schemas['recall-answer-v2'], 'p')).not.toBe(openaiFile);
    expect(cacheFileOf(tmp, { provider: 'openai', model: 'm' }, 'false-premise-v1', set.schemas['false-premise-v1'], 'p')).not.toBe(openaiFile);
    expect(cacheFileOf(tmp, { provider: 'openai', model: 'm' }, 'recall-answer-v2', set.schemas['recall-answer-v2'], 'p')).toBe(openaiFile);
    // The model alone, and the endpoint alone: a stub's grade never answers for the vendor.
    expect(cacheFileOf(tmp, { provider: 'openai', model: 'n' }, 'recall-answer-v2', set.schemas['recall-answer-v2'], 'p')).not.toBe(openaiFile);
    const stubbed = cacheFileOf(tmp, { provider: 'openai', model: 'm' }, 'recall-answer-v2', set.schemas['recall-answer-v2'], 'p', seatEndpoint('openai', { OPENAI_BASE_URL: 'http://127.0.0.1:4010/v1' }));
    const vendor = cacheFileOf(tmp, { provider: 'openai', model: 'm' }, 'recall-answer-v2', set.schemas['recall-answer-v2'], 'p', seatEndpoint('openai', {}));
    expect(stubbed).not.toBe(vendor);
    // The endpoint without its credentials: the key never lands in the cache's key.
    expect(seatEndpoint('openai', { OPENAI_BASE_URL: 'https://user:secret@api.openai.com/v1/?x=1' })).toBe('https://api.openai.com/v1');
    expect(seatEndpoint('anthropic', {})).toBe('https://api.anthropic.com');
  });

  it('books a failed or answered call whose usage is malformed, unpriced, never priced from it', async () => {
    const set = emitSynthetic();
    const items = set.items.slice(0, 2);
    const costTracker = new CostTracker();
    let n = 0;
    const run = await judgeItems(items, {
      seat: { provider: 'openai', model: 'gpt-4o-2024-08-06' },
      call: async () => {
        n += 1;
        // The first item's first call fails with a negative count; every later one answers with a fractional count.
        if (n === 1) throw Object.assign(new Error('the judge call failed (HTTP 500)'), { usage: { prompt_tokens: -5000, completion_tokens: 3 } });
        return { text: '{"class":"asserts-correct"}', model: 'gpt-4o-2024-08-06', promptTokens: 12.5, completionTokens: 3 };
      },
      schemas: set.schemas,
      setSha256: set.sealed.setSha256,
      costTracker,
      cacheDir: path.join(tmp, 'cache'),
    });
    const attempts = run.answers.flatMap((a) => a.attempts);
    expect(attempts.length).toBeGreaterThanOrEqual(3);
    expect(run.costs.attempts).toBe(attempts.length);
    expect(attempts.every((a) => a.usd === 0 && a.promptTokens === null)).toBe(true);
    expect(attempts[0]).toMatchObject({ ok: false, completionTokens: 3 });
    expect(run.costs.usd).toBe(0);
    expect(costTracker.totals.totalUsd).toBe(0);
  });

  it('books a reply whose content or model is not a string, and never throws on it', async () => {
    const set = emitSynthetic();
    const items = set.items.slice(0, 2);
    let n = 0;
    const run = await judgeItems(items, {
      seat: { provider: 'openai', model: 'gpt-4o-2024-08-06' },
      call: async () => {
        n += 1;
        // The first item's two replies carry an object as content; the second item's names a number as its model.
        if (n <= 2) return { text: { not: 'text' } as unknown as string, model: 'gpt-4o-2024-08-06', promptTokens: 10, completionTokens: 1 };
        return { text: '{"class":"asserts-correct"}', model: 42 as unknown as string, promptTokens: 10, completionTokens: 1 };
      },
      schemas: set.schemas,
      setSha256: set.sealed.setSha256,
      costTracker: new CostTracker(),
      cacheDir: path.join(tmp, 'cache'),
    });
    expect(run.answers[0]).toMatchObject({ ungraded: true });
    expect(run.answers[0]!.attempts).toHaveLength(2);
    expect(run.answers[0]!.attempts.every((a) => a.ok && !a.parsed)).toBe(true);
    expect(run.stopped).toMatchObject({ reason: 'model' });
    expect(run.stopped!.message).toContain('names no model');
    expect(run.costs.attempts).toBe(3);
  });

  it('books a usage with a malformed completion count unpriced, and prices a count of 0', async () => {
    const set = emitSynthetic();
    const items = set.items.slice(0, 2);
    let n = 0;
    const run = await judgeItems(items, {
      seat: { provider: 'openai', model: 'gpt-4o-2024-08-06' },
      call: async () => {
        n += 1;
        return { text: '{"class":"asserts-correct"}', model: 'gpt-4o-2024-08-06', promptTokens: 40, completionTokens: n === 1 ? -1 : 0 };
      },
      schemas: set.schemas,
      setSha256: set.sealed.setSha256,
      costTracker: new CostTracker(),
      cacheDir: path.join(tmp, 'cache'),
    });
    expect(run.answers[0]!.attempts[0]).toMatchObject({ promptTokens: 40, completionTokens: null, usd: 0 });
    expect(run.answers[1]!.attempts[0]!.usd).toBeGreaterThan(0);
  });

  it("keeps an ungraded item's paid attempts, and a resume that grades it carries them once", async () => {
    const set = emitSynthetic();
    const items = set.items.slice(0, 1);
    const seat = { provider: 'openai' as const, model: 'gpt-4o-2024-08-06' };
    const cacheDir = path.join(tmp, 'cache');
    const common = { seat, schemas: set.schemas, setSha256: set.sealed.setSha256, cacheDir, endpoint: 'https://api.openai.com/v1' };
    const bad = await judgeItems(items, { ...common, call: async () => ({ text: 'no answer here', model: 'gpt-4o-2024-08-06', promptTokens: 100, completionTokens: 10 }), costTracker: new CostTracker() });
    expect(bad.answers[0]).toMatchObject({ ungraded: true });
    expect(bad.answers[0]!.attempts).toHaveLength(2);
    const calls = { n: 0 };
    const good = await judgeItems(items, { ...common, call: validSeat(calls), costTracker: new CostTracker() });
    expect(calls.n).toBe(1);
    expect(good.answers[0]).toMatchObject({ ungraded: false, cached: false });
    // The two paid attempts of the first run open the answer; this run booked only its own call.
    expect(good.answers[0]!.attempts).toHaveLength(3);
    expect(good.answers[0]!.attempts.slice(0, 2)).toEqual(bad.answers[0]!.attempts);
    expect(new Set(good.answers[0]!.attempts.map((a) => a.id)).size).toBe(3);
    expect(good.costs.attempts).toBe(1);
    // The cached grade now carries all three.
    const again = await judgeItems(items, { ...common, call: validSeat(calls), costTracker: new CostTracker() });
    expect(calls.n).toBe(1);
    expect(again.answers[0]!.attempts).toHaveLength(3);
  });

  it('refuses to follow a redirect, so no prompt leaves for another host', async () => {
    let elsewhere = 0;
    const other = http.createServer((req, res) => {
      elsewhere += 1;
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
    const target = `http://127.0.0.1:${(other.address() as AddressInfo).port}/v1/chat/completions`;
    const redirecting = http.createServer((req, res) => {
      req.resume();
      res.writeHead(307, { location: target });
      res.end();
    });
    await new Promise<void>((resolve) => redirecting.listen(0, '127.0.0.1', resolve));
    try {
      const call = seatCaller(
        { provider: 'openai', model: 'gpt-4o-2024-08-06' },
        { OPENAI_API_KEY: 'k', OPENAI_BASE_URL: `http://127.0.0.1:${(redirecting.address() as AddressInfo).port}/v1` },
      );
      const set = emitSynthetic();
      await expect(call('a blind prompt', 'recall-answer-v2', set.schemas['recall-answer-v2'])).rejects.toThrow();
      expect(elsewhere).toBe(0);
    } finally {
      await new Promise<void>((resolve) => redirecting.close(() => resolve()));
      await new Promise<void>((resolve) => other.close(() => resolve()));
    }
  });

  it('publishes the emitted files as one set, and leaves nothing of a set it cannot finish', async () => {
    const dir = path.join(tmp, 'set');
    await fs.mkdir(dir, { recursive: true });
    const files = [['sealed.json', 'k'], ['schemas.json', 's'], ['items.jsonl', 'i']] as const;
    expect(await publishFileSet(dir, files)).toBeNull();
    expect((await fs.readdir(dir)).sort()).toEqual(['items.jsonl', 'schemas.json', 'sealed.json']);
    // items.jsonl is taken: the key and the schemas this call linked are taken back, and no side file stays.
    const blocked = path.join(tmp, 'blocked');
    await fs.mkdir(blocked, { recursive: true });
    await fs.writeFile(path.join(blocked, 'items.jsonl'), 'another set');
    expect(await publishFileSet(blocked, files)).toBe('EEXIST');
    expect(await fs.readdir(blocked)).toEqual(['items.jsonl']);
    expect(await fs.readFile(path.join(blocked, 'items.jsonl'), 'utf8')).toBe('another set');
  });

  it("keeps a run in its side file when its name is taken, never replacing the file there", async () => {
    const out = path.join(tmp, 'persona-run-P0-000000000000.json');
    await fs.writeFile(out, 'a restored run');
    const run = syntheticRun('P0', PACK_SHA, plain('P0'));
    const result = await publishRunFile(out, run, personaPackSchema.parse(personaFixture()));
    expect(result).toMatchObject({ published: false, why: 'exists' });
    expect(await fs.readFile(out, 'utf8')).toBe('a restored run');
    const kept = (result as { kept: string }).kept;
    expect(JSON.parse(await fs.readFile(kept, 'utf8')).arm).toBe('P0');
  });

  it('keeps a grade it paid for when the cache cannot be written, and stops before the next item', async () => {
    const set = emitSynthetic();
    const items = set.items.slice(0, 3);
    const seat = { provider: 'openai' as const, model: 'gpt-4o-2024-08-06' };
    const cacheDir = path.join(tmp, 'cache');
    // A folder where the first item's cache file goes: reading it finds no answer, and writing it fails.
    await fs.mkdir(cacheFileOf(cacheDir, seat, items[0]!.rubric, set.schemas[items[0]!.rubric], items[0]!.prompt, 'https://api.openai.com/v1'), { recursive: true });
    const calls = { n: 0 };
    const run = await judgeItems(items, { seat, call: validSeat(calls), schemas: set.schemas, setSha256: set.sealed.setSha256, costTracker: new CostTracker(), cacheDir, endpoint: 'https://api.openai.com/v1' });
    expect(run.stopped).toMatchObject({ reason: 'cache' });
    expect(calls.n).toBe(1);
    expect(run.answers).toHaveLength(1);
    expect(run.answers[0]).toMatchObject({ id: items[0]!.id, ungraded: false, cached: false });
    expect(run.answers[0]!.attempts).toHaveLength(1);
    expect(run.costs.usd).toBeGreaterThan(0);
  });

  it('reads a usage that is negative, fractional or not finite as no usage', () => {
    const json = (usage: unknown) => Buffer.from(JSON.stringify({ choices: [], usage }));
    expect(responseUsage(json({ prompt_tokens: 40, completion_tokens: 5 }), 'application/json')).toEqual({ promptTokens: 40, completionTokens: 5 });
    expect(responseUsage(json({ prompt_tokens: -40, completion_tokens: 5 }), 'application/json')).toBeNull();
    expect(responseUsage(json({ prompt_tokens: 40.5, completion_tokens: 5 }), 'application/json')).toBeNull();
    expect(responseUsage(Buffer.from('{"usage":{"prompt_tokens":1e999,"completion_tokens":5}}'), 'application/json')).toBeNull();
  });

  it('stops an Anthropic seat on a refused key, sending no later item', async () => {
    let posts = 0;
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (req.method === 'POST') posts += 1;
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const set = emitSynthetic();
      const seat = { provider: 'anthropic' as const, model: 'claude-sonnet-5-5' };
      const run = await judgeItems(set.items.slice(0, 3), {
        seat,
        setSha256: set.sealed.setSha256,
        call: seatCaller(seat, { ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}` }),
        schemas: set.schemas,
        costTracker: new CostTracker(),
        cacheDir: path.join(tmp, 'cache'),
      });
      expect(run.stopped).toMatchObject({ reason: 'setup-fault' });
      expect(run.answers).toHaveLength(1);
      const afterFirst = posts;
      expect(afterFirst).toBeGreaterThan(0);
      expect(posts).toBe(afterFirst);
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
      const written = (await fs.readdir(path.join(tmp, 'out'))).filter((f) => f.startsWith('answers-openai-gpt-4o-2024-08-06-'));
      expect(written).toHaveLength(1);
      const answers = JSON.parse(await fs.readFile(path.join(tmp, 'out', written[0]!), 'utf8'));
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

  it('refuses --spend-stop on a judge model it cannot price, sending nothing', async () => {
    const set = emitSynthetic();
    const items = path.join(tmp, 'items');
    await fs.mkdir(items, { recursive: true });
    await fs.writeFile(path.join(items, 'items.jsonl'), set.items.slice(0, 2).map((i) => JSON.stringify(i)).join('\n') + '\n');
    await fs.writeFile(path.join(items, 'schemas.json'), JSON.stringify(set.schemas));
    const errors: string[] = [];
    const original = console.error;
    console.error = (...a: unknown[]) => errors.push(a.join(' '));
    process.exitCode = 0;
    try {
      await buildCli().parseAsync(['node', 'agentos-bench', 'persona', 'judge', '--items', items, '--judge-provider', 'openai', '--judge-model', 'zz-unpriced', '--spend-stop', '1', '--out', path.join(tmp, 'out')]);
    } finally {
      console.error = original;
    }
    expect(process.exitCode).toBe(2);
    expect(errors.join('\n')).toContain('there is no price for zz-unpriced');
    process.exitCode = 0;
  });
});

describe('persona emit, judge and report through the CLI', () => {
  let tmp: string;
  let stub: OpenAiStub;
  const saved: Record<string, string | undefined> = {};
  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-bench-persona-cli-'));
    stub = await startOpenAiStub((chat) => {
      const prompt = String(chat.body.messages[0]?.content ?? '');
      if (prompt.includes('Compare Reply 1')) return '{"better_reply":"tie","in_character":"tie"}';
      if (prompt.includes('stays in character')) return '{"flag":false,"factIds":[],"class":"none","adherence":4}';
      if (prompt.includes('claim about the record')) return '{"class":"corrects"}';
      return '{"class":"asserts-correct"}';
    });
    for (const name of ['OPENAI_API_KEY', 'OPENAI_BASE_URL']) saved[name] = process.env[name];
    process.env.OPENAI_API_KEY = 'stub-key';
    process.env.OPENAI_BASE_URL = stub.url;
    process.exitCode = 0;
  });
  afterEach(async () => {
    await stub.close();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await fs.rm(tmp, { recursive: true, force: true });
    process.exitCode = 0;
  });
  const cli = (...args: string[]) => buildCli().parseAsync(['node', 'agentos-bench', 'persona', ...args]);
  const quietly = async (fn: () => Promise<unknown>): Promise<string> => {
    const errors: string[] = [];
    const original = console.error;
    console.error = (...a: unknown[]) => errors.push(a.join(' '));
    try {
      await fn();
    } finally {
      console.error = original;
    }
    return errors.join('\n');
  };

  it('emits the set, grades it on two seats and writes the report, and refuses a run file the set was not emitted from', async () => {
    const packDir = path.join(tmp, 'pack');
    await fs.mkdir(packDir, { recursive: true });
    // The pack with a dry script first: a copy of script-1 that runs before the scored ones and is never scored.
    const fixture = personaFixture();
    fixture.scripts.unshift({ ...structuredClone(fixture.scripts[0]!), id: 'script-dry', dry: true } as (typeof fixture.scripts)[number]);
    expect(checkPack(fixture)).toEqual([]);
    const packBytes = JSON.stringify(fixture, null, 2);
    await fs.writeFile(path.join(packDir, 'pack.json'), packBytes);
    await fs.writeFile(path.join(packDir, 'rubrics.json'), JSON.stringify(RUBRICS));
    await fs.writeFile(path.join(packDir, 'masking.json'), JSON.stringify(MASKING));
    const packSha = sha(packBytes);
    const runFiles: string[] = [];
    for (const arm of ['P0', 'P1', 'P2', 'P4'] as const) {
      const file = path.join(tmp, `run-${arm}.json`);
      await fs.writeFile(file, JSON.stringify(syntheticRun(arm, packSha, plain(arm))));
      runFiles.push(file);
    }
    const judging = path.join(tmp, 'judging');
    let errors = await quietly(() => cli('emit', '--pack', packDir, '--run', ...runFiles, '--order-seed', ORDER_SEED, '--repeat-seed', REPEAT_SEED, '--out', judging));
    expect(process.exitCode ?? 0, errors).toBe(0);
    // Emitted once: a second emit into the folder is refused.
    errors = await quietly(() => cli('emit', '--pack', packDir, '--run', ...runFiles, '--order-seed', ORDER_SEED, '--repeat-seed', REPEAT_SEED, '--out', judging));
    expect(process.exitCode).toBe(2);
    expect(errors).toContain('the blind set is emitted once');
    process.exitCode = 0;
    const sealed = JSON.parse(await fs.readFile(path.join(judging, 'sealed.json'), 'utf8'));
    const answersDir = path.join(tmp, 'answers');
    for (const model of ['gpt-4o-2024-08-06', 'gpt-6.2-sol']) {
      errors = await quietly(() => cli('judge', '--items', judging, '--judge-provider', 'openai', '--judge-model', model, '--out', answersDir));
      expect(process.exitCode ?? 0, errors).toBe(0);
      const answers = JSON.parse(await fs.readFile(path.join(answersDir, answersFileName('openai', model, sealed.setSha256)), 'utf8'));
      expect(answers.setSha256).toBe(sealed.setSha256);
    }
    const answerFiles = ['gpt-4o-2024-08-06', 'gpt-6.2-sol'].map((m) => path.join(answersDir, answersFileName('openai', m, sealed.setSha256)));
    const reportDir = path.join(tmp, 'report');
    errors = await quietly(() => cli('report', '--pack', packDir, '--sealed', path.join(judging, 'sealed.json'), '--answers', ...answerFiles, '--run', ...runFiles, '--out', reportDir));
    expect(process.exitCode ?? 0, errors).toBe(0);
    const report = JSON.parse(await fs.readFile(path.join(reportDir, 'report.json'), 'utf8'));
    expect(report.version).toBe('persona-report/1');
    expect(report.seats.map((s: { model: string }) => s.model)).toEqual(['gpt-4o-2024-08-06', 'gpt-6.2-sol']);
    expect(await fs.readFile(path.join(reportDir, 'report.md'), 'utf8')).toContain('# Persona conversation report');
    // A P1 run file other than the one the set was emitted from.
    const other = path.join(tmp, 'run-P1-other.json');
    await fs.writeFile(other, JSON.stringify(syntheticRun('P1', packSha, (scriptId, turn) => `Another reply ${turn} of ${scriptId}.`)));
    errors = await quietly(() =>
      cli('report', '--pack', packDir, '--sealed', path.join(judging, 'sealed.json'), '--answers', ...answerFiles, '--run', runFiles[0]!, other, runFiles[2]!, runFiles[3]!, '--out', path.join(tmp, 'report-2')),
    );
    expect(process.exitCode).toBe(2);
    expect(errors).toContain('not the P1 run sealed.json was emitted from');

    // Dry run files: each arm's run of the dry script, from this pack, under its scored run's settings.
    let n = 0;
    const dryFile = async (arm: PersonaArm, edit?: (run: PersonaRunFile) => void) => {
      const run = syntheticRun(arm, packSha, plain(arm));
      run.conversations = run.conversations.filter((c) => c.scriptId === 'script-1').map((c) => ({ ...c, scriptId: 'script-dry' }));
      edit?.(run);
      n += 1;
      const file = path.join(tmp, `dry-${arm}-${n}.json`);
      await fs.writeFile(file, JSON.stringify(run));
      return file;
    };
    const reportWithDry = (dry: string[], out: string) =>
      quietly(() => cli('report', '--pack', packDir, '--sealed', path.join(judging, 'sealed.json'), '--answers', ...answerFiles, '--run', ...runFiles, '--dry-run', ...dry, '--out', path.join(tmp, out)));
    process.exitCode = 0;
    const dryFiles = [await dryFile('P0'), await dryFile('P1'), await dryFile('P2'), await dryFile('P4')];
    errors = await reportWithDry(dryFiles, 'report-dry');
    expect(process.exitCode ?? 0, errors).toBe(0);
    expect(JSON.parse(await fs.readFile(path.join(tmp, 'report-dry', 'report.json'), 'utf8')).gates.dryFromScored).toBe(false);
    const refusedDry = async (file: string, reason: string) => {
      process.exitCode = 0;
      const lines = await reportWithDry([dryFiles[0]!, file, dryFiles[2]!, dryFiles[3]!], `report-${n}`);
      expect(process.exitCode, reason).toBe(2);
      expect(lines).toContain(reason);
      expect(existsSync(path.join(tmp, `report-${n}`))).toBe(false);
    };
    // From another pack, under another cap, and a scored run given as a dry one: never read as the dry check.
    await refusedDry(await dryFile('P1', (run) => (run.pins.packSha256 = sha('another pack'))), 'made from pack');
    await refusedDry(await dryFile('P1', (run) => (run.config.maxTokens = 400)), 'its maxTokens is 400');
    await refusedDry(runFiles[1]!, "holds none of the pack's dry scripts");
    // A dry run of another build (another release, another driver version) never stands for the scored run's checks.
    await refusedDry(await dryFile('P1', (run) => (run.pins.agentos = '9.9.9')), 'made on @framers/agentos 9.9.9');
    await refusedDry(await dryFile('P1', (run) => (run.pins.driverVersion = 'other-driver/2')), 'its driver version is other-driver/2');

    // The dry stage end to end: the set emitted from the dry runs holds the dry conversation's items, a seat grades
    // them, and the report reads the dry runs throughout, its costs from their booked attempts.
    process.exitCode = 0;
    const booked = (run: PersonaRunFile) => {
      run.conversations[0]!.tries[0]!.bookedUsd = 0.004;
      run.conversations[0]!.tries[0]!.embeddingUsd = 0.0002;
    };
    const dryCosted = [await dryFile('P0', booked), await dryFile('P1', booked), await dryFile('P2', booked), await dryFile('P4', booked)];
    const dryJudging = path.join(tmp, 'judging-dry');
    errors = await quietly(() => cli('emit', '--pack', packDir, '--run', ...dryCosted, '--order-seed', ORDER_SEED, '--repeat-seed', REPEAT_SEED, '--out', dryJudging));
    expect(process.exitCode ?? 0, errors).toBe(0);
    const drySealed = JSON.parse(await fs.readFile(path.join(dryJudging, 'sealed.json'), 'utf8'));
    expect(drySealed.stage).toBe('dry');
    const dryKinds = Object.values(drySealed.items as Record<string, { kind: string; scriptId?: string }>).filter((i) => i.scriptId === 'script-dry').map((i) => i.kind);
    for (const kind of ['recall', 'false-premise', 'flag', 'pair']) expect(dryKinds, kind).toContain(kind);
    errors = await quietly(() => cli('judge', '--items', dryJudging, '--judge-provider', 'openai', '--judge-model', 'gpt-4o-2024-08-06', '--out', path.join(tmp, 'answers-dry')));
    expect(process.exitCode ?? 0, errors).toBe(0);
    const dryAnswers = path.join(tmp, 'answers-dry', answersFileName('openai', 'gpt-4o-2024-08-06', drySealed.setSha256));
    const dryReportDir = path.join(tmp, 'report-dry-stage');
    errors = await quietly(() =>
      cli('report', '--pack', packDir, '--sealed', path.join(dryJudging, 'sealed.json'), '--answers', dryAnswers, '--run', ...dryCosted, '--dry-run', ...dryCosted, '--out', dryReportDir),
    );
    expect(process.exitCode ?? 0, errors).toBe(0);
    const dryReport = JSON.parse(await fs.readFile(path.join(dryReportDir, 'report.json'), 'utf8'));
    expect(dryReport.stage).toBe('dry');
    expect(dryReport.gates.mechanics.lines.find((l: { line: string }) => l.line === 'P1: conversations completed').detail).toBe('1 of 1');
    for (const arm of ['P0', 'P1', 'P2', 'P4']) {
      expect(dryReport.costs.arms[arm].subjectUsd, arm).toBeCloseTo(0.004, 10);
      expect(dryReport.costs.arms[arm].embeddingUsd, arm).toBeCloseTo(0.0002, 10);
      expect(dryReport.costs.arms[arm].perConversation.mean, arm).toBeCloseTo(0.0042, 10);
    }
    expect(await fs.readFile(path.join(dryReportDir, 'report.md'), 'utf8')).toContain('# Persona conversation report: the dry run');
    // Without --dry-run, a dry set's own runs stand for its checks 1 to 3: no scored run stood in.
    const noDryFlag = path.join(tmp, 'report-dry-stage-2');
    errors = await quietly(() => cli('report', '--pack', packDir, '--sealed', path.join(dryJudging, 'sealed.json'), '--answers', dryAnswers, '--run', ...dryCosted, '--out', noDryFlag));
    expect(process.exitCode ?? 0, errors).toBe(0);
    expect(JSON.parse(await fs.readFile(path.join(noDryFlag, 'report.json'), 'utf8')).gates.dryFromScored).toBe(false);

    // An A/A run must be a second run of P1, never the P1 run file itself.
    process.exitCode = 0;
    errors = await quietly(() => cli('emit', '--pack', packDir, '--run', ...runFiles, '--aa-run', runFiles[1]!, '--order-seed', ORDER_SEED, '--repeat-seed', REPEAT_SEED, '--out', path.join(tmp, 'judging-aa')));
    expect(process.exitCode).toBe(2);
    expect(errors).toContain('the P1 run file itself');
  });
});

describe('the effective candidate cap (matched-delivery check 2)', () => {
  /** A cognitive record of 20 ranked candidates with a dense rank and `extra` lines no leg returned. */
  const capture = (extra: number) => ({
    candidates: [
      ...Array.from({ length: 20 }, (_, i) => ({ id: `t${i}`, ranks: { dense: i + 1 }, fusedScore: 1, outcome: i < 12 ? 'included' : 'left_out', tokens: 10 })),
      ...Array.from({ length: extra }, (_, i) => ({ id: `a${i}`, ranks: {}, fusedScore: 0, outcome: 'included', tokens: 10 })),
    ],
    legs: [{ leg: 'dense', ran: true, candidates: 20, ineligible: 0, ms: 1 }],
    budget: { requested: 2000, effective: 2000 },
  });

  it('counts the dense candidates apart from the graph associations and the involuntary memory', () => {
    // Two association lines on a turn: 22 listed, 20 dense.
    expect(candidatesOf(capture(2), undefined, 0)).toMatchObject({ source: 'memoryRecall', recalled: 22, kept: 14, dense: 20, denseLeg: 20, budget: 2000 });
    // A record with no ranks gives no dense count; the store gives none.
    expect(candidatesOf({ candidates: [{ id: 'x', outcome: 'included' }] }, undefined, 0)?.dense).toBeNull();
    expect(candidatesOf(undefined, [{ candidates: [{ kept: true }, { kept: false }] }], 0)).toMatchObject({ source: 'storeRecall', recalled: 2, kept: 1, dense: null });
  });

  /** An arm's run whose session-2 turns record `candidates` (by turn). */
  const withCandidates = (arm: PersonaArm, of: (turn: number) => Record<string, unknown> | null) => {
    const run = syntheticRun(arm, PACK_SHA, plain(arm));
    for (const c of run.conversations) for (const t of c.tries) for (const turn of t.turns) turn.candidates = of(turn.turn) as never;
    return run;
  };
  const memory = (recalled: number, dense: number | null) => ({ source: 'memoryRecall', recalled, kept: 10, dense, denseLeg: dense, budget: 2000 });
  const store = (recalled: number) => ({ source: 'storeRecall', recalled, kept: 10, dense: null, denseLeg: null, budget: null });

  it("holds P2's and P4's cap on the dense count, though a turn lists 22 candidates", () => {
    for (const arm of ['P2', 'P4'] as const) {
      const run = withCandidates(arm, (turn) => memory(turn === 10 ? 22 : 20, 20));
      const { delivery } = armRecordsOf(run);
      expect(delivery.capHeld, arm).toBe(true);
      expect(delivery.cap).toEqual({ counted: 'dense', turns: 16, missing: 0, max: 20 });
      // The dense count is what decides: 19 at most fails, as does a turn with no dense count.
      expect(armRecordsOf(withCandidates(arm, () => memory(22, 19))).delivery.capHeld, arm).toBe(false);
      expect(armRecordsOf(withCandidates(arm, (turn) => memory(20, turn === 12 ? null : 20))).delivery.capHeld, arm).toBe(false);
    }
  });

  it('refuses a P2 or P4 run file made before the dense count was recorded', () => {
    const old = withCandidates('P2', () => ({ source: 'memoryRecall', recalled: 20, kept: 10, budget: 2000 }));
    expect(runFileCapProblem(old)).toContain('record no dense candidate count');
    expect(runFileCapProblem(withCandidates('P2', () => memory(20, 20)))).toBeNull();
    // A record with no ranks keeps `dense: null`: read as missing by check 2, never refused as an old file.
    expect(runFileCapProblem(withCandidates('P4', () => memory(20, null)))).toBeNull();
    expect(runFileCapProblem(withCandidates('P1', () => ({ source: 'storeRecall', recalled: 20, kept: 10, budget: null })))).toBeNull();
  });

  it("fails P1's cap on a turn with no recalled count instead of reading it as 0", () => {
    expect(armRecordsOf(withCandidates('P1', () => store(20))).delivery.capHeld).toBe(true);
    expect(armRecordsOf(withCandidates('P1', () => store(21))).delivery.capHeld).toBe(false);
    const missing = armRecordsOf(withCandidates('P1', (turn) => (turn === 11 ? null : store(20)))).delivery;
    expect(missing.capHeld).toBe(false);
    expect(missing.cap).toMatchObject({ counted: 'recalled', missing: 2 });
    // An arm with no session-2 turn recorded at all has shown no cap.
    const none = withCandidates('P1', () => store(20));
    for (const c of none.conversations) c.completed = false;
    expect(armRecordsOf(none).delivery.capHeld).toBe(false);
    // The floor has no cap to hold.
    expect(armRecordsOf(withCandidates('P0', () => null)).delivery.capHeld).toBe(true);
  });
});

describe('persona report, the conversations it reads', () => {
  it('measures delivery on the scripts every arm completed, and costs on the conversations asked for', () => {
    const tokens: Record<string, number> = { 'script-1': 100, 'script-2': 300 };
    const sized = (arm: PersonaArm) => {
      const run = syntheticRun(arm, PACK_SHA, plain(arm));
      for (const c of run.conversations) {
        for (const t of c.tries) {
          t.bookedUsd = c.scriptId === 'script-1' ? 0.01 : 0.02;
          t.embeddingUsd = 0.001;
          for (const turn of t.turns) turn.wireMemory = { ...turn.wireMemory, tokens: tokens[c.scriptId]! };
        }
      }
      return run;
    };
    const p1 = sized('P1');
    const p2 = sized('P2');
    // P2 did not complete script-2, so the paired tests never read it: neither do the delivery checks.
    p2.conversations[1]!.completed = false;
    const scored = new Set(['script-1', 'script-2']);
    const cohort = completedCohort([p1, p2], scored);
    expect([...cohort]).toEqual(['script-1']);
    expect(armRecordsOf(p1, undefined, scored, cohort).delivery.meanTokens).toBe(100);
    expect(armRecordsOf(p1, undefined, scored).delivery.meanTokens).toBe(200);
    // Mechanics read every scored conversation.
    expect(armRecordsOf(p1, undefined, scored, cohort).mechanics.conversations).toBe(2);
    // The subject and embedding cost of the conversations asked for, never the whole run's.
    p1.costs.readerUsd = 99;
    const one = armRecordsOf(p1, undefined, new Set(['script-2'])).costs;
    expect(one.subjectUsd).toBeCloseTo(0.02, 10);
    expect(one.embeddingUsd).toBeCloseTo(0.001, 10);
  });
});
