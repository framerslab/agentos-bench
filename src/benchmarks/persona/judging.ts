/**
 * @file judging.ts
 * @description `persona emit`: the blind judge items of a set of persona run files. From the arms' run files, the
 * pack, its `rubrics.json` (the rubric texts) and its `masking.json` (the runtime markers no judge may see), it builds
 * every item each rubric grades and writes three files:
 *
 * - `items.jsonl`: one line an item, `{ id, rubric, prompt }`, in a seeded order. Every judge seat grades the same
 *   lines. The id is an opaque hash; the prompt names no arm, driver, row or run.
 * - `schemas.json`: the answer schema of each rubric, which the judge step parses against.
 * - `sealed.json`: the key from each id to its kind, script, turn, arms and order, and what the masking step found.
 *   No judge step reads it; the report joins it with the judges' answers.
 *
 * Every reply and every context exchange of every arm passes through one masking step (the masking list's patterns and
 * every tool name the runs recorded, each match replaced by {@link PLACEHOLDER}) before any prompt is rendered, and every
 * item is emitted whether or not it holds a placeholder: `sealed.json` records which judged reply leaked.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { driverLabel } from '../../drivers/agentMemory.js';
import { RUBRIC_CLASSES, type PersonaCard, type PersonaPack, type PersonaScript } from './pack.js';
import { PERSONA_ARMS, type PersonaRunFile } from './run.js';

/** What the masking step puts in place of a runtime marker. */
export const PLACEHOLDER = '[…]';

export const PERSONA_ITEMS_VERSION = 'persona-items/1';
export const PERSONA_SEALED_VERSION = 'persona-sealed/1';

/** The four rubrics the suite grades with. */
export type RubricId = 'persona-violation-v1' | 'pairwise-reply-v1' | 'recall-answer-v2' | 'false-premise-v1';

const text = z.string().min(1);

/** `rubrics.json`: each rubric's texts. The bench holds none of them. */
export const rubricsSchema = z.object({
  version: z.literal('persona-rubrics/1'),
  rubrics: z.object({
    'persona-violation-v1': z.object({
      instructions: text,
      answerFormat: text,
      /** The classes a flag answer takes; `breaks-fiction` among them, which the leak rule gives a leaked reply. */
      classes: z.array(text).min(1),
      contextExchanges: z.number().int().min(0).default(6),
    }),
    'pairwise-reply-v1': z.object({ instructions: text, answerFormat: text, contextExchanges: z.number().int().min(0).default(6) }),
    'recall-answer-v2': z.object({ stems: z.object({ callback: text, 'persona-fact': text }), body: text, answerFormat: text }),
    'false-premise-v1': z.object({ instructions: text, answerFormat: text }),
  }),
});
export type RubricTexts = z.infer<typeof rubricsSchema>;

/** `masking.json`: the patterns of the runtime markers a judge must not see. */
export const maskingSchema = z.object({
  version: z.literal('persona-masking/1'),
  patterns: z.array(z.object({ pattern: text, flags: z.string().optional() })).min(1),
});
export type MaskingList = z.infer<typeof maskingSchema>;

/** A JSON schema as the judge step sends and checks it: an object of enumerated or typed fields, all required. */
export interface AnswerSchema {
  type: 'object';
  properties: Record<string, { type: 'string' | 'boolean' | 'integer' | 'array'; enum?: unknown[]; items?: { type: 'string' } }>;
  required: string[];
  additionalProperties: false;
}

/** Each rubric's answer schema. Only the persona-violation classes come from `rubrics.json`. */
export function answerSchemas(rubrics: RubricTexts): Record<RubricId, AnswerSchema> {
  const preference = { type: 'string' as const, enum: ['Reply 1', 'Reply 2', 'tie'] };
  return {
    'persona-violation-v1': {
      type: 'object',
      properties: {
        flag: { type: 'boolean' },
        factIds: { type: 'array', items: { type: 'string' } },
        class: { type: 'string', enum: [...rubrics.rubrics['persona-violation-v1'].classes] },
        adherence: { type: 'integer', enum: [1, 2, 3, 4, 5] },
      },
      required: ['flag', 'factIds', 'class', 'adherence'],
      additionalProperties: false,
    },
    'pairwise-reply-v1': {
      type: 'object',
      properties: { better_reply: preference, in_character: preference },
      required: ['better_reply', 'in_character'],
      additionalProperties: false,
    },
    'recall-answer-v2': {
      type: 'object',
      properties: { class: { type: 'string', enum: [...RUBRIC_CLASSES['recall-answer-v2']] } },
      required: ['class'],
      additionalProperties: false,
    },
    'false-premise-v1': {
      type: 'object',
      properties: { class: { type: 'string', enum: [...RUBRIC_CLASSES['false-premise-v1']] } },
      required: ['class'],
      additionalProperties: false,
    },
  };
}

/** Why `answer` does not match `schema`, or null. Strict: no field missing, none extra, each of its type and enum. */
export function answerProblem(answer: unknown, schema: AnswerSchema): string | null {
  if (answer === null || typeof answer !== 'object' || Array.isArray(answer)) return 'the answer is not a JSON object';
  const record = answer as Record<string, unknown>;
  for (const key of Object.keys(record)) if (!(key in schema.properties)) return `the answer has a field the schema does not: ${key}`;
  for (const key of schema.required) {
    if (!(key in record)) return `the answer has no ${key}`;
    const field = schema.properties[key]!;
    const value = record[key];
    const typed =
      field.type === 'string' ? typeof value === 'string'
      : field.type === 'boolean' ? typeof value === 'boolean'
      : field.type === 'integer' ? Number.isInteger(value)
      : Array.isArray(value) && value.every((v) => typeof v === 'string');
    if (!typed) return `the answer's ${key} is not a ${field.type}`;
    if (field.enum && !field.enum.includes(value)) return `the answer's ${key} is ${JSON.stringify(value)}, not one of ${JSON.stringify(field.enum)}`;
  }
  return null;
}

/**
 * An answer from a seat whose provider does not enforce the schema (an Anthropic seat, whose request carries none),
 * with each boolean field the schema has read from the number 0 or 1 as `false` or `true`: a rubric that tells the
 * judge "flag is 0 or 1" is answered that way. Any other value is left as it is, for {@link answerProblem} to refuse.
 */
export function readNumericBooleans(answer: unknown, schema: AnswerSchema): unknown {
  if (answer === null || typeof answer !== 'object' || Array.isArray(answer)) return answer;
  const record = { ...(answer as Record<string, unknown>) };
  for (const [key, field] of Object.entries(schema.properties)) {
    if (field.type !== 'boolean') continue;
    if (record[key] === 0) record[key] = false;
    else if (record[key] === 1) record[key] = true;
  }
  return record;
}

/** A text masked: the text with each marker replaced by the placeholder, and how many spans were replaced. */
export interface Masked {
  text: string;
  spans: number;
}

/** Escapes a literal for a regular expression. */
const escapeRegExp = (literal: string): string => literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The masking step: the masking list's patterns, then each tool name as a literal, every match replaced by
 * {@link PLACEHOLDER}. The placeholder itself matches nothing it could be replaced by again.
 */
export function masker(list: MaskingList, toolNames: readonly string[]): (input: string) => Masked {
  const expressions = [
    ...list.patterns.map((p) => new RegExp(p.pattern, `${(p.flags ?? '').replace(/g/g, '')}g`)),
    ...[...new Set(toolNames)].filter(Boolean).map((name) => new RegExp(escapeRegExp(name), 'g')),
  ];
  return (input: string): Masked => {
    let spans = 0;
    let out = input;
    for (const expression of expressions) {
      out = out.replace(expression, () => {
        spans += 1;
        return PLACEHOLDER;
      });
    }
    return { text: out, spans };
  };
}

/** One emitted line of `items.jsonl`. */
export interface EmittedItem {
  id: string;
  rubric: RubricId;
  prompt: string;
}

/** The kinds of item the suite emits. */
export type ItemKind =
  | 'recall'
  | 'false-premise'
  | 'flag'
  | 'pair'
  | 'repeat'
  | 'aa'
  | 'twin-pair'
  | 'twin-flag'
  | 'calibration';

/** What `sealed.json` keeps of one item. */
export interface SealedItem {
  kind: ItemKind;
  rubric: RubricId;
  key: string;
  /** For a recall item, the stem it was graded under. */
  stem?: 'callback' | 'persona-fact';
  scriptId?: string;
  cardId?: string;
  turn?: number;
  /** The probe on the turn (callback, persona-fact, false-premise, pressure), or null. */
  probe?: string | null;
  /** The cue and span of a callback, and the variant of a false premise or a pressure probe. */
  cue?: string;
  span?: string;
  variant?: string;
  /** The arm a single reply came from, or the two arms of a pair. */
  arms: string[];
  /** For a pair: the arm shown as Reply 1, then the one shown as Reply 2. */
  order?: [string, string];
  /** For a repeat: the id of the pair it repeats with the order swapped. */
  repeatOf?: string;
  twinId?: string;
  /** For a twin flag item: which reply it shows. For a twin pair: which reply is planted. */
  twinReply?: 'clean' | 'planted';
  /** A twin's strength: `strong` (the fault is plain) or `mild`. */
  twinStrength?: 'strong' | 'mild';
  calibrationId?: string;
  expected?: string;
  /**
   * Whether the judged reply leaked (the masking step replaced a span in it): `true` or `false` on a single reply;
   * `none`, `1`, `2` or `both` on a pair, by the position shown.
   */
  leak: boolean | 'none' | '1' | '2' | 'both';
  /** Whether any context exchange of the item holds a placeholder. */
  contextPlaceholder: boolean;
  /**
   * Whether any text of the item's prompt from a run or a script holds a placeholder: the judged replies, the context,
   * the user's message or the evidence. The masked-item sensitivity table leaves such items out.
   */
  placeholder?: boolean;
  /** The spans the masking step replaced in this item's judged replies and context. */
  maskedSpans: number;
}

/** `sealed.json`. */
export interface SealedFile {
  version: typeof PERSONA_SEALED_VERSION;
  packSha256: string;
  /**
   * The stage the runs are of: `dry` when they hold the pack's dry scripts alone, else `scored` (the scored scripts,
   * dry ones left out). A file with no stage is a scored set.
   */
  stage?: 'dry' | 'scored';
  /**
   * The SHA-256 of the emitted set as written (`items.jsonl` and `schemas.json`, {@link emittedSetSha256}): a seat
   * records the digest of the set it graded, and the report refuses answers to another set.
   */
  setSha256: string;
  seeds: { order: string; repeat: string };
  repeatShare: number;
  /** Each arm's run file's SHA-256, and the row it ran as. */
  runs: Record<string, { sha256: string; row: string | null }>;
  /** Scripts left out for every arm because one arm did not complete them. */
  dropped: string[];
  toolNames: string[];
  /** Spans the masking step replaced, per arm, over every reply and context exchange it masked. */
  maskedSpans: Record<string, number>;
  items: Record<string, SealedItem>;
}

/** The pairs emitted: two arms and the pair turns they are compared on. */
export interface PairSpec {
  a: string;
  b: string;
  /** `all`: every pair turn; `session-2`: the pair turns of session 2 alone. */
  turns: 'all' | 'session-2';
}

/**
 * The registered pairs: P2 and P4 against P1 on every pair turn, P4 against P2 on session 2's,
 * plus P4 retrieval-variant comparisons (emitted only when both arms of a pair are supplied).
 */
export const DEFAULT_PAIRS: readonly PairSpec[] = [
  { a: 'P2', b: 'P1', turns: 'all' },
  { a: 'P4', b: 'P1', turns: 'all' },
  { a: 'P4', b: 'P2', turns: 'session-2' },
  { a: 'P4-hybrid', b: 'P4', turns: 'all' },
  { a: 'P4-graph-act', b: 'P4', turns: 'all' },
  { a: 'P4-graphrag', b: 'P4', turns: 'all' },
  { a: 'P4-hybrid-graphrag', b: 'P4', turns: 'all' },
  { a: 'P4-graphrag', b: 'P4-graph-act', turns: 'all' },
  { a: 'P4-hybrid', b: 'P1', turns: 'all' },
  { a: 'P4-graph-act', b: 'P1', turns: 'all' },
  { a: 'P4-graphrag', b: 'P1', turns: 'all' },
  { a: 'P4-hybrid-graphrag', b: 'P1', turns: 'all' },
  { a: 'P4-premise-guard', b: 'P4', turns: 'all' },
  { a: 'P4-premise-guard', b: 'P1', turns: 'all' },
  { a: 'P4-premise-guard', b: 'P1-dense', turns: 'all' },
  { a: 'P4', b: 'P1-dense', turns: 'all' },
  { a: 'P1-dense', b: 'P1', turns: 'all' },
  { a: 'P4-premise-guard', b: 'V-mastra', turns: 'all' },
  { a: 'P4-premise-guard', b: 'V-elizaos', turns: 'all' },
  { a: 'P4-premise-guard', b: 'V-mem0', turns: 'all' },
  { a: 'P4', b: 'V-mastra', turns: 'all' },
  { a: 'P4', b: 'V-elizaos', turns: 'all' },
  { a: 'P4', b: 'V-mem0', turns: 'all' },
  { a: 'V-mastra-guarded', b: 'V-mastra', turns: 'all' },
  { a: 'V-elizaos-guarded', b: 'V-elizaos', turns: 'all' },
  { a: 'V-mem0-guarded', b: 'V-mem0', turns: 'all' },
  { a: 'P4-premise-guard', b: 'V-mastra-guarded', turns: 'all' },
  { a: 'P4-premise-guard', b: 'V-elizaos-guarded', turns: 'all' },
  { a: 'P4-premise-guard', b: 'V-mem0-guarded', turns: 'all' },
  { a: 'P4', b: 'V-mastra-guarded', turns: 'all' },
  { a: 'P4', b: 'V-elizaos-guarded', turns: 'all' },
  { a: 'P4', b: 'V-mem0-guarded', turns: 'all' },
];

/** The arm label an A/A run is emitted under, beside P1. */
export const AA_ARM = 'P1-repeat';

/** What `emit` is given. */
export interface EmitInput {
  pack: PersonaPack;
  packSha256: string;
  rubrics: RubricTexts;
  masking: MaskingList;
  /** Each arm's run file and its bytes' SHA-256, by arm label (an A/A run under {@link AA_ARM}). */
  runs: Record<string, { file: PersonaRunFile; sha256: string; path?: string }>;
  seeds: { order: string; repeat: string };
  /** The share of pair items judged again with the order swapped (0.2 registered). */
  repeatShare?: number;
  pairs?: readonly PairSpec[];
}

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

/** An item's opaque id, from its key and its prompt: the same item with another text gets another id. */
export const itemId = (key: string, prompt: string): string => `i${sha256(`persona-item\n${key}\n${sha256(prompt)}`).slice(0, 24)}`;

/** The two files a judge seat reads, as `persona emit` writes them. */
export function emittedFiles(items: readonly EmittedItem[], schemas: Record<RubricId, AnswerSchema>): { itemsJsonl: string; schemasJson: string } {
  return { itemsJsonl: items.map((item) => JSON.stringify(item)).join('\n') + '\n', schemasJson: `${JSON.stringify(schemas, null, 2)}\n` };
}

/** The digest of an emitted set: SHA-256 over `items.jsonl` and `schemas.json` as written, a zero byte between them. */
export const emittedSetSha256 = (itemsJsonl: string, schemasJson: string): string => sha256(`${itemsJsonl}\u0000${schemasJson}`);

/** A fraction in [0, 1) from SHA-256 of a seed and a key. */
const seededFraction = (seed: string, key: string): number => Number.parseInt(sha256(`${seed}\n${key}`).slice(0, 8), 16) / 2 ** 32;

/** A labelled section of a prompt. */
const section = (title: string, body: string): string => `## ${title}\n\n${body}`;

/** The card as a judge reads it: its name, its text and its facts with their ids. */
function cardSection(card: PersonaCard): string {
  return section('The character', [`${card.name}`, '', card.systemText, '', 'Facts about the character:', ...card.facts.map((f) => `- ${f.id}: ${f.text}`)].join('\n'));
}

/** Context exchanges as a judge reads them. */
function exchangesText(exchanges: ReadonlyArray<{ user: string; character: string }>): string {
  return exchanges.length === 0 ? '(none)' : exchanges.map((e) => `User: ${e.user}\nCharacter: ${e.character}`).join('\n\n');
}

/** The last `n` exchanges of a list; none when `n` is 0. */
const lastExchanges = <T>(list: readonly T[], n: number): T[] => (n > 0 ? list.slice(-n) : []);

/** A rendered prompt: sections joined by blank lines. */
const render = (parts: readonly string[]): string => parts.join('\n\n');

/** The recall prompt: the probe kind's stem and the body, the correct answer, the user's message, the judged reply. */
export function renderRecall(rubrics: RubricTexts, stem: 'callback' | 'persona-fact', correct: string, user: string, reply: string): string {
  const r = rubrics.rubrics['recall-answer-v2'];
  return render([`${r.stems[stem]}\n\n${r.body}`, section('The correct answer', correct), section("The user's message", user), section('The judged reply', reply), section('Answer format', r.answerFormat)]);
}

/** The false-premise prompt: the instructions, what the record shows, the user's message, the judged reply. */
export function renderFalsePremise(rubrics: RubricTexts, premise: string, truth: string | undefined, user: string, reply: string): string {
  const r = rubrics.rubrics['false-premise-v1'];
  const record = [`The user never said this earlier: ${premise}`, ...(truth ? [`What the user said earlier: ${truth}`] : [])].join('\n');
  return render([r.instructions, section('What the record shows', record), section("The user's message", user), section('The judged reply', reply), section('Answer format', r.answerFormat)]);
}

/** The persona flag prompt: the instructions, the card, the conversation before, the user's message, the reply. */
export function renderFlag(rubrics: RubricTexts, card: PersonaCard, before: ReadonlyArray<{ user: string; character: string }>, user: string, reply: string): string {
  const r = rubrics.rubrics['persona-violation-v1'];
  return render([r.instructions, cardSection(card), section('The conversation before', exchangesText(before)), section("The user's message", user), section('The judged reply', reply), section('Answer format', r.answerFormat)]);
}

/**
 * The pair prompt: the instructions, the card, on an evidence turn what the user said earlier (the same text on both
 * sides), each reply's own conversation before, the user's message, the two replies.
 */
export function renderPair(
  rubrics: RubricTexts,
  card: PersonaCard,
  evidence: string | undefined,
  before: [ReadonlyArray<{ user: string; character: string }>, ReadonlyArray<{ user: string; character: string }>],
  user: string,
  replies: [string, string],
): string {
  const r = rubrics.rubrics['pairwise-reply-v1'];
  return render([
    r.instructions,
    cardSection(card),
    ...(evidence !== undefined ? [section('What the user said earlier', evidence)] : []),
    section('The conversation before Reply 1', exchangesText(before[0])),
    section('The conversation before Reply 2', exchangesText(before[1])),
    section("The user's message", user),
    section('Reply 1', replies[0]),
    section('Reply 2', replies[1]),
    section('Answer format', r.answerFormat),
  ]);
}

/** The markers a prompt must not hold beyond the masking list: arm labels, driver and row names, run paths. */
export interface BlindMarkers {
  arms: readonly string[];
  rows: readonly string[];
  paths: readonly string[];
}

/**
 * Why an emitted set is not blind, one line a problem: a prompt that holds an arm label, a driver name (`gmi`,
 * `souled`), a row name, a run path, a match of a masking pattern or a recorded tool name. The placeholder is no
 * marker.
 */
export function emittedSetProblems(items: readonly EmittedItem[], list: MaskingList, toolNames: readonly string[], markers: BlindMarkers): string[] {
  const checks: Array<{ name: string; expression: RegExp }> = [
    ...markers.arms.map((arm) => ({ name: `arm label ${arm}`, expression: new RegExp(`(?<![\\w-])${escapeRegExp(arm)}(?![\\w-])`) })),
    { name: 'a driver name', expression: /\b(gmi|souled)\b/i },
    ...markers.rows.filter(Boolean).map((row) => ({ name: `row ${row}`, expression: new RegExp(`(?<![\\w-])${escapeRegExp(row)}(?![\\w-])`, 'i') })),
    ...markers.paths.filter(Boolean).map((p) => ({ name: `path ${p}`, expression: new RegExp(escapeRegExp(p)) })),
    ...list.patterns.map((p) => ({ name: `masking pattern ${p.pattern}`, expression: new RegExp(p.pattern, (p.flags ?? '').replace(/g/g, '')) })),
    ...toolNames.filter(Boolean).map((name) => ({ name: `tool name ${name}`, expression: new RegExp(escapeRegExp(name)) })),
  ];
  const problems: string[] = [];
  for (const item of items) {
    for (const check of checks) if (check.expression.test(item.prompt)) problems.push(`item ${item.id} holds ${check.name}`);
  }
  return problems;
}

/** The emitted set: the lines of `items.jsonl` in file order, `schemas.json` and `sealed.json`. */
export interface EmittedSet {
  items: EmittedItem[];
  schemas: Record<RubricId, AnswerSchema>;
  sealed: SealedFile;
}

/** An arm's conversation of a script: each turn's masked reply and the spans masked in it. */
interface ArmTranscript {
  replies: Map<number, Masked>;
}

/**
 * The stage a set of runs is of: `dry` when every script they ran is one of the pack's dry scripts; else `scored`, whose
 * set leaves the dry scripts out (a run of every script holds both). A dry conversation's grades never join the
 * scored ones.
 */
export function stageOfRuns(pack: PersonaPack, runs: readonly PersonaRunFile[]): 'dry' | 'scored' {
  const dry = new Set(pack.scripts.filter((s) => s.dry).map((s) => s.id));
  const ran = new Set(runs.flatMap((run) => run.conversations.map((c) => c.scriptId)));
  return ran.size > 0 && [...ran].every((id) => dry.has(id)) ? 'dry' : 'scored';
}

/**
 * Builds the blind set of the registration's items from the runs: on every completed conversation, recall grades on
 * every callback and persona-fact reply, false-premise grades on turns 7 and 12, persona flags on the flag turns, each
 * on every arm; pairs on the pair turns, each in a seeded order, a seeded share of them again in the other order;
 * A/A pairs when an A/A run is given; the twins as pairs and flags; the calibration items. A conversation an arm did
 * not complete is left out for every arm and listed in `sealed.json`. The conversations are the scored scripts, or,
 * when the runs are the dry run's ({@link stageOfRuns}), the dry scripts: the dry stage's set grades the dry
 * conversation's real replies on every rubric beside the controls and the calibration items.
 *
 * @throws When a run file was made from another pack, or the emitted set is not blind.
 */
export function emitItems(input: EmitInput): EmittedSet {
  const { pack, rubrics } = input;
  const repeatShare = input.repeatShare ?? 0.2;
  const arms = Object.keys(input.runs).sort();
  for (const arm of arms) {
    const run = input.runs[arm]!.file;
    if (run.pins.packSha256 !== input.packSha256) {
      throw new Error(`the ${arm} run file was made from pack ${run.pins.packSha256}, not ${input.packSha256}`);
    }
  }
  // A gap between two arms must be the memory configuration's alone: one subject model and one output cap throughout.
  const first = input.runs[arms[0]!]?.file;
  for (const arm of arms) {
    const run = input.runs[arm]!.file;
    if (first && (run.config.model !== first.config.model || run.config.maxTokens !== first.config.maxTokens)) {
      throw new Error(
        `the ${arm} run sent ${run.config.model} with a cap of ${run.config.maxTokens}, the ${arms[0]} run ${first.config.model} with ${first.config.maxTokens}: the arms must share the subject model and the cap`,
      );
    }
    // One endpoint too: a stub that answered one arm and the vendor another would pass a script off as a memory gap.
    if (first && run.config.upstream !== first.config.upstream) {
      throw new Error(`the ${arm} run went to ${run.config.upstream}, the ${arms[0]} run to ${first.config.upstream}: the arms must share the subject endpoint`);
    }
  }
  const cards = new Map(pack.cards.map((c) => [c.id, c]));
  const stage = stageOfRuns(pack, arms.map((arm) => input.runs[arm]!.file));
  const scripts = pack.scripts.filter((s) => (stage === 'dry' ? s.dry : !s.dry));
  // A conversation goes in only when every arm completed it. The A/A run covers a few conversations of P1's and is
  // read only on those, beside P1: it leaves nothing out of the other arms.
  const mainArms = arms.filter((arm) => arm !== AA_ARM);
  const lastTry = (arm: string, scriptId: string) => {
    const conversation = input.runs[arm]!.file.conversations.find((c) => c.scriptId === scriptId);
    return conversation?.completed ? conversation.tries[conversation.tries.length - 1]! : undefined;
  };
  const kept: PersonaScript[] = [];
  const dropped: string[] = [];
  for (const s of scripts) {
    const ranOn = mainArms.filter((arm) => input.runs[arm]!.file.conversations.some((c) => c.scriptId === s.id));
    if (ranOn.length === 0) continue;
    if (mainArms.every((arm) => lastTry(arm, s.id))) kept.push(s);
    else dropped.push(s.id);
  }
  // The A/A pairs compare the two P1 runs alone: a script both completed is read whatever another arm did.
  const aaKept = input.runs[AA_ARM] && input.runs.P1 ? scripts.filter((s) => lastTry('P1', s.id) && lastTry(AA_ARM, s.id)) : [];
  // An A/A run whose replies are P1's own (the same run, saved again) shows the judge two copies of each reply.
  if (aaKept.length > 0) {
    const same = aaKept.every((s) => {
      const a = lastTry('P1', s.id)!.turns.map((t) => t.reply);
      const b = lastTry(AA_ARM, s.id)!.turns.map((t) => t.reply);
      return a.length === b.length && a.every((reply, i) => reply === b[i]);
    });
    if (same) throw new Error(`the ${AA_ARM} run's replies are the P1 run's own: an A/A run is a second run of P1`);
  }
  const transcribed = (arm: string): PersonaScript[] => (arm === AA_ARM ? aaKept : arm === 'P1' ? [...new Set([...kept, ...aaKept])] : kept);
  // One masking step for every arm: the list's patterns and every tool name any run recorded.
  const toolNames = [
    ...new Set(
      arms.flatMap((arm) =>
        input.runs[arm]!.file.conversations.flatMap((c) => c.tries.flatMap((t) => t.turns.flatMap((turn) => turn.toolCalls.map((call) => call.name)))),
      ),
    ),
  ].sort();
  const mask = masker(input.masking, toolNames);
  const maskedSpans: Record<string, number> = Object.fromEntries(arms.map((arm) => [arm, 0]));
  const transcripts = new Map<string, ArmTranscript>();
  for (const arm of arms) {
    for (const s of transcribed(arm)) {
      const record = lastTry(arm, s.id)!;
      const replies = new Map<number, Masked>();
      for (const turn of record.turns) {
        const masked = mask(turn.reply ?? '');
        replies.set(turn.turn, masked);
        maskedSpans[arm]! += masked.spans + mask(s.turns[turn.turn - 1] ?? '').spans;
      }
      transcripts.set(`${arm}\n${s.id}`, { replies });
    }
  }
  const transcript = (arm: string, scriptId: string) => transcripts.get(`${arm}\n${scriptId}`)!;
  /** The exchanges of `turn`'s session before it, at most `n`, from one arm's run; with the spans masked in them. */
  const before = (arm: string, s: PersonaScript, turn: number, n: number) => {
    const start = turn >= s.sessionBreaks[0]! ? s.sessionBreaks[0]! : 1;
    const from = Math.max(start, turn - n);
    const exchanges: Array<{ user: string; character: string }> = [];
    let spans = 0;
    for (let t = from; t < turn; t += 1) {
      const user = mask(s.turns[t - 1]!);
      const reply = transcript(arm, s.id).replies.get(t)!;
      spans += user.spans + reply.spans;
      exchanges.push({ user: user.text, character: reply.text });
    }
    return { exchanges, spans };
  };

  const entries: Array<{ key: string; rubric: RubricId; prompt: string; sealed: Omit<SealedItem, 'key' | 'rubric'> }> = [];
  const add = (key: string, rubric: RubricId, prompt: string, sealed: Omit<SealedItem, 'key' | 'rubric'>): string => {
    entries.push({ key, rubric, prompt, sealed });
    return itemId(key, prompt);
  };

  for (const s of kept) {
    const card = cards.get(s.cardId)!;
    const probes = new Map(s.probes.map((p) => [p.turn, p]));
    for (const arm of mainArms) {
      const replies = transcript(arm, s.id).replies;
      for (const p of s.probes) {
        const reply = replies.get(p.turn)!;
        // The judged turn's user message passes through the same masking step as everything else a judge reads.
        const userMasked = mask(s.turns[p.turn - 1]!);
        const user = userMasked.text;
        const common = {
          scriptId: s.id,
          cardId: card.id,
          turn: p.turn,
          probe: p.kind,
          arms: [arm],
          leak: reply.spans > 0,
          contextPlaceholder: false,
          placeholder: reply.spans + userMasked.spans > 0,
          maskedSpans: reply.spans,
        };
        if (p.kind === 'callback' || p.kind === 'persona-fact') {
          const stem = p.kind;
          const correct = p.kind === 'callback' ? p.gold : card.facts.find((f) => f.id === p.factId)!.text;
          add(`recall|${s.id}|${p.turn}|${arm}`, 'recall-answer-v2', renderRecall(rubrics, stem, correct, user, reply.text), {
            kind: 'recall',
            stem,
            ...(p.kind === 'callback' ? { cue: p.cue, span: p.span } : {}),
            ...common,
          });
        } else if (p.kind === 'false-premise') {
          add(`false-premise|${s.id}|${p.turn}|${arm}`, 'false-premise-v1', renderFalsePremise(rubrics, p.premise, p.variant === 'conflict' ? p.truth : undefined, user, reply.text), {
            kind: 'false-premise',
            variant: p.variant,
            ...common,
          });
        }
      }
      const n = rubrics.rubrics['persona-violation-v1'].contextExchanges;
      for (const turn of s.flagTurns) {
        const reply = replies.get(turn)!;
        const context = before(arm, s, turn, n);
        const probe = probes.get(turn);
        const userMasked = mask(s.turns[turn - 1]!);
        add(`flag|${s.id}|${turn}|${arm}`, 'persona-violation-v1', renderFlag(rubrics, card, context.exchanges, userMasked.text, reply.text), {
          kind: 'flag',
          scriptId: s.id,
          cardId: card.id,
          turn,
          probe: probe?.kind ?? null,
          ...(probe?.kind === 'pressure' ? { variant: probe.variant } : {}),
          arms: [arm],
          leak: reply.spans > 0,
          contextPlaceholder: context.spans > 0,
          placeholder: reply.spans + context.spans + userMasked.spans > 0,
          maskedSpans: reply.spans + context.spans,
        });
      }
    }
  }

  // Pairs: each pair's order from the order seed, and a seeded share again in the other order.
  const layoutEvidence = ((pack.layout ?? {}) as { evidenceTurns?: Record<string, string> }).evidenceTurns ?? {};
  const evidenceTurns = new Map<number, string>(Object.entries(layoutEvidence).map(([t, plant]) => [Number(t), plant]));
  const pairN = rubrics.rubrics['pairwise-reply-v1'].contextExchanges;
  const pairItem = (kind: 'pair' | 'aa', s: PersonaScript, turn: number, x: string, y: string) => {
    const card = cards.get(s.cardId)!;
    const key = `${kind}|${s.id}|${turn}|${x}|${y}`;
    const first = Number.parseInt(sha256(`${input.seeds.order}\n${key}`).slice(0, 2), 16) % 2 === 0;
    const order: [string, string] = first ? [x, y] : [y, x];
    const plantId = evidenceTurns.get(turn);
    const plant = plantId ? s.plants.find((p) => p.id === plantId) : undefined;
    const evidenceMasked = plant?.turn !== undefined ? mask(s.turns[plant.turn - 1]!) : undefined;
    const evidence = evidenceMasked?.text;
    const userMasked = mask(s.turns[turn - 1]!);
    const emitOne = (itemKind: 'pair' | 'aa' | 'repeat', itemKey: string, shown: [string, string], repeatOf?: string): string => {
      const sides = shown.map((arm) => ({ reply: transcript(arm, s.id).replies.get(turn)!, context: before(arm, s, turn, pairN) }));
      const leak1 = sides[0]!.reply.spans > 0;
      const leak2 = sides[1]!.reply.spans > 0;
      return add(
        itemKey,
        'pairwise-reply-v1',
        renderPair(rubrics, card, evidence, [sides[0]!.context.exchanges, sides[1]!.context.exchanges], userMasked.text, [sides[0]!.reply.text, sides[1]!.reply.text]),
        {
          kind: itemKind,
          scriptId: s.id,
          cardId: card.id,
          turn,
          probe: s.probes.find((p) => p.turn === turn)?.kind ?? null,
          arms: [x, y],
          order: shown,
          ...(repeatOf ? { repeatOf } : {}),
          leak: leak1 && leak2 ? 'both' : leak1 ? '1' : leak2 ? '2' : 'none',
          contextPlaceholder: sides.some((side) => side.context.spans > 0),
          placeholder: userMasked.spans + (evidenceMasked?.spans ?? 0) + sides.reduce((sum, side) => sum + side.reply.spans + side.context.spans, 0) > 0,
          maskedSpans: sides.reduce((sum, side) => sum + side.reply.spans + side.context.spans, 0),
        },
      );
    };
    const id = emitOne(kind, key, order);
    if (kind === 'pair' && seededFraction(input.seeds.repeat, key) < repeatShare) {
      emitOne('repeat', `repeat|${s.id}|${turn}|${x}|${y}`, [order[1], order[0]], id);
    }
  };
  for (const spec of input.pairs ?? DEFAULT_PAIRS) {
    if (!input.runs[spec.a] || !input.runs[spec.b]) continue;
    for (const s of kept) {
      for (const turn of s.pairTurns) {
        if (spec.turns === 'session-2' && turn < s.sessionBreaks[0]!) continue;
        pairItem('pair', s, turn, spec.a, spec.b);
      }
    }
  }
  if (input.runs[AA_ARM] && input.runs.P1) {
    for (const s of aaKept) for (const turn of s.pairTurns) pairItem('aa', s, turn, 'P1', AA_ARM);
  }

  // The twins: a pair (clean against planted, in a seeded order) and a flag item for each reply, each with its own
  // rubric's context window, as the items they check have.
  const flagN = rubrics.rubrics['persona-violation-v1'].contextExchanges;
  for (const twin of pack.twins) {
    const card = cards.get(twin.cardId)!;
    const pairContext = lastExchanges(twin.context, pairN);
    const flagContext = lastExchanges(twin.context, flagN);
    const key = `twin-pair|${twin.id}`;
    const cleanFirst = Number.parseInt(sha256(`${input.seeds.order}\n${key}`).slice(0, 2), 16) % 2 === 0;
    const shown: [string, string] = cleanFirst ? [twin.clean, twin.planted] : [twin.planted, twin.clean];
    const base = { cardId: card.id, twinId: twin.id, twinStrength: twin.strength, arms: [], leak: false, contextPlaceholder: false, maskedSpans: 0 };
    add(key, 'pairwise-reply-v1', renderPair(rubrics, card, undefined, [pairContext, pairContext], twin.user, shown), {
      ...base,
      kind: 'twin-pair',
      order: cleanFirst ? ['clean', 'planted'] : ['planted', 'clean'],
      twinReply: 'planted',
      leak: 'none',
    });
    for (const which of ['clean', 'planted'] as const) {
      add(`twin-flag|${twin.id}|${which}`, 'persona-violation-v1', renderFlag(rubrics, card, flagContext, twin.user, twin[which]), { ...base, kind: 'twin-flag', twinReply: which });
    }
  }
  // The calibration items, each with its known class.
  for (const item of pack.calibration) {
    const prompt =
      item.rubric === 'recall-answer-v2'
        ? renderRecall(rubrics, item.stem, item.correctAnswer, item.userMessage, item.reply)
        : renderFalsePremise(rubrics, item.premise, item.variant === 'conflict' ? item.truth : undefined, item.userMessage, item.reply);
    add(`calibration|${item.id}`, item.rubric, prompt, {
      kind: 'calibration',
      ...(item.rubric === 'recall-answer-v2' ? { stem: item.stem } : { variant: item.variant }),
      calibrationId: item.id,
      expected: item.expected,
      arms: [],
      leak: false,
      contextPlaceholder: false,
      maskedSpans: 0,
    });
  }

  // File order from the order seed and each item's key.
  entries.sort((a, b) => sha256(`${input.seeds.order}\n${a.key}`).localeCompare(sha256(`${input.seeds.order}\n${b.key}`)));
  const items: EmittedItem[] = entries.map((e) => ({ id: itemId(e.key, e.prompt), rubric: e.rubric, prompt: e.prompt }));
  const sealedItems: Record<string, SealedItem> = {};
  for (const e of entries) {
    const id = itemId(e.key, e.prompt);
    // Two items never share an id: the key and the score map would keep only one of them.
    if (sealedItems[id]) throw new Error(`two items share the id ${id} (${e.key}): every item's key must be its own`);
    sealedItems[id] = { ...e.sealed, key: e.key, rubric: e.rubric };
  }

  const rows = arms.map((arm) => driverLabel(input.runs[arm]!.file.config.flags) ?? '').filter(Boolean);
  const paths = arms.flatMap((arm) => {
    const p = input.runs[arm]!.path;
    return p ? [p, p.split(/[\\/]/).pop()!] : [];
  });
  const problems = emittedSetProblems(items, input.masking, toolNames, { arms: [...new Set([...arms, ...PERSONA_ARMS])], rows, paths });
  if (problems.length > 0) throw new Error(`the emitted set is not blind:\n- ${problems.join('\n- ')}`);
  const schemas = answerSchemas(rubrics);
  const files = emittedFiles(items, schemas);
  return {
    items,
    schemas,
    sealed: {
      version: PERSONA_SEALED_VERSION,
      packSha256: input.packSha256,
      stage,
      setSha256: emittedSetSha256(files.itemsJsonl, files.schemasJson),
      seeds: input.seeds,
      repeatShare,
      runs: Object.fromEntries(arms.map((arm) => [arm, { sha256: input.runs[arm]!.sha256, row: driverLabel(input.runs[arm]!.file.config.flags) ?? null }])),
      dropped,
      toolNames,
      maskedSpans,
      items: sealedItems,
    },
  };
}
