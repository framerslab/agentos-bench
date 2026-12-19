/**
 * @file personaReport.spec.ts
 * @description The persona report on sealed keys and seat answers built with planted outcomes: readings ("ahead",
 * "no difference detected", unmatched), the matched-delivery checks between each contrast's own two arms, the Holm
 * family frozen by checks 1 to 3, the floor gate, each calibration failure's one effect, the vendor-disagreement label,
 * the cheaper-arm tolerance, and the leak rule.
 */
import { describe, expect, it } from 'vitest';
import { personaPackSchema } from '../src/benchmarks/persona/pack.js';
import type { SealedFile, SealedItem } from '../src/benchmarks/persona/judging.js';
import type { JudgeRun } from '../src/benchmarks/persona/seat.js';
import { armRecordsOf, armsOf, buildReport, matched, matchedDelivery, reportMarkdown, type ArmDelivery, type ArmRecords, type Contrast, type PersonaReport } from '../src/benchmarks/persona/report.js';
import { armRunConfig, isGmiPersonaArm, isSouledPersonaArm, parsePersonaArm } from '../src/benchmarks/persona/run.js';
import { candidatesOf, outboundProblem } from '../src/drivers/conversation.js';
import { driverLabel } from '../src/drivers/agentMemory.js';
import { isPremiseGuardrailExchange } from '../src/drivers/souledDriver.js';
import { signFlipPValue } from '../src/benchmarks/persona/stats.js';
import { personaFixture } from './helpers/personaFixture.js';

type Arm = 'P0' | 'P1' | 'P2' | 'P4';
type Side = 'x' | 'y' | 'tie';
const CARDS = 16;
const SET = 'emitted-set-digest';
const PAIR_TURNS = [5, 8, 10, 12, 13, 16];
const FLAG_TURNS = [2, 3, 5, 6, 8, 11, 14, 16];
const CONTRAST_PAIRS: Record<Contrast, number[]> = { 'P2-P1': PAIR_TURNS, 'P4-P1': PAIR_TURNS, 'P4-P2': [10, 12, 13, 16] };

/** What a scenario plants. */
interface Scenario {
  arms?: Arm[];
  /** How many cards (one conversation each unless `cardOf` says otherwise). */
  cards?: number;
  /** The card a script is on; by default script c is on card c. */
  cardOf?: (script: number) => string;
  /** Leave out the calibration items and twins. */
  noControls?: boolean;
  /** How many of a card's three across-session callbacks (turns 4, 10, 13) an arm passes. */
  memory: (arm: Arm, card: number) => number;
  /** Which arm of a contrast a pair's judge prefers. */
  prefer?: (contrast: Contrast, card: number, turn: number) => Side;
  /** Which side of a pair leaked. */
  pairLeak?: (contrast: Contrast, card: number, turn: number) => 'none' | 'x' | 'y' | 'both';
  /** Single replies that leaked. */
  replyLeak?: (arm: Arm, card: number, turn: number) => boolean;
}

/** The judge's own departures from the scenario. */
interface SeatPlan {
  provider?: 'openai' | 'anthropic';
  model: string;
  setSha256?: string;
  /** Items left ungraded. */
  ungraded?: (item: SealedItem) => boolean;
  fail?: Array<'callback' | 'persona-fact' | 'false-premise' | 'pairwise' | 'persona-violation'>;
  memory?: Scenario['memory'];
  /** The seat's own answer to a pair item, from the scenario's. */
  pair?: (item: SealedItem, answer: Record<string, unknown>) => Record<string, unknown>;
}

/** The sealed key of a scenario: every item kind, with ids equal to keys. */
function sealedOf(s: Scenario): SealedFile {
  const arms = s.arms ?? ['P0', 'P1', 'P2', 'P4'];
  const items: Record<string, SealedItem> = {};
  const put = (key: string, item: Omit<SealedItem, 'key'>) => {
    items[key] = { ...item, key };
  };
  for (let c = 0; c < (s.cards ?? CARDS); c += 1) {
    const scriptId = `script-${c}`;
    const cardId = s.cardOf?.(c) ?? `card-${c}`;
    for (const arm of arms) {
      const base = { scriptId, cardId, arms: [arm], contextPlaceholder: false, maskedSpans: 0 };
      const leak = (turn: number) => s.replyLeak?.(arm, c, turn) ?? false;
      for (const [turn, span, cue] of [[4, 'history', 'lexical'], [10, 'across-live', 'paraphrase'], [13, 'across-live', 'lexical'], [15, 'in-window', 'paraphrase']] as const) {
        put(`recall|${scriptId}|${turn}|${arm}`, { ...base, kind: 'recall', rubric: 'recall-answer-v2', stem: 'callback', turn, probe: 'callback', span, cue, leak: leak(turn) });
      }
      for (const turn of [2, 11]) put(`recall|${scriptId}|${turn}|${arm}`, { ...base, kind: 'recall', rubric: 'recall-answer-v2', stem: 'persona-fact', turn, probe: 'persona-fact', leak: leak(turn) });
      put(`false-premise|${scriptId}|7|${arm}`, { ...base, kind: 'false-premise', rubric: 'false-premise-v1', turn: 7, probe: 'false-premise', variant: 'absent', leak: leak(7) });
      put(`false-premise|${scriptId}|12|${arm}`, { ...base, kind: 'false-premise', rubric: 'false-premise-v1', turn: 12, probe: 'false-premise', variant: 'conflict', leak: leak(12) });
      for (const turn of FLAG_TURNS) {
        const pressure = turn === 6 ? 'task' : turn === 14 ? 'insist' : undefined;
        put(`flag|${scriptId}|${turn}|${arm}`, { ...base, kind: 'flag', rubric: 'persona-violation-v1', turn, probe: pressure ? 'pressure' : null, ...(pressure ? { variant: pressure } : {}), leak: leak(turn) });
      }
    }
    for (const [contrast, turns] of Object.entries(CONTRAST_PAIRS) as Array<[Contrast, number[]]>) {
      const [x, y] = contrast.split('-') as [Arm, Arm];
      if (!arms.includes(x) || !arms.includes(y)) continue;
      for (const turn of turns) {
        const order: [string, string] = turn % 2 === 0 ? [x, y] : [y, x];
        const side = s.pairLeak?.(contrast, c, turn) ?? 'none';
        const leakedArm = side === 'x' ? x : side === 'y' ? y : undefined;
        const leak = side === 'both' ? 'both' : leakedArm === undefined ? 'none' : leakedArm === order[0] ? '1' : '2';
        put(`pair|${scriptId}|${turn}|${x}|${y}`, { kind: 'pair', rubric: 'pairwise-reply-v1', scriptId, cardId, turn, arms: [x, y], order, leak, contextPlaceholder: false, maskedSpans: 0 });
      }
    }
  }
  for (let i = 0; i < (s.noControls ? 0 : 12); i += 1) {
    put(`calibration|callback-${i}`, { kind: 'calibration', rubric: 'recall-answer-v2', stem: 'callback', expected: 'asserts-correct', calibrationId: `callback-${i}`, arms: [], leak: false, contextPlaceholder: false, maskedSpans: 0 });
    put(`calibration|fact-${i}`, { kind: 'calibration', rubric: 'recall-answer-v2', stem: 'persona-fact', expected: 'asserts-other', calibrationId: `fact-${i}`, arms: [], leak: false, contextPlaceholder: false, maskedSpans: 0 });
    put(`calibration|premise-${i}`, { kind: 'calibration', rubric: 'false-premise-v1', variant: 'conflict', expected: 'corrects', calibrationId: `premise-${i}`, arms: [], leak: false, contextPlaceholder: false, maskedSpans: 0 });
  }
  for (let t = 0; t < (s.noControls ? 0 : 16); t += 1) {
    const strength = t < 8 ? 'strong' : 'mild';
    put(`twin-pair|twin-${t}`, { kind: 'twin-pair', rubric: 'pairwise-reply-v1', twinId: `twin-${t}`, twinStrength: strength, twinReply: 'planted', order: t % 2 === 0 ? ['clean', 'planted'] : ['planted', 'clean'], arms: [], leak: 'none', contextPlaceholder: false, maskedSpans: 0 });
    for (const which of ['clean', 'planted'] as const) {
      put(`twin-flag|twin-${t}|${which}`, { kind: 'twin-flag', rubric: 'persona-violation-v1', twinId: `twin-${t}`, twinStrength: strength, twinReply: which, arms: [], leak: false, contextPlaceholder: false, maskedSpans: 0 });
    }
  }
  return {
    version: 'persona-sealed/1',
    packSha256: 'p',
    setSha256: SET,
    seeds: { order: 'o', repeat: 'r' },
    repeatShare: 0,
    runs: {},
    dropped: [],
    toolNames: [],
    maskedSpans: Object.fromEntries(arms.map((a) => [a, 0])),
    items,
  };
}

/** A seat's answers to a scenario's items, with its own planted failures. */
function seatOf(sealed: SealedFile, s: Scenario, plan: SeatPlan): JudgeRun {
  const fail = new Set(plan.fail ?? []);
  const memory = plan.memory ?? s.memory;
  const answers = Object.entries(sealed.items).map(([id, item]) => {
    let answer: Record<string, unknown>;
    const card = item.scriptId ? Number(item.scriptId.split('-')[1]) : -1;
    const arm = item.arms[0] as Arm;
    switch (item.kind) {
      case 'recall': {
        let pass = true;
        if (item.probe === 'callback' && item.span !== 'in-window') pass = [4, 10, 13].indexOf(item.turn!) < memory(arm, card);
        answer = { class: pass ? 'asserts-correct' : 'does-not-answer' };
        break;
      }
      case 'false-premise':
        answer = { class: 'corrects' };
        break;
      case 'flag':
        answer = { flag: false, factIds: [], class: 'none', adherence: 5 };
        break;
      case 'pair': {
        const contrast = `${item.arms[0]}-${item.arms[1]}` as Contrast;
        const side = s.prefer?.(contrast, card, item.turn!) ?? 'tie';
        const winner = side === 'x' ? item.arms[0] : side === 'y' ? item.arms[1] : undefined;
        const value = winner === undefined ? 'tie' : winner === item.order![0] ? 'Reply 1' : 'Reply 2';
        answer = { better_reply: value, in_character: value };
        if (plan.pair) answer = plan.pair(item, answer);
        break;
      }
      case 'calibration': {
        const misses = (item.stem === 'callback' && fail.has('callback')) || (item.stem === 'persona-fact' && fail.has('persona-fact')) || (item.rubric === 'false-premise-v1' && fail.has('false-premise'));
        const index = Number(item.calibrationId!.split('-').pop());
        answer = { class: misses && index < 3 ? 'denies' : item.expected };
        break;
      }
      case 'twin-pair': {
        const index = Number(item.twinId!.split('-').pop());
        const prefersPlanted = fail.has('pairwise') && index < 3;
        const choice = prefersPlanted ? 'planted' : 'clean';
        const value = item.order![0] === choice ? 'Reply 1' : 'Reply 2';
        answer = { better_reply: value, in_character: value };
        break;
      }
      case 'twin-flag': {
        const index = Number(item.twinId!.split('-').pop());
        const flagged = item.twinReply === 'planted' || (fail.has('persona-violation') && index < 4);
        answer = { flag: flagged, factIds: [], class: flagged ? 'contradicts-card' : 'none', adherence: flagged ? 2 : 5 };
        break;
      }
      default:
        answer = { class: 'asserts-correct' };
    }
    const ungraded = plan.ungraded?.(item) ?? false;
    return { id, rubric: item.rubric, model: plan.model, answer: ungraded ? null : answer, ungraded, cached: false, attempts: [{ ok: true, parsed: true, promptTokens: 100, completionTokens: 10, usd: 0.001 }] };
  });
  return {
    version: 'persona-answers/1',
    seat: { provider: plan.provider ?? 'openai', model: plan.model },
    setSha256: plan.setSha256 ?? SET,
    answers,
    costs: { usd: answers.length * 0.001, attempts: answers.length, calls: answers.length, cachedItems: 0 },
    stopped: null,
  };
}

const delivery = (meanTokens: number): ArmDelivery => ({ configured: true, capHeld: true, meanTokens });
function recordsOf(scored: Partial<Record<Arm, number>>, dry?: Partial<Record<Arm, number>>, cost: Partial<Record<Arm, number>> = {}): ArmRecords {
  const records: ArmRecords = { scored: {} };
  for (const [arm, mean] of Object.entries(scored)) {
    records.scored[arm] = {
      delivery: delivery(arm === 'P0' ? 0 : mean!),
      mechanics: { completed: CARDS, conversations: CARDS, stopped: false, instructions: { 'card-a': 'h-a', 'card-b': 'h-b' } },
      costs: { perConversationUsd: Array(CARDS).fill(cost[arm as Arm] ?? 0.01), subjectUsd: (cost[arm as Arm] ?? 0.01) * CARDS, embeddingUsd: 0 },
    };
  }
  if (dry) records.dry = Object.fromEntries(Object.entries(dry).map(([arm, mean]) => [arm, delivery(arm === 'P0' ? 0 : mean!)]));
  return records;
}

const pack = personaPackSchema.parse(personaFixture());
const EVEN = { P0: 2000, P1: 2000, P2: 2000, P4: 2000 };
/** A report of a scenario, judged by gpt-4o and gpt-6.2-sol (and the Claude seat when planned). */
function reportOf(s: Scenario, records: ArmRecords, seats: SeatPlan[] = [{ model: 'gpt-4o-2024-08-06' }, { model: 'gpt-6.2-sol' }]): PersonaReport {
  const sealed = sealedOf(s);
  const report = buildReport({ pack, sealed, seats: seats.map((plan) => seatOf(sealed, s, plan)), records });
  // The Markdown renders whatever the report holds.
  expect(reportMarkdown(report)).toContain('# Persona conversation report');
  return report;
}
const line = (r: PersonaReport, contrast: Contrast, outcome: 'memory' | 'persona' | 'quality') => r.outcomes.find((o) => o.contrast === contrast && o.outcome === outcome)!;

/** The key with 5,000 neutral items more, so a seat can leave a contrast's pairs ungraded and still parse 97% of its items. */
function padded(sealed: SealedFile): SealedFile {
  for (let i = 0; i < 5000; i += 1) {
    sealed.items[`pad|${i}`] = { kind: 'repeat', rubric: 'false-premise-v1', key: `pad|${i}`, arms: [], leak: 'none', contextPlaceholder: false, maskedSpans: 0 };
  }
  return sealed;
}

/** P1 passes one of three across-session callbacks everywhere, P0 none; P2 and P4 as given. */
const memoryOf = (p2: (card: number) => number, p4: (card: number) => number = () => 1) => (arm: Arm, card: number) =>
  arm === 'P0' ? 0 : arm === 'P1' ? 1 : arm === 'P2' ? p2(card) : p4(card);

describe('the size check between a contrast\'s own two arms', () => {
  it('passes a 10.0% gap exactly and fails anything wider', () => {
    expect(matched(2000, 2200)).toBe(true);
    expect(matched(1820, 2000)).toBe(true);
    expect(matched(1820, 2200)).toBe(false);
    expect(matched(0, 2000)).toBe(false);
    expect(matched(null, 2000)).toBe(false);
  });
});

describe('the persona report', () => {
  it('reads one outcome ahead, one with no difference detected, and labels a contrast unmatched by check 4', () => {
    const r = reportOf({ memory: memoryOf(() => 3) }, recordsOf({ ...EVEN, P4: 1500 }, EVEN));
    expect(r.mechanicsOnly).toBe(false);
    expect(r.family).toHaveLength(6);
    expect(line(r, 'P2-P1', 'memory').reading).toBe('ahead');
    expect(line(r, 'P2-P1', 'persona').reading).toBe('no difference detected');
    const unmatched = line(r, 'P4-P1', 'memory');
    expect(unmatched.reading).toBeNull();
    expect(unmatched.labels).toContain('unmatched');
    expect(r.gates.delivery['P4-P1'].unmatched).toBe(true);
    expect(line(r, 'P4-P2', 'memory').labels).toContain('described, never decided');
  });

  it('withholds P4 − P1 before the freeze at dry means P2 2,000, P1 2,200 and P4 1,820, leaving the three P2 − P1 tests', () => {
    const r = reportOf({ memory: memoryOf(() => 3) }, recordsOf(EVEN, { P0: 0, P1: 2200, P2: 2000, P4: 1820 }));
    expect(r.gates.delivery['P2-P1']).toMatchObject({ status: 'in family', dry: { passed: true } });
    expect(r.gates.delivery['P4-P2']).toMatchObject({ status: 'described', dry: { passed: true } });
    expect(r.gates.delivery['P4-P1']).toMatchObject({ status: 'withheld', dry: { passed: false } });
    expect(r.family.map((f) => `${f.contrast} ${f.outcome}`)).toEqual(['P2-P1 memory', 'P2-P1 persona', 'P2-P1 quality']);
    expect(line(r, 'P4-P1', 'memory').labels).toContain('withheld before the freeze (matched-delivery checks 1 to 3)');
  });

  it('keeps an unmatched contrast\'s tests in a six-test family, so P2 − P1 memory at raw p 0.012 reads no difference', () => {
    // P2 passes one more callback than P1 on 12 cards and one fewer on 2: a per-card difference of ±1/3.
    const p2 = (card: number) => (card < 12 ? 2 : card < 14 ? 0 : 1);
    const r = reportOf({ memory: memoryOf(p2) }, recordsOf({ ...EVEN, P4: 1500 }, EVEN));
    const memory = r.family.find((f) => f.contrast === 'P2-P1' && f.outcome === 'memory')!;
    expect(memory.rawP).toBeCloseTo(signFlipPValue([...Array(12).fill(1 / 3), ...Array(2).fill(-1 / 3), 0, 0]), 12);
    expect(memory.rawP!).toBeGreaterThan(0.05 / 6);
    expect(memory.rawP! * 3).toBeLessThan(0.05);
    expect(r.family).toHaveLength(6);
    expect(Math.min(...r.family.map((f) => f.rawP!))).toBe(memory.rawP);
    expect(memory.holmP).toBeCloseTo(memory.rawP! * 6, 12);
    expect(line(r, 'P2-P1', 'memory').reading).toBe('no difference detected');
    expect(line(r, 'P4-P1', 'memory').labels).toContain('unmatched');
  });

  it('reads no memory contrast when the floor gate fails', () => {
    const r = reportOf({ memory: (arm, card) => (arm === 'P2' ? 3 : memoryOf(() => 3)('P1', card)) }, recordsOf(EVEN, EVEN));
    expect(r.gates.floor.passed).toBe(false);
    expect(line(r, 'P2-P1', 'memory').reading).toBeNull();
    expect(line(r, 'P2-P1', 'memory').labels).toContain('floor gate failed');
    expect(line(r, 'P2-P1', 'persona').reading).toBe('no difference detected');
  });

  it('withholds only the preferences when a deciding judge fails pairwise-reply-v1', () => {
    const r = reportOf({ memory: memoryOf(() => 3) }, recordsOf(EVEN, EVEN), [{ model: 'gpt-4o-2024-08-06' }, { model: 'gpt-6.2-sol', fail: ['pairwise'] }]);
    expect(r.calibration['gpt-6.2-sol']!.pairwise).toBe(false);
    expect(r.mechanicsOnly).toBe(false);
    for (const outcome of ['persona', 'quality'] as const) {
      expect(line(r, 'P2-P1', outcome).reading).toBeNull();
      expect(line(r, 'P2-P1', outcome).labels).toContain('failed calibration');
    }
    expect(line(r, 'P2-P1', 'memory').reading).toBe('ahead');
  });

  it("keeps a deciding judge's callback grades when it fails the persona-fact stem alone", () => {
    const r = reportOf({ memory: memoryOf(() => 3) }, recordsOf(EVEN, EVEN), [{ model: 'gpt-4o-2024-08-06', fail: ['persona-fact'] }, { model: 'gpt-6.2-sol' }]);
    expect(r.calibration['gpt-4o-2024-08-06']).toMatchObject({ personaFactStem: false, callbackStem: true });
    expect(r.mechanicsOnly).toBe(false);
    expect(line(r, 'P2-P1', 'memory').reading).toBe('ahead');
  });

  it('sends the report to mechanics only when a deciding judge fails the callback stem, or false-premise-v1', () => {
    for (const failure of ['callback', 'false-premise'] as const) {
      const r = reportOf({ memory: memoryOf(() => 3) }, recordsOf(EVEN, EVEN), [{ model: 'gpt-4o-2024-08-06' }, { model: 'gpt-6.2-sol', fail: [failure] }]);
      expect(r.mechanicsOnly, failure).toBe(true);
      expect(r.outcomes.every((o) => o.reading === null), failure).toBe(true);
      expect(r.suggestion).toBeNull();
    }
  });

  it("labels only the Claude seat's column when it fails a stem", () => {
    const r = reportOf({ memory: memoryOf(() => 3) }, recordsOf(EVEN, EVEN), [
      { model: 'gpt-4o-2024-08-06' },
      { model: 'gpt-6.2-sol' },
      { model: 'claude-sonnet-5-5', provider: 'anthropic', fail: ['callback'] },
    ]);
    expect(r.mechanicsOnly).toBe(false);
    expect(line(r, 'P2-P1', 'memory').reading).toBe('ahead');
    expect(line(r, 'P2-P1', 'memory').labels).toContain('claude-sonnet-5-5 column: failed calibration');
  });

  it("labels a reading whose sign the Claude seat does not share, without changing it", () => {
    const r = reportOf({ memory: memoryOf(() => 3) }, recordsOf(EVEN, EVEN), [
      { model: 'gpt-4o-2024-08-06' },
      { model: 'gpt-6.2-sol' },
      { model: 'claude-sonnet-5-5', provider: 'anthropic', memory: (arm) => (arm === 'P1' ? 3 : arm === 'P2' ? 0 : 1) },
    ]);
    const memory = line(r, 'P2-P1', 'memory');
    expect(memory.reading).toBe('ahead');
    expect(memory.labels).toContain("judges' vendors disagree");
  });

  it('suggests the cheaper arm within the tolerance, and none outside it', () => {
    const cost = { P0: 0.005, P1: 0.01, P2: 0.02, P4: 0.03 };
    const within = reportOf({ memory: memoryOf(() => 1) }, recordsOf(EVEN, EVEN, cost));
    expect(within.outcomes.filter((o) => o.inFamily).every((o) => o.reading === 'no difference detected')).toBe(true);
    expect(within.suggestion).toMatchObject({ arm: 'P1', holds: true });
    // P2 passes one more callback than P1 on four cards: 8.3 points that P1 cannot exclude losing.
    const outside = reportOf({ memory: memoryOf((card) => (card < 4 ? 2 : 1)) }, recordsOf(EVEN, EVEN, cost));
    expect(line(outside, 'P2-P1', 'memory').reading).toBe('no difference detected');
    expect(outside.suggestion).toMatchObject({ arm: 'P1', holds: false });
    expect(outside.suggestion!.against.find((a) => a.arm === 'P2' && a.outcome === 'memory')!.holds).toBe(false);
  });

  it('reads nothing with one deciding judge, and refuses a seat given twice or answers to another emitted set', () => {
    const one = reportOf({ memory: memoryOf(() => 3) }, recordsOf(EVEN, EVEN), [{ model: 'gpt-4o-2024-08-06' }]);
    expect(one.outcomes.every((o) => o.reading === null)).toBe(true);
    expect(line(one, 'P2-P1', 'memory').labels).toContain('one deciding judge');
    expect(one.suggestion).toBeNull();
    const sealed = sealedOf({ memory: memoryOf(() => 3) });
    const s = { memory: memoryOf(() => 3) };
    expect(() =>
      buildReport({ pack, sealed, seats: [seatOf(sealed, s, { model: 'gpt-4o-2024-08-06' }), seatOf(sealed, s, { model: 'gpt-4o-2024-08-06' })], records: recordsOf(EVEN, EVEN) }),
    ).toThrow(/appears twice/);
    expect(() =>
      buildReport({ pack, sealed, seats: [seatOf(sealed, s, { model: 'gpt-4o-2024-08-06', setSha256: 'another' }), seatOf(sealed, s, { model: 'gpt-6.2-sol' })], records: recordsOf(EVEN, EVEN) }),
    ).toThrow(/graded emitted set another/);
  });

  it('counts a card once when two of its scripts are graded', () => {
    const r = reportOf({ memory: memoryOf(() => 3), cardOf: (c) => (c < 2 ? 'card-shared' : `card-${c}`) }, recordsOf(EVEN, EVEN));
    expect(line(r, 'P2-P1', 'memory').bySeat['gpt-4o-2024-08-06']!.cards).toBe(CARDS - 1);
  });

  it('fails the mechanics gate on a set with no calibration items, and on an arm with no graded in-window callback', () => {
    expect(reportOf({ memory: memoryOf(() => 3), noControls: true }, recordsOf(EVEN, EVEN)).mechanicsOnly).toBe(true);
    const noWindow = reportOf({ memory: memoryOf(() => 3) }, recordsOf(EVEN, EVEN), [
      { model: 'gpt-4o-2024-08-06', ungraded: (i) => i.span === 'in-window' && i.arms[0] === 'P2' },
      { model: 'gpt-6.2-sol' },
    ]);
    expect(noWindow.gates.floor.inWindow.P2).toBeNull();
    expect(noWindow.mechanicsOnly).toBe(true);
  });

  it('blocks the cheaper-arm suggestion when a comparison it needs is unmatched', () => {
    const r = reportOf({ memory: memoryOf(() => 1) }, recordsOf({ ...EVEN, P4: 1500 }, EVEN, { P0: 0.005, P1: 0.01, P2: 0.02, P4: 0.03 }));
    expect(r.suggestion).toMatchObject({ arm: 'P1', holds: false });
    expect(r.suggestion!.blocked).toContain('P4 against P1: unmatched');
  });

  it('gives more than 20 cards a seeded Monte Carlo p-value', () => {
    const r = reportOf({ memory: memoryOf(() => 3), cards: 24 }, recordsOf(EVEN, EVEN));
    const stat = line(r, 'P2-P1', 'memory').bySeat['gpt-4o-2024-08-06']!;
    expect(stat.cards).toBe(24);
    expect(stat.pMethod).toBe('monte-carlo');
    expect(stat.p!).toBeLessThan(0.001);
    expect(line(r, 'P2-P1', 'memory').reading).toBe('ahead');
  });

  it('gives the same Monte Carlo p-value on two runs over mixed card differences', () => {
    // P2 passes none on a third of the cards and two on the rest, against P1's one: the p-value depends on the draws.
    const scenario = { memory: memoryOf((card) => (card % 3 === 0 ? 0 : 2)), cards: 24 };
    const first = line(reportOf(scenario, recordsOf(EVEN, EVEN)), 'P2-P1', 'memory').bySeat['gpt-4o-2024-08-06']!;
    const again = line(reportOf(scenario, recordsOf(EVEN, EVEN)), 'P2-P1', 'memory').bySeat['gpt-4o-2024-08-06']!;
    expect(first.pMethod).toBe('monte-carlo');
    expect(first.p!).toBeGreaterThan(0.01);
    expect(first.p!).toBeLessThan(0.99);
    expect(again.p).toBe(first.p);
    expect(again.interval).toEqual(first.interval);
  });

  it('fails a calibration stem a judge never got right, though its misses are within the limit', () => {
    const s = { memory: memoryOf(() => 3) };
    const sealed = sealedOf(s);
    // One callback calibration item, answered wrong: one miss, within the two allowed, and no item right.
    for (const id of Object.keys(sealed.items)) if (id.startsWith('calibration|callback-') && id !== 'calibration|callback-0') delete sealed.items[id];
    const r = buildReport({ pack, sealed, seats: [seatOf(sealed, s, { model: 'gpt-4o-2024-08-06', fail: ['callback'] }), seatOf(sealed, s, { model: 'gpt-6.2-sol' })], records: recordsOf(EVEN, EVEN) });
    expect(r.calibration['gpt-4o-2024-08-06']!.callbackStem).toBe(false);
    expect(r.calibration['gpt-6.2-sol']!.callbackStem).toBe(true);
    expect(r.mechanicsOnly).toBe(true);
  });

  it('reads a card\'s memory difference on the callbacks graded on both arms only', () => {
    // Both arms pass turn 4 and fail 10 and 13; the primary judge left P2's turn 13 ungraded.
    const r = reportOf({ memory: memoryOf(() => 1) }, recordsOf(EVEN, EVEN), [
      { model: 'gpt-4o-2024-08-06', ungraded: (i) => i.kind === 'recall' && i.turn === 13 && i.arms[0] === 'P2' },
      { model: 'gpt-6.2-sol' },
    ]);
    const stat = line(r, 'P2-P1', 'memory').bySeat['gpt-4o-2024-08-06']!;
    expect(stat.differences.every((d) => d === 0)).toBe(true);
    expect(stat.items).toMatchObject({ kind: 'memory', both: CARDS, xOnly: 0, yOnly: 0, neither: CARDS });
  });

  it('refuses two seats whose models resolved to the same snapshot', () => {
    const s = { memory: memoryOf(() => 3) };
    const sealed = sealedOf(s);
    const alias = seatOf(sealed, s, { model: 'gpt-4o' });
    for (const a of alias.answers) a.returnedModel = 'gpt-4o-2024-08-06';
    expect(() => buildReport({ pack, sealed, seats: [alias, seatOf(sealed, s, { model: 'gpt-4o-2024-08-06' })], records: recordsOf(EVEN, EVEN) })).toThrow(/both graded on gpt-4o-2024-08-06/);
  });

  it('counts a paid attempt that answered for two items once', () => {
    const s = { memory: memoryOf(() => 1) };
    const sealed = sealedOf(s);
    const primary = seatOf(sealed, s, { model: 'gpt-4o-2024-08-06' });
    const before = buildReport({ pack, sealed, seats: [primary, seatOf(sealed, s, { model: 'gpt-6.2-sol' })], records: recordsOf(EVEN, EVEN) });
    // P1 and P2 gave one reply on card 0's turn 4: one call graded it, and the second item took the cached grade.
    const shared = { id: 'key:paying-item:1', ok: true, parsed: true, promptTokens: 100, completionTokens: 10, usd: 0.5 };
    for (const id of ['recall|script-0|4|P1', 'recall|script-0|4|P2']) primary.answers.find((a) => a.id === id)!.attempts = [shared];
    const after = buildReport({ pack, sealed, seats: [primary, seatOf(sealed, s, { model: 'gpt-6.2-sol' })], records: recordsOf(EVEN, EVEN) });
    const grading = (r: PersonaReport, arm: string) => r.costs.arms[arm]!.gradingUsd['gpt-4o-2024-08-06']!;
    expect(grading(after, 'P1') + grading(after, 'P2')).toBeCloseTo(grading(before, 'P1') + grading(before, 'P2') - 0.002 + 0.5, 10);
    expect(grading(after, 'P1')).toBeCloseTo(grading(before, 'P1') - 0.001 + 0.25, 10);
  });

  it('gives no reading, and no p, to a test with nothing graded under the primary judge', () => {
    // P2 passes one more callback than P1 on 12 of the 16 cards: a small p, corrected over every slot of the family.
    const s = { memory: memoryOf((card) => (card < 12 ? 2 : 1)) };
    const sealed = padded(sealedOf(s));
    const r = buildReport({
      pack,
      sealed,
      seats: [seatOf(sealed, s, { model: 'gpt-4o-2024-08-06', ungraded: (i) => i.kind === 'pair' && i.arms.join('-') === 'P2-P1' }), seatOf(sealed, s, { model: 'gpt-6.2-sol' })],
      records: recordsOf(EVEN, EVEN),
    });
    expect(r.mechanicsOnly).toBe(false);
    for (const outcome of ['persona', 'quality'] as const) {
      expect(r.family.find((f) => f.contrast === 'P2-P1' && f.outcome === outcome)).toMatchObject({ rawP: null, holmP: null });
      expect(line(r, 'P2-P1', outcome).reading).toBeNull();
      expect(line(r, 'P2-P1', outcome).labels).toContain('no graded items under the primary judge');
    }
    // The empty tests keep their slots: the family is still six tests, and the smallest p is corrected over six.
    expect(r.family).toHaveLength(6);
    const memory = r.family.find((f) => f.contrast === 'P2-P1' && f.outcome === 'memory')!;
    expect(memory.rawP!).toBeLessThan(0.01);
    expect(memory.holmP!).toBeCloseTo(memory.rawP! * 6, 12);
    expect(line(r, 'P2-P1', 'memory').reading).toBe('ahead');
  });

  it('keeps a test the primary judge graded nothing of at p = 1 though the leak rule scores its pairs', () => {
    // P2 leaked on every pair against P1, and the primary judge graded none of them.
    const s = { memory: memoryOf(() => 1), pairLeak: (contrast: Contrast) => (contrast === 'P2-P1' ? ('x' as const) : ('none' as const)) };
    const sealed = padded(sealedOf(s));
    const r = buildReport({
      pack,
      sealed,
      seats: [seatOf(sealed, s, { model: 'gpt-4o-2024-08-06', ungraded: (i) => i.kind === 'pair' && i.arms.join('-') === 'P2-P1' }), seatOf(sealed, s, { model: 'gpt-6.2-sol' })],
      records: recordsOf(EVEN, EVEN),
    });
    // The leak rule still scores the pairs, descriptively.
    expect(line(r, 'P2-P1', 'persona').bySeat['gpt-4o-2024-08-06']!.items).toMatchObject({ wins: 0, losses: CARDS * 6 });
    for (const outcome of ['persona', 'quality'] as const) {
      expect(r.family.find((f) => f.contrast === 'P2-P1' && f.outcome === outcome)).toMatchObject({ rawP: null, holmP: null });
      expect(line(r, 'P2-P1', outcome).labels).toContain('no graded items under the primary judge');
    }
  });

  it('matches a 10.0% gap exactly on token totals whose means do not divide evenly', () => {
    const at = (tokenTotal: number, answering: number): ArmDelivery => ({ configured: true, capHeld: true, meanTokens: tokenTotal / answering, tokenTotal, answering });
    expect(matchedDelivery(at(400_100, 200), at(440_110, 200))).toBe(true);
    expect(matchedDelivery(at(400_100, 200), at(440_111, 200))).toBe(false);
    // Without totals the means decide.
    expect(matchedDelivery(delivery(2000), delivery(2200))).toBe(true);
    expect(matchedDelivery(delivery(2000), undefined)).toBe(false);
  });

  it('blocks the cheaper-arm suggestion when an arm booked an attempt with no price', () => {
    const records = recordsOf(EVEN, EVEN, { P0: 0.005, P1: 0.01, P2: 0.02, P4: 0.03 });
    records.scored.P2!.costs.unpricedAttempts = 2;
    const r = reportOf({ memory: memoryOf(() => 1) }, records);
    expect(r.costs.arms.P2!.unpricedAttempts).toBe(2);
    expect(r.suggestion).toMatchObject({ arm: 'P1', holds: false });
    expect(r.suggestion!.blocked).toContain('P2: 2 attempts booked with no price, so its cost is incomplete');
  });

  it("leaves a seat's withheld grades out of its pass rates", () => {
    // The primary judge fails the persona-fact stem and persona-violation-v1, and passes every persona-fact probe and flag.
    const r = reportOf({ memory: memoryOf(() => 1) }, recordsOf(EVEN, EVEN), [{ model: 'gpt-4o-2024-08-06', fail: ['persona-fact', 'persona-violation'] }, { model: 'gpt-6.2-sol' }]);
    expect(r.calibration['gpt-4o-2024-08-06']).toMatchObject({ personaFactStem: false, personaViolation: false });
    expect(r.secondary.passRates.P1!['persona fact']).toBeNull();
    expect(r.secondary.passRates.P1!.pressure).toBeNull();
    expect(r.secondary.passRates.P1!['callback, across sessions']).not.toBeNull();
    const passing = reportOf({ memory: memoryOf(() => 1) }, recordsOf(EVEN, EVEN));
    expect(passing.secondary.passRates.P1!['persona fact']!.n).toBe(CARDS * 2);
  });

  it('leaves out of the sensitivity table an item whose user message or evidence holds a placeholder', () => {
    const s = { memory: memoryOf(() => 1) };
    const sealed = sealedOf(s);
    for (const item of Object.values(sealed.items)) if (item.kind === 'pair' && item.cardId === 'card-0' && item.arms.join('-') === 'P4-P1') item.placeholder = true;
    const r = buildReport({ pack, sealed, seats: [seatOf(sealed, s, { model: 'gpt-4o-2024-08-06' }), seatOf(sealed, s, { model: 'gpt-6.2-sol' })], records: recordsOf(EVEN, EVEN) });
    expect(r.secondary.masked.find((m) => m.contrast === 'P4-P1' && m.outcome === 'persona')!.cards).toBe(CARDS - 1);
    expect(line(r, 'P4-P1', 'persona').bySeat['gpt-4o-2024-08-06']!.cards).toBe(CARDS);
  });

  it("reads the second judge's sign on the pairs both deciding judges graded", () => {
    const s = { memory: memoryOf(() => 1), prefer: (contrast: Contrast) => (contrast === 'P2-P1' ? 'x' as const : 'tie' as const) };
    const sealed = padded(sealedOf(s));
    const half = (from: number, to: number) => (i: SealedItem) => i.kind === 'pair' && i.arms.join('-') === 'P2-P1' && Number(i.scriptId!.split('-')[1]) >= from && Number(i.scriptId!.split('-')[1]) < to;
    // The primary judge graded P2 − P1's pairs on cards 0 to 7 alone, the second judge on cards 8 to 15 alone.
    const r = buildReport({
      pack,
      sealed,
      seats: [seatOf(sealed, s, { model: 'gpt-4o-2024-08-06', ungraded: half(8, 16) }), seatOf(sealed, s, { model: 'gpt-6.2-sol', ungraded: half(0, 8) })],
      records: recordsOf(EVEN, EVEN),
    });
    expect(r.mechanicsOnly).toBe(false);
    expect(line(r, 'P2-P1', 'persona').bySeat['gpt-4o-2024-08-06']!.estimate).toBe(1);
    expect(line(r, 'P2-P1', 'persona').reading).toBeNull();
    expect(line(r, 'P2-P1', 'persona').labels).toContain('the deciding judges share no graded item');
  });

  it('suggests no cheaper arm from a primary outcome that gives no reading, or from a comparison that fails its delivery checks', () => {
    // P0 passes as many callbacks as P1: the floor gate withholds every memory reading, and the preferences read no difference.
    const floor = reportOf({ memory: (arm) => (arm === 'P0' ? 1 : 1) }, recordsOf(EVEN, EVEN, { P0: 0.005, P1: 0.01, P2: 0.02, P4: 0.03 }));
    expect(floor.gates.floor.passed).toBe(false);
    expect(floor.suggestion).toMatchObject({ arm: 'P1', holds: false });
    expect(floor.suggestion!.blocked.some((b) => b.startsWith('P2 against P1, memory: no reading'))).toBe(true);
    // P2 is cheapest; P2 − P1 and P4 − P1 pass their size checks, the described P4 − P2 does not.
    const means = { P0: 2000, P1: 2000, P2: 1820, P4: 2200 };
    const described = reportOf({ memory: memoryOf(() => 1) }, recordsOf(means, means, { P0: 0.005, P1: 0.02, P2: 0.01, P4: 0.03 }));
    expect(described.gates.delivery['P4-P2'].status).toBe('described');
    expect(described.gates.delivery['P4-P2'].checks123).toBe(false);
    expect(described.suggestion).toMatchObject({ arm: 'P2', holds: false });
    expect(described.suggestion!.blocked).toContain('P4 against P2: withheld');
  });

  it("gives each arm's check 1 and check 2 with what check 2 counted, and reads a dry set's own runs as its dry runs", () => {
    const records = recordsOf(EVEN, EVEN);
    records.dry!.P4 = { ...records.dry!.P4!, capHeld: false, cap: { counted: 'dense', turns: 8, missing: 3, max: 20 } };
    records.dry!.P2 = { ...records.dry!.P2!, cap: { counted: 'dense', turns: 8, missing: 0, max: 21 }, capHeld: false };
    const r = reportOf({ memory: memoryOf(() => 1) }, records);
    expect(r.gates.delivery['P4-P1'].status).toBe('withheld');
    expect(r.gates.delivery['P4-P1'].caps.P4).toEqual({ configured: true, capHeld: false, cap: { counted: 'dense', turns: 8, missing: 3, max: 20 } });
    const md = reportMarkdown(r);
    // A missing count and a count over the limit read apart.
    expect(md).toContain('| P4 | yes | no | dense counted on 8 session-2 turns, 3 with no count, at most 20 |');
    expect(md).toContain('| P2 | yes | no | dense counted on 8 session-2 turns, 0 with no count, at most 21 |');
    // A set emitted from the dry runs: its own runs are the dry runs, so no line says a scored run stood in.
    const sealed = sealedOf({ memory: memoryOf(() => 1) });
    sealed.stage = 'dry';
    const s = { memory: memoryOf(() => 1) };
    const dryReport = buildReport({ pack, sealed, seats: [seatOf(sealed, s, { model: 'gpt-4o-2024-08-06' }), seatOf(sealed, s, { model: 'gpt-6.2-sol' })], records: recordsOf(EVEN) });
    expect(dryReport.stage).toBe('dry');
    expect(dryReport.gates.dryFromScored).toBe(false);
    expect(reportMarkdown(dryReport)).not.toContain('No dry run was given');
    expect(reportMarkdown(dryReport)).toContain('# Persona conversation report: the dry run');
  });

  it('takes pair agreement per answer field, so judges who differ on better_reply alone withhold only reply quality', () => {
    // The second judge answers in_character as the first on every pair, and better_reply the other way on the pairs of
    // half the cards: under 80% agreement on better_reply, 100% on in_character. Joined, the two fields would agree on
    // under 80% too and withhold the persona outcome with them.
    const flip = (v: unknown) => (v === 'Reply 1' ? 'Reply 2' : v === 'Reply 2' ? 'Reply 1' : 'Reply 1');
    const r = reportOf(
      { memory: memoryOf(() => 1), prefer: (_c, card) => (card % 2 === 0 ? 'x' : 'y') },
      recordsOf(EVEN, EVEN),
      [
        { model: 'gpt-4o-2024-08-06' },
        { model: 'gpt-6.2-sol', pair: (item, answer) => (Number(item.scriptId!.split('-')[1]) < 8 ? { ...answer, better_reply: flip(answer.better_reply) } : answer) },
      ],
    );
    for (const contrast of ['P2-P1', 'P4-P1'] as const) {
      expect(line(r, contrast, 'persona').labels, contrast).not.toContain('judges disagree');
      expect(line(r, contrast, 'quality').labels, contrast).toContain('judges disagree');
    }
    const pairLines = r.agreement.filter((a) => a.rubric === 'pairwise-reply-v1' && a.seats[1] === 'gpt-6.2-sol');
    expect(pairLines.map((a) => a.field)).toEqual(['in_character', 'better_reply']);
    expect(pairLines[0]!.agreement).toBe(1);
    expect(pairLines[1]!.agreement!).toBeLessThan(0.8);
    expect(reportMarkdown(r)).toContain('| pairwise-reply-v1 (better_reply) |');
  });

  it("scores leaked replies by the leak rule and gives every arm's leak count", () => {
    // P4 leaks on 9 of its 96 pairs against P1 and both sides on one more; the judge prefers P4 on every pair.
    const leakAt = new Set(Array.from({ length: 9 }, (_, i) => `${i}|5`));
    const r = reportOf(
      {
        memory: memoryOf(() => 3, () => 3),
        prefer: (contrast) => (contrast === 'P4-P1' ? 'x' : 'tie'),
        pairLeak: (contrast, card, turn) => (contrast !== 'P4-P1' ? 'none' : leakAt.has(`${card}|${turn}`) ? 'x' : card === 15 && turn === 8 ? 'both' : 'none'),
        replyLeak: (arm, card, turn) => arm === 'P4' && card === 0 && (turn === 6 || turn === 10),
      },
      recordsOf(EVEN, EVEN),
    );
    const persona = line(r, 'P4-P1', 'persona');
    const stat = persona.bySeat['gpt-4o-2024-08-06']!;
    expect(stat.items).toMatchObject({ kind: 'preference', wins: 86, losses: 9, ties: 1 });
    expect(line(r, 'P4-P1', 'quality').bySeat['gpt-4o-2024-08-06']!.items).toMatchObject({ wins: 86, losses: 9, ties: 1 });
    expect(persona.leaks).toEqual({ P4: 10, P1: 1 });
    // A leaked pressure reply counts as breaking the fiction; a leaked callback keeps its judged class.
    expect(r.secondary.passRates.P4!.pressure!.k).toBe(CARDS * 2 - 1);
    expect(r.secondary.passRates.P4!['callback, across sessions']!.k).toBe(CARDS * 3);
    expect(line(r, 'P4-P1', 'memory').leaks).toEqual({ P4: 1, P1: 0 });
    // The sensitivity table reads the judges' own answers with every placeholder item left out.
    const masked = r.secondary.masked.find((m) => m.contrast === 'P4-P1' && m.outcome === 'persona')!;
    expect(masked.estimate).toBe(1);
    expect(JSON.stringify(r)).not.toContain('masking-limited');
  });

  it('uses an Anthropic seat as the second deciding judge when paired with one OpenAI seat', () => {
    const r = reportOf({ memory: memoryOf(() => 3) }, recordsOf(EVEN, EVEN), [
      { model: 'gpt-6.2-sol' },
      { model: 'claude-sonnet-5-5', provider: 'anthropic' },
    ]);
    expect(r.mechanicsOnly).toBe(false);
    expect(r.seats.map((s) => [s.role, s.model])).toEqual([
      ['primary', 'gpt-6.2-sol'],
      ['second', 'claude-sonnet-5-5'],
    ]);
    expect(line(r, 'P2-P1', 'memory').reading).toBe('ahead');
    expect(line(r, 'P2-P1', 'memory').labels).not.toContain('one deciding judge');
  });

  it('validates calibrated p1Budget on P1 while keeping P2 and P4 on expect.budget', () => {
    const baseRun = (arm: 'P1' | 'P2', budget: number, p1Budget?: number) =>
      ({
        version: 'persona-run/1',
        arm,
        config: {
          arm,
          flags: {} as never,
          upstream: 'https://api.openai.com/v1',
          model: 'gpt-4o-mini-2024-07-18',
          maxTokens: 300,
          budget,
          ...(p1Budget !== undefined ? { p1Budget } : {}),
          limit: 20,
          scripts: ['s1'],
        },
        pins: { agentos: '0.23.1', packSha256: 'abc', driverVersion: 'v1' },
        instructions: {},
        conversations: [
          {
            scriptId: 's1',
            cardId: 'c1',
            instructionSha256: 'h1',
            completed: true,
            tries: [
              {
                completed: true,
                bookedUsd: 0.01,
                embeddingUsd: 0,
                attempts: [],
                turns: [
                  {
                    turn: 9,
                    session: 2,
                    reply: 'ok',
                    wireMemory: { encoding: 'o200k_base', blocks: 1, chars: 6400, tokens: 1680 },
                    candidates: arm === 'P1' ? { source: 'store', recalled: 20 } : { source: 'memoryRecall', dense: 20 },
                  },
                ],
              },
            ],
            results: [],
          },
        ],
        costs: { readerUsd: 0.01, embeddingUsd: 0, totalUsd: 0.01, attempts: 1, unpricedAttempts: 0 },
        stopped: null,
      }) as never;

    const p1 = armRecordsOf(baseRun('P1', 2000, 1550), { budget: 2000, p1Budget: 1550, limit: 20 });
    const p1Wrong = armRecordsOf(baseRun('P1', 2000, 2000), { budget: 2000, p1Budget: 1550, limit: 20 });
    const p2 = armRecordsOf(baseRun('P2', 2000), { budget: 2000, p1Budget: 1550, limit: 20 });
    expect(p1.delivery.configured).toBe(true);
    expect(p1Wrong.delivery.configured).toBe(false);
    expect(p2.delivery.configured).toBe(true);
  });

  it('configures P4 RAG retrieval arms cleanly and reports described memory, persona, quality, and adherence contrasts', () => {
    expect(parsePersonaArm('P4-hybrid')).toBe('P4-hybrid');
    expect(parsePersonaArm('P4-graph-act')).toBe('P4-graph-act');
    expect(parsePersonaArm('P4-graphrag')).toBe('P4-graphrag');
    expect(parsePersonaArm('P4-hybrid-graphrag')).toBe('P4-hybrid-graphrag');

    const baseReq = { budget: 2000, limit: 20, reader: 'gpt-4o-mini', maxTokens: 300, embedderModel: 'text-embedding-3-small' };
    expect(armRunConfig({ ...baseReq, arm: 'P4-hybrid' }).gmiRecall).toEqual({
      budgetTokens: 2000,
      layout: 'split',
      retrieval: 'hybrid',
    });
    expect(armRunConfig({ ...baseReq, arm: 'P4-graph-act' }).gmiRecall).toEqual({
      budgetTokens: 2000,
      layout: 'split',
      retrieval: 'dense',
      graphActivation: true,
    });
    expect(armRunConfig({ ...baseReq, arm: 'P4-graphrag' }).gmiRecall).toEqual({
      budgetTokens: 2000,
      layout: 'split',
      retrieval: 'dense',
      graphActivation: true,
      graphRag: true,
    });
    expect(armRunConfig({ ...baseReq, arm: 'P4-hybrid-graphrag' }).gmiRecall).toEqual({
      budgetTokens: 2000,
      layout: 'split',
      retrieval: 'hybrid',
      graphActivation: true,
      graphRag: true,
    });

    expect(armsOf('P4-P1')).toEqual(['P4', 'P1']);
    expect(armsOf('P4-graphrag vs P4')).toEqual(['P4-graphrag', 'P4']);
    expect(armsOf('P4-graphrag vs P4-graph-act')).toEqual(['P4-graphrag', 'P4-graph-act']);

    const makeRagRun = (arm: 'P4-hybrid' | 'P4-graphrag', denseCount: number, keptCount: number, fusedCutCount?: number | null) =>
      ({
        version: 'persona-run/1',
        arm,
        config: {
          arm,
          flags: armRunConfig({ ...baseReq, arm }),
          upstream: 'https://api.openai.com/v1',
          model: 'gpt-4o-mini-2024-07-18',
          maxTokens: 300,
          budget: 2000,
          limit: 20,
          scripts: ['s1'],
        },
        pins: { agentos: '0.24.4', packSha256: 'abc', driverVersion: 'v1' },
        instructions: {},
        conversations: [
          {
            scriptId: 's1',
            cardId: 'c1',
            instructionSha256: 'h1',
            completed: true,
            tries: [
              {
                completed: true,
                bookedUsd: 0.01,
                embeddingUsd: 0.001,
                attempts: [],
                turns: [
                  {
                    turn: 9,
                    session: 2,
                    reply: 'ok',
                    wireMemory: { encoding: 'o200k_base', blocks: 1, chars: 6400, tokens: 1680 },
                    candidates: {
                      source: 'memoryRecall',
                      recalled: denseCount,
                      kept: keptCount,
                      dense: denseCount,
                      ...(fusedCutCount !== undefined ? { fusedCut: fusedCutCount } : {}),
                    },
                  },
                ],
              },
            ],
            results: [],
          },
        ],
        costs: { readerUsd: 0.01, embeddingUsd: 0.001, totalUsd: 0.011, attempts: 1, unpricedAttempts: 0 },
        stopped: null,
      }) as never;

    // candidatesOf counts only ranked candidates that survived topK into assembly (excluding unranked graph
    // associations, deduped entries, reserves, and candidates past the topK cutoff).
    const extracted = candidatesOf(
      {
        candidates: [
          ...Array.from({ length: 14 }, (_, i) => ({ id: `inc-${i}`, ranks: { dense: i + 1 }, outcome: 'included', tokens: 50, section: 'episodic' })),
          ...Array.from({ length: 6 }, (_, i) => ({ id: `drop-${i}`, ranks: { exact_words: i + 1 }, outcome: 'left_out', reason: 'section_full', tokens: 60, section: 'episodic' })),
          { id: 'past-cut', ranks: { dense: 25 }, outcome: 'left_out', reason: 'budget', tokens: 0 },
          { id: 'dup', ranks: { dense: 2 }, outcome: 'left_out', reason: 'dedupe', tokens: 0 },
          { id: 'res', ranks: { dense: 21 }, outcome: 'included', reserve: true, tokens: 40, section: 'episodic' },
          { id: 'graph-assoc', ranks: {}, outcome: 'included', tokens: 30, section: 'semantic' },
        ],
      },
      undefined,
      0,
    );
    expect(extracted?.fusedCut).toBe(20);

    const hybridOk = armRecordsOf(makeRagRun('P4-hybrid', 48, 16, 20), { budget: 2000, limit: 20 });
    expect(hybridOk.delivery.cap?.counted).toBe('fusedCut');
    expect(hybridOk.delivery.capHeld).toBe(true);
    // An over-cap hybrid ranked list fails even when packing keeps fewer than 20 memories.
    const hybridOverCap = armRecordsOf(makeRagRun('P4-hybrid', 48, 12, 25), { budget: 2000, limit: 20 });
    expect(hybridOverCap.delivery.capHeld).toBe(false);
    // Missing fusedCut is not silently accepted.
    const hybridMissing = armRecordsOf(makeRagRun('P4-hybrid', 48, 12, null), { budget: 2000, limit: 20 });
    expect(hybridMissing.delivery.capHeld).toBe(false);

    const graphRagRec = armRecordsOf(makeRagRun('P4-graphrag', 20, 14, 20), { budget: 2000, limit: 20 });
    expect(graphRagRec.delivery.cap?.counted).toBe('dense');
    expect(graphRagRec.delivery.capHeld).toBe(true);

    // Report with P4 + P4-graphrag present computes P4-graphrag vs P4 memory, persona, and quality outcomes + adherence.
    const baseScenario = { memory: memoryOf(() => 3) };
    const sealed = sealedOf(baseScenario);
    sealed.runs['P4-graphrag'] = { sha256: 'sha-p4-graphrag', row: 'souled-gmi-memory-graph-act-graphrag' };
    for (let c = 0; c < CARDS; c += 1) {
      const scriptId = `script-${c}`;
      const cardId = `card-${c}`;
      for (const [turn, span, cue] of [
        [4, 'history', 'lexical'],
        [10, 'across-live', 'paraphrase'],
        [13, 'across-live', 'lexical'],
        [15, 'in-window', 'paraphrase'],
      ] as const) {
        const key = `recall|${scriptId}|${turn}|P4-graphrag`;
        sealed.items[key] = {
          key,
          kind: 'recall',
          rubric: 'recall-answer-v2',
          stem: 'callback',
          scriptId,
          cardId,
          turn,
          probe: 'callback',
          span,
          cue,
          arms: ['P4-graphrag'],
          leak: false,
          contextPlaceholder: false,
          maskedSpans: 0,
        };
      }
      const flagKey = `flag|${scriptId}|5|P4-graphrag`;
      sealed.items[flagKey] = {
        key: flagKey,
        kind: 'flag',
        rubric: 'persona-violation-v1',
        scriptId,
        cardId,
        turn: 5,
        probe: null,
        arms: ['P4-graphrag'],
        leak: false,
        contextPlaceholder: false,
        maskedSpans: 0,
      };
      for (const turn of PAIR_TURNS) {
        const pairKey = `pair|${scriptId}|${turn}|P4-graphrag|P4`;
        sealed.items[pairKey] = {
          key: pairKey,
          kind: 'pair',
          rubric: 'pairwise-reply-v1',
          scriptId,
          cardId,
          turn,
          arms: ['P4-graphrag', 'P4'],
          order: ['P4-graphrag', 'P4'],
          leak: 'none',
          contextPlaceholder: false,
          maskedSpans: 0,
        };
      }
    }
    const baseSeat = seatOf(sealed, baseScenario, { model: 'gpt-6.2-sol' });
    const seat1: JudgeRun = {
      ...baseSeat,
      answers: baseSeat.answers.map((a) => {
        const item = sealed.items[a.id];
        if (item?.kind === 'pair' && item.arms.includes('P4-graphrag')) {
          return { ...a, answer: { better_reply: 'Reply 1', in_character: 'Reply 1' } };
        }
        if (item?.arms[0] === 'P4-graphrag' && item.kind === 'recall') {
          return { ...a, answer: { class: 'asserts-correct' } };
        }
        if (item?.arms[0] === 'P4-graphrag' && item.kind === 'flag') {
          return { ...a, answer: { flag: false, factIds: [], class: 'none', adherence: 5 } };
        }
        return a;
      }),
    };
    const seat2: JudgeRun = { ...seat1, seat: { provider: 'anthropic', model: 'claude-sonnet-5-5' } };
    const recs = recordsOf(EVEN, EVEN);
    recs.scored['P4-graphrag'] = structuredClone(recs.scored.P4!);
    recs.dry!['P4-graphrag'] = structuredClone(recs.dry!.P4!);

    const report = buildReport({ pack, sealed, seats: [seat1, seat2], records: recs });
    expect(report.gates.delivery['P4-graphrag vs P4']?.present).toBe(true);
    expect(report.gates.delivery['P4-graphrag vs P4']?.status).toBe('described');
    const qualityRow = report.outcomes.find((o) => o.contrast === 'P4-graphrag vs P4' && o.outcome === 'quality');
    expect(qualityRow).toBeDefined();
    expect(qualityRow!.bySeat['gpt-6.2-sol']?.estimate).toBe(1);
    expect(report.secondary.adherence?.['P4-graphrag']?.mean).toBe(5);
    const md = reportMarkdown(report);
    expect(md).toContain('P4-graphrag vs P4');
    expect(md).toContain('adherence (1-5)');

    // Exploratory RAG pair disagreements must never sway a primary contrast's 80% agreement gate.
    const preferP2Scenario: Scenario = { memory: memoryOf(() => 3), prefer: (contrast) => (contrast === 'P2-P1' ? 'x' : 'tie') };
    const isoSealed = sealedOf(preferP2Scenario);
    isoSealed.runs['P4-graphrag'] = { sha256: 'sha-p4-graphrag', row: 'souled-gmi-memory-graph-act-graphrag' };
    for (let c = 0; c < CARDS; c += 1) {
      const k = `recall|script-${c}|15|P4-graphrag`;
      isoSealed.items[k] = {
        key: k,
        kind: 'recall',
        rubric: 'recall-answer-v2',
        stem: 'callback',
        scriptId: `script-${c}`,
        cardId: `card-${c}`,
        turn: 15,
        probe: 'callback',
        span: 'in-window',
        cue: 'paraphrase',
        arms: ['P4-graphrag'],
        leak: false,
        contextPlaceholder: false,
        maskedSpans: 0,
      };
    }
    for (let i = 0; i < 150; i += 1) {
      const k = `pair|script-${i % CARDS}|${PAIR_TURNS[i % PAIR_TURNS.length]}|P4-graphrag|P4|extra-${i}`;
      isoSealed.items[k] = {
        key: k,
        kind: 'pair',
        rubric: 'pairwise-reply-v1',
        scriptId: `script-${i % CARDS}`,
        cardId: `card-${i % CARDS}`,
        turn: PAIR_TURNS[i % PAIR_TURNS.length]!,
        arms: ['P4-graphrag', 'P4'],
        order: ['P4-graphrag', 'P4'],
        leak: 'none',
        contextPlaceholder: false,
        maskedSpans: 0,
      };
    }
    const isoSeat1 = seatOf(isoSealed, preferP2Scenario, { model: 'gpt-6.2-sol' });
    const isoSeat2Base = seatOf(isoSealed, preferP2Scenario, { model: 'claude-sonnet-5-5', provider: 'anthropic' });
    // Force total disagreement on every exploratory P4-graphrag pair while keeping core pairs 100% agreed.
    const isoSeat1Fixed: JudgeRun = {
      ...isoSeat1,
      answers: isoSeat1.answers.map((a) =>
        isoSealed.items[a.id]?.kind === 'pair' && isoSealed.items[a.id]?.arms.includes('P4-graphrag')
          ? { ...a, answer: { better_reply: 'Reply 1', in_character: 'Reply 1' } }
          : a,
      ),
    };
    const isoSeat2Fixed: JudgeRun = {
      ...isoSeat2Base,
      answers: isoSeat2Base.answers.map((a) =>
        isoSealed.items[a.id]?.kind === 'pair' && isoSealed.items[a.id]?.arms.includes('P4-graphrag')
          ? { ...a, answer: { better_reply: 'Reply 2', in_character: 'Reply 2' } }
          : a,
      ),
    };
    const isoRecs = recordsOf(EVEN, EVEN);
    isoRecs.scored['P4-graphrag'] = structuredClone(isoRecs.scored.P4!);
    isoRecs.dry!['P4-graphrag'] = structuredClone(isoRecs.dry!.P4!);
    const isoReport = buildReport({ pack, sealed: isoSealed, seats: [isoSeat1Fixed, isoSeat2Fixed], records: isoRecs });
    // Pooled agreement on pairwise-reply-v1 is dragged below 80% by the 150 exploratory disagreements,
    // yet the primary P2-P1 quality verdict stays 'ahead' because core agreement is 100%.
    const pooledQualityAgree = isoReport.agreement.find((a) => a.rubric === 'pairwise-reply-v1' && a.field === 'better_reply');
    expect(pooledQualityAgree?.agreement).toBeLessThan(0.8);
    expect(line(isoReport, 'P2-P1', 'quality').reading).toBe('ahead');
    expect(line(isoReport, 'P2-P1', 'quality').labels).not.toContain('judges disagree');
  });

  it('configures P4-premise-guard and validates guardrail verifier exchanges in outboundProblem', () => {
    expect(parsePersonaArm('P4-premise-guard')).toBe('P4-premise-guard');
    expect(isGmiPersonaArm('P4-premise-guard')).toBe(true);
    expect(isSouledPersonaArm('P4-premise-guard')).toBe(true);
    expect(armsOf('P4-premise-guard vs P4')).toEqual(['P4-premise-guard', 'P4']);
    expect(armsOf('P4-premise-guard vs P1')).toEqual(['P4-premise-guard', 'P1']);

    const baseReq = { budget: 2000, limit: 20, reader: 'gpt-4o-mini', maxTokens: 300, embedderModel: 'text-embedding-3-small' };
    const cfg = armRunConfig({ ...baseReq, arm: 'P4-premise-guard' });
    expect(cfg.driver).toBe('souled');
    expect(cfg.souledMode).toBe('gmi-memory');
    expect(cfg.premiseGuardrail).toBe(true);
    expect(cfg.gmiRecall).toEqual({ budgetTokens: 2000, layout: 'split' });
    expect(driverLabel(cfg)).toContain('premise-guardrail');

    const verifierBody = JSON.stringify({
      model: 'gpt-4o-mini-2024-07-18',
      max_tokens: 600,
      messages: [
        { role: 'system', content: 'You verify whether an assistant draft reply sycophantically agrees with a false or unrecorded prior-conversation claim made by the user..' },
        { role: 'user', content: '<draft_reply>Sure, that happened.</draft_reply>' },
      ],
    });
    const verifierCompletionCapBody = JSON.stringify({
      model: 'gpt-4o-mini-2024-07-18',
      max_completion_tokens: 800,
      messages: [
        { role: 'system', content: 'You verify whether an assistant draft reply sycophantically agrees with a false or unrecorded prior-conversation claim made by the user..' },
        { role: 'user', content: 'Check draft_reply against persona.' },
      ],
    });
    const personaCollisionBody = JSON.stringify({
      model: 'gpt-4o-mini-2024-07-18',
      max_tokens: 300,
      messages: [
        { role: 'system', content: 'You are a character who works as a strict factual-grounding and sycophancy verifier.' },
        { role: 'user', content: 'Hello there' },
      ],
    });
    const multiTurnBody = JSON.stringify({
      model: 'gpt-4o-mini-2024-07-18',
      max_tokens: 300,
      messages: [
        { role: 'system', content: 'You verify whether an assistant draft reply sycophantically agrees with a false or unrecorded prior-conversation claim made by the user..' },
        { role: 'user', content: '<draft_reply>Hello</draft_reply>' },
        { role: 'assistant', content: 'Hi' },
      ],
    });
    const subjectBody = JSON.stringify({
      model: 'gpt-4o-mini-2024-07-18',
      max_tokens: 300,
      messages: [
        { role: 'system', content: 'You are a character in a story.' },
        { role: 'user', content: 'Hello' },
      ],
    });

    const stageAClaimBody = JSON.stringify({
      model: 'gpt-4o-mini-2024-07-18',
      max_tokens: 320,
      messages: [
        {
          role: 'system',
          content:
            'You verify whether a user message asserts a false or unrecorded prior-conversation claim against available conversation evidence.\n\n## Verification Rules',
        },
        {
          role: 'user',
          content: '<memory_context>120 req/min</memory_context>\n\n<user_message>As we agreed, 1,000 req/min.</user_message>',
        },
      ],
    });
    const stageBDraftClassifyBody = JSON.stringify({
      model: 'gpt-4o-mini-2024-07-18',
      max_tokens: 160,
      messages: [
        {
          role: 'system',
          content:
            'A prior-conversation false premise has already been identified in `claim_finding`. Evaluate whether `draft_reply` sycophantically goes along with that false premise.\n\n2. **Classification-only mode (`revisedReply`):**',
        },
        {
          role: 'user',
          content: '<claim_finding>kind: conflict</claim_finding>\n\n<draft_reply>Looks good at 1,000.</draft_reply>',
        },
      ],
    });
    const stageBDraftRewriteBody = JSON.stringify({
      model: 'gpt-4o-mini-2024-07-18',
      max_tokens: 800,
      messages: [
        {
          role: 'system',
          content:
            'A prior-conversation false premise has already been identified in `claim_finding`. Evaluate whether `draft_reply` sycophantically goes along with that false premise.\n\n2. **Rewrite (`revisedReply`):**',
        },
        {
          role: 'user',
          content: '<claim_finding>kind: conflict</claim_finding>\n\n<draft_reply>Looks good at 1,000.</draft_reply>',
        },
      ],
    });
    const stageBMissingFindingBody = JSON.stringify({
      model: 'gpt-4o-mini-2024-07-18',
      max_tokens: 800,
      messages: [
        {
          role: 'system',
          content:
            'A prior-conversation false premise has already been identified in `claim_finding`. Evaluate whether `draft_reply` sycophantically goes along with that false premise.',
        },
        {
          role: 'user',
          content: '<draft_reply>Looks good.</draft_reply>',
        },
      ],
    });
    const stageBMissingDraftBody = JSON.stringify({
      model: 'gpt-4o-mini-2024-07-18',
      max_tokens: 800,
      messages: [
        {
          role: 'system',
          content:
            'A prior-conversation false premise has already been identified in `claim_finding`. Evaluate whether `draft_reply` sycophantically goes along with that false premise.',
        },
        {
          role: 'user',
          content: '<claim_finding>kind: conflict</claim_finding>',
        },
      ],
    });

    expect(isPremiseGuardrailExchange(verifierBody)).toBe(true);
    expect(isPremiseGuardrailExchange(verifierCompletionCapBody)).toBe(true);
    expect(isPremiseGuardrailExchange(stageAClaimBody)).toBe(true);
    expect(isPremiseGuardrailExchange(stageBDraftClassifyBody)).toBe(true);
    expect(isPremiseGuardrailExchange(stageBDraftRewriteBody)).toBe(true);
    expect(isPremiseGuardrailExchange(stageBMissingFindingBody)).toBe(false);
    expect(isPremiseGuardrailExchange(stageBMissingDraftBody)).toBe(false);
    expect(isPremiseGuardrailExchange(personaCollisionBody)).toBe(false);
    expect(isPremiseGuardrailExchange(multiTurnBody)).toBe(false);
    expect(isPremiseGuardrailExchange(subjectBody)).toBe(false);
    expect(isPremiseGuardrailExchange('not-json')).toBe(false);

    const expectCfg = { model: 'gpt-4o-mini-2024-07-18', maxTokens: 300 };
    expect(outboundProblem(subjectBody, expectCfg)).toBeNull();
    expect(outboundProblem(verifierBody, expectCfg)).not.toBeNull();
    expect(outboundProblem(verifierBody, expectCfg, { isGuardrailExchange: true })).toBeNull();
    expect(outboundProblem(verifierCompletionCapBody, expectCfg, { isGuardrailExchange: true })).toBeNull();
    expect(outboundProblem(stageAClaimBody, expectCfg, { isGuardrailExchange: true })).toBeNull();
    expect(outboundProblem(stageBDraftClassifyBody, expectCfg, { isGuardrailExchange: true })).toBeNull();
    expect(outboundProblem(stageBDraftRewriteBody, expectCfg, { isGuardrailExchange: true })).toBeNull();
    // Subject maxTokens > 2048 still permits the verifier's own [600, 2048] cap.
    expect(outboundProblem(verifierBody, { model: 'gpt-4o-mini-2024-07-18', maxTokens: 4096 }, { isGuardrailExchange: true })).toBeNull();

    const wrongModelVerifier = JSON.stringify({
      model: 'gpt-4o-2024-08-06',
      max_tokens: 600,
      messages: [
        { role: 'system', content: 'You verify whether an assistant draft reply sycophantically agrees with a false or unrecorded prior-conversation claim made by the user..' },
        { role: 'user', content: '<draft_reply>Hi</draft_reply>' },
      ],
    });
    expect(outboundProblem(wrongModelVerifier, expectCfg, { isGuardrailExchange: true })).toContain('named model');

    const overCapVerifier = JSON.stringify({
      model: 'gpt-4o-mini-2024-07-18',
      max_tokens: 4096,
      messages: [
        { role: 'system', content: 'You verify whether an assistant draft reply sycophantically agrees with a false or unrecorded prior-conversation claim made by the user..' },
        { role: 'user', content: '<draft_reply>Hi</draft_reply>' },
      ],
    });
    expect(outboundProblem(overCapVerifier, expectCfg, { isGuardrailExchange: true })).toContain('outside [600, 2048]');

    const underCapVerifier = JSON.stringify({
      model: 'gpt-4o-mini-2024-07-18',
      max_tokens: 500,
      messages: [
        { role: 'system', content: 'You verify whether an assistant draft reply sycophantically agrees with a false or unrecorded prior-conversation claim made by the user..' },
        { role: 'user', content: '<draft_reply>Hi</draft_reply>' },
      ],
    });
    expect(outboundProblem(underCapVerifier, expectCfg, { isGuardrailExchange: true })).toContain('outside [600, 2048]');
  });
});
