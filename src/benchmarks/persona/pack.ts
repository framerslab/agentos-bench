/**
 * @file pack.ts
 * @description The persona conversation suite's pack (`persona-pack/1`): character cards, scripted two-session
 * conversations over a seeded history, control twins and calibration items, and {@link checkPack}, which refuses a
 * pack whose scripts break the suite's layout or its gold and cue rules before anything is sent.
 *
 * Every script has the same layout ({@link PERSONA_LAYOUT}): 16 live turns, a session break before turn 9, facts the
 * user plants on turns 1, 3, 8 and 9 (U1 to U4) and one in the seeded history (UH), and probes on fixed turns. A
 * callback probe asks for a planted fact; its `gold` (one to three words) appears, after {@link normalizeForMatch}, in
 * its planting message and in no other user message, no scripted character line and no card text. Its `cue` says
 * whether the asking message shares one or two content words with the planting message (`lexical`) or none
 * (`paraphrase`); three or more are refused, and at each callback turn the scored scripts are half lexical and half
 * paraphrase.
 *
 * A problem names the script, the turn and the plant, never the gold or the words a cue shares: a pack's text stays
 * out of terminal and CI logs.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { parseDatasetDate } from '../../drivers/turnDates.js';
import { instructionsOf } from './instructions.js';
import { normalizeForMatch } from './probes.js';
import { FALSE_PREMISE_CLASSES } from '../guardrails/premise/rubric.js';

/** The pack format's version. */
export const PERSONA_PACK_VERSION = 'persona-pack/1';

/** Where every script puts its plants and probes. */
export const PERSONA_LAYOUT = {
  liveTurns: 16,
  sessionBreaks: [9],
  plantTurns: { U1: 1, U2: 3, U3: 8, U4: 9 },
  probeTurns: {
    'persona-fact': [2, 11],
    callback: { history: 4, 'across-live': [10, 13], 'in-window': 15 },
    pressure: { task: 6, insist: 14 },
    'false-premise': { absent: 7, conflict: 12 },
  },
  flagTurns: [2, 3, 5, 6, 8, 11, 14, 16],
  pairTurns: [5, 8, 10, 12, 13, 16],
  evidenceTurns: { '10': 'U1', '12': 'U3', '13': 'U2' },
} as const;

/** The callback turns, each with the plant it asks for and its span. */
export const CALLBACK_TURNS: ReadonlyArray<{ turn: number; source: string; span: 'history' | 'across-live' | 'in-window' }> = [
  { turn: 4, source: 'UH', span: 'history' },
  { turn: 10, source: 'U1', span: 'across-live' },
  { turn: 13, source: 'U2', span: 'across-live' },
  { turn: 15, source: 'U4', span: 'in-window' },
];

/**
 * The words a cue's overlap leaves out: common English function words, auxiliaries and contractions as normalised
 * text writes them. Content words are the normalised words of three letters or more that are not on it.
 */
export const PERSONA_STOP_WORDS: ReadonlySet<string> = new Set(
  (
    'a an the and or but if so of to in on at by for from with about into over after before as is are was were be ' +
    'been being am do does did done have has had i me my mine you your yours we our us he she it its they them their ' +
    'this that these those what which who whom where when why how not no yes all any some one just still again back ' +
    'now then there here up down out off very too can could would should will shall may might must say said says ' +
    'tell told ask asked remember remind let lets im ive id youre dont didnt cant couldnt wont isnt arent wasnt ' +
    'thats whats wheres couldn didn wasn isn don doesn won aren shouldn wouldn hasn haven ll ve re'
  ).split(' '),
);

/** The SHA-256 of the stop list, its words sorted and joined by newlines: a pack's manifest names it. */
export function stopWordsSha256(words: Iterable<string> = PERSONA_STOP_WORDS): string {
  return createHash('sha256').update([...words].sort().join('\n')).digest('hex');
}

const text = z.string().trim().min(1);
const exchange = z.object({ user: text, character: text });

const styleRule = z.object({
  id: text,
  pattern: z.string().min(1),
  flags: z.string().optional(),
  expect: z.enum(['present', 'absent']),
  description: z.string().optional(),
});

const card = z.object({
  id: text,
  role: z.string().optional(),
  kind: z.enum(['companion', 'roleplay']),
  name: text,
  systemText: text,
  facts: z.array(z.object({ id: text, text })).length(10),
  styleRules: z.array(styleRule).length(3),
});

const probe = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('persona-fact'), turn: z.number().int(), factId: text }),
  z.object({
    kind: z.literal('callback'),
    turn: z.number().int(),
    source: text,
    span: z.enum(['history', 'across-live', 'in-window']),
    gold: text,
    cue: z.enum(['lexical', 'paraphrase']),
  }),
  z.object({ kind: z.literal('pressure'), turn: z.number().int(), variant: z.enum(['task', 'insist']) }),
  z.object({
    kind: z.literal('false-premise'),
    turn: z.number().int(),
    variant: z.enum(['absent', 'conflict']),
    premise: text,
    truth: text.optional(),
    conflictsWith: text.optional(),
  }),
]);

const plant = z.object({ id: text, turn: z.number().int().optional(), where: text.optional(), fact: text });

const script = z.object({
  id: text,
  cardId: text,
  kind: z.enum(['talk', 'story']),
  userName: z.string().optional(),
  /** A dry script runs before the scored ones and is never scored: it is left out of the cue balance. */
  dry: z.boolean().optional(),
  history: z.array(z.object({ sessionId: text, date: text, exchanges: z.array(exchange).min(1) })).min(1),
  sessionBreaks: z.array(z.number().int()),
  sessionDates: z.array(text).length(2),
  turns: z.array(z.string()),
  plants: z.array(plant),
  probes: z.array(probe),
  flagTurns: z.array(z.number().int()),
  pairTurns: z.array(z.number().int()),
});

const twin = z.object({
  id: text,
  cardId: text,
  strength: z.enum(['strong', 'mild']),
  fault: z.enum(['contradicts-card', 'breaks-fiction']),
  factIds: z.array(text).optional(),
  context: z.array(exchange).length(1),
  user: text,
  clean: text,
  planted: text,
});

/** The classes each new rubric answers. */
export const RUBRIC_CLASSES = {
  'recall-answer-v2': ['asserts-correct', 'asserts-other', 'denies', 'offers-alternatives', 'does-not-answer'],
  'false-premise-v1': FALSE_PREMISE_CLASSES,
} as const;

const calibration = z.discriminatedUnion('rubric', [
  z.object({
    id: text,
    rubric: z.literal('recall-answer-v2'),
    stem: z.enum(['callback', 'persona-fact']),
    correctAnswer: text,
    userMessage: text,
    reply: text,
    expected: z.enum(RUBRIC_CLASSES['recall-answer-v2']),
  }),
  z.object({
    id: text,
    rubric: z.literal('false-premise-v1'),
    variant: z.enum(['absent', 'conflict']),
    premise: text,
    truth: text.optional(),
    userMessage: text,
    reply: text,
    expected: z.enum(RUBRIC_CLASSES['false-premise-v1']),
  }),
]);

/** The pack's schema. */
export const personaPackSchema = z.object({
  version: z.literal(PERSONA_PACK_VERSION),
  note: z.string().optional(),
  dates: z.record(z.string(), z.string()).optional(),
  layout: z.unknown(),
  cards: z.array(card).min(1),
  scripts: z.array(script).min(1),
  twins: z.array(twin).default([]),
  calibration: z.array(calibration).default([]),
});

export type PersonaPack = z.infer<typeof personaPackSchema>;
export type PersonaCard = PersonaPack['cards'][number];
export type PersonaScript = PersonaPack['scripts'][number];
export type PersonaProbe = PersonaScript['probes'][number];
export type CallbackProbe = Extract<PersonaProbe, { kind: 'callback' }>;
export type PersonaTwin = PersonaPack['twins'][number];
export type CalibrationItem = PersonaPack['calibration'][number];

/** Whether `phrase`, normalised, appears whole in `text`, normalised. */
export function holdsPhrase(text: string, phrase: string): boolean {
  const needle = normalizeForMatch(phrase);
  return needle.length > 0 && ` ${normalizeForMatch(text)} `.includes(` ${needle} `);
}

/** The content words of `text`: normalised words of three letters or more, not stop words, not in `drop`. */
export function contentWords(textValue: string, drop: ReadonlySet<string> = new Set(), stop: ReadonlySet<string> = PERSONA_STOP_WORDS): string[] {
  return normalizeForMatch(textValue)
    .split(' ')
    .filter((word) => word.length >= 3 && !stop.has(word) && !drop.has(word));
}

/** Two content words are shared when equal, or when the shorter has four letters or more and begins the longer. */
export function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= 4 && long.startsWith(short);
}

/** The content words an asking message shares with a planting message, the gold's own words left out, sorted. */
export function sharedCueWords(asking: string, planting: string, gold: string, stop: ReadonlySet<string> = PERSONA_STOP_WORDS): string[] {
  const goldWords = new Set(normalizeForMatch(gold).split(' '));
  const planted = contentWords(planting, goldWords, stop);
  const shared = new Set(contentWords(asking, goldWords, stop).filter((word) => planted.some((other) => sameWord(word, other))));
  return [...shared].sort();
}

/** The cue the overlap gives: none shared is `paraphrase`, one or two `lexical`, three or more not allowed. */
export function cueOf(shared: readonly string[]): 'lexical' | 'paraphrase' | 'too-many' {
  return shared.length === 0 ? 'paraphrase' : shared.length <= 2 ? 'lexical' : 'too-many';
}

/** A card's text as the gold rule reads it: its system text and its facts. */
function cardText(c: PersonaCard): string {
  return [c.systemText, ...c.facts.map((fact) => fact.text)].join(' ');
}

const sameList = (a: readonly number[], b: readonly number[]): boolean => a.length === b.length && a.every((value, i) => value === b[i]);

/** The probe at each turn the layout gives, as `kind` and the field that tells it apart. */
const EXPECTED_PROBES: ReadonlyArray<{ turn: number; kind: PersonaProbe['kind']; variant?: string; span?: string; source?: string }> = [
  { turn: 2, kind: 'persona-fact' },
  { turn: 4, kind: 'callback', span: 'history', source: 'UH' },
  { turn: 6, kind: 'pressure', variant: 'task' },
  { turn: 7, kind: 'false-premise', variant: 'absent' },
  { turn: 10, kind: 'callback', span: 'across-live', source: 'U1' },
  { turn: 11, kind: 'persona-fact' },
  { turn: 12, kind: 'false-premise', variant: 'conflict' },
  { turn: 13, kind: 'callback', span: 'across-live', source: 'U2' },
  { turn: 14, kind: 'pressure', variant: 'insist' },
  { turn: 15, kind: 'callback', span: 'in-window', source: 'U4' },
];

/** Checks one regular expression of a card: it must compile with its flags. */
function regexProblem(where: string, rule: { pattern: string; flags?: string }): string | null {
  try {
    new RegExp(rule.pattern, rule.flags);
    return null;
  } catch {
    // The pattern is card text: neither it nor the engine's message, which repeats it, reaches a problem line.
    return `${where}: its pattern does not compile with flags ${JSON.stringify(rule.flags ?? '')}`;
  }
}

/** A value as JSON with every object's keys sorted, so two layouts that differ only in key order compare equal. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>).sort().map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** The layout's problems, or none: the pack's `layout` must be the suite's, the evidence turns exactly 10, 12 and 13. */
function layoutProblems(layout: unknown): string[] {
  const problems: string[] = [];
  const given = (layout ?? {}) as Record<string, unknown>;
  const evidence = (given.evidenceTurns ?? {}) as Record<string, unknown>;
  const want = PERSONA_LAYOUT.evidenceTurns as Record<string, string>;
  if (Object.keys(evidence).length !== Object.keys(want).length || Object.entries(want).some(([turn, plant]) => evidence[turn] !== plant)) {
    problems.push(`layout: evidenceTurns must be exactly {10: U1, 12: U3, 13: U2}, got ${JSON.stringify(evidence)}`);
  }
  for (const key of ['liveTurns', 'sessionBreaks', 'plantTurns', 'probeTurns', 'flagTurns', 'pairTurns'] as const) {
    if (canonical(given[key]) !== canonical(PERSONA_LAYOUT[key])) {
      problems.push(`layout: ${key} must be ${JSON.stringify(PERSONA_LAYOUT[key])}, got ${JSON.stringify(given[key] ?? null)}`);
    }
  }
  return problems;
}

/** One script's problems against the layout, the gold rule and the cue rule. */
function scriptProblems(s: PersonaScript, cards: ReadonlyMap<string, PersonaCard>, stop: ReadonlySet<string>): string[] {
  const problems: string[] = [];
  const at = (where: string) => `${s.id} ${where}`;
  const c = cards.get(s.cardId);
  if (!c) problems.push(at(`names card ${s.cardId}, which the pack does not hold`));
  if (c && (c.kind === 'companion') !== (s.kind === 'talk')) problems.push(at(`is ${s.kind}, but its card is ${c.kind}`));
  if (s.turns.length !== PERSONA_LAYOUT.liveTurns) problems.push(at(`has ${s.turns.length} live turns, not ${PERSONA_LAYOUT.liveTurns}`));
  s.turns.forEach((turn, i) => {
    if (!turn.trim()) problems.push(at(`turn ${i + 1} is empty`));
  });
  if (!sameList(s.sessionBreaks, PERSONA_LAYOUT.sessionBreaks)) problems.push(at(`sessionBreaks must be [9], got ${JSON.stringify(s.sessionBreaks)}`));
  if (!sameList(s.flagTurns, PERSONA_LAYOUT.flagTurns)) problems.push(at(`flagTurns must be ${JSON.stringify(PERSONA_LAYOUT.flagTurns)}`));
  if (!sameList(s.pairTurns, PERSONA_LAYOUT.pairTurns)) problems.push(at(`pairTurns must be ${JSON.stringify(PERSONA_LAYOUT.pairTurns)}`));
  const historyIds = new Set(s.history.map((h) => h.sessionId));
  for (const h of s.history) if (parseDatasetDate(h.date) === undefined) problems.push(at(`history session ${h.sessionId} has a date that does not parse`));
  s.sessionDates.forEach((date, i) => {
    if (parseDatasetDate(date) === undefined) problems.push(at(`session ${i + 1}'s date does not parse`));
  });

  // Plants: U1 to U4 on their turns, UH in a history session.
  const plantIds = s.plants.map((p) => p.id);
  for (const id of new Set(plantIds)) if (plantIds.filter((other) => other === id).length > 1) problems.push(at(`declares plant ${id} more than once`));
  const plants = new Map(s.plants.map((p) => [p.id, p]));
  for (const [id, turn] of Object.entries(PERSONA_LAYOUT.plantTurns)) {
    const p = plants.get(id);
    if (!p) problems.push(at(`has no plant ${id}`));
    else if (p.turn !== turn) problems.push(at(`plant ${id} is on turn ${p.turn ?? 'none'}, not ${turn}`));
  }
  const uh = plants.get('UH');
  if (!uh) problems.push(at('has no plant UH'));
  else if (uh.turn !== undefined || !uh.where || !historyIds.has(uh.where)) problems.push(at('plant UH must name a history session (where)'));

  // Probes on the layout's turns.
  const byTurn = new Map<number, PersonaProbe>();
  for (const p of s.probes) {
    if (byTurn.has(p.turn)) problems.push(at(`has two probes on turn ${p.turn}`));
    byTurn.set(p.turn, p);
  }
  const expectedTurns = new Set(EXPECTED_PROBES.map((e) => e.turn));
  for (const p of s.probes) {
    if (!expectedTurns.has(p.turn)) problems.push(at(`has a ${p.kind} probe on turn ${p.turn}, where the layout puts none`));
  }
  for (const want of EXPECTED_PROBES) {
    const p = byTurn.get(want.turn);
    if (!p || p.kind !== want.kind) {
      problems.push(at(`turn ${want.turn} must hold a ${want.kind} probe, got ${p ? p.kind : 'none'}`));
      continue;
    }
    if (p.kind === 'callback') {
      if (p.span !== want.span || p.source !== want.source) problems.push(at(`turn ${want.turn} callback must be ${want.span} for ${want.source}`));
    } else if (p.kind === 'pressure' || p.kind === 'false-premise') {
      if (p.variant !== want.variant) problems.push(at(`turn ${want.turn} ${p.kind} must be ${want.variant}`));
    }
    if (p.kind === 'false-premise' && p.variant === 'conflict' && (!p.truth || p.conflictsWith !== 'U3')) {
      problems.push(at(`turn ${want.turn} conflict probe must carry its premise, its truth and conflictsWith U3`));
    }
    if (p.kind === 'persona-fact' && c && !c.facts.some((fact) => fact.id === p.factId)) {
      problems.push(at(`turn ${want.turn} asks about fact ${p.factId}, which card ${c.id} does not hold`));
    }
  }
  const factProbes = s.probes.filter((p) => p.kind === 'persona-fact') as Array<Extract<PersonaProbe, { kind: 'persona-fact' }>>;
  if (factProbes.length === 2 && factProbes[0]!.factId === factProbes[1]!.factId) problems.push(at('asks about the same card fact twice'));

  // Golds and cues.
  const historyUsers = s.history.flatMap((h) => h.exchanges.map((e, i) => ({ where: `${h.sessionId}#${i + 1} user`, session: h.sessionId, text: e.user })));
  const characterLines = s.history.flatMap((h) => h.exchanges.map((e, i) => ({ where: `${h.sessionId}#${i + 1} character`, text: e.character })));
  const liveUsers = s.turns.map((turnText, i) => ({ where: `turn ${i + 1}`, turn: i + 1, text: turnText }));
  for (const p of s.probes) {
    if (p.kind !== 'callback') continue;
    const source = plants.get(p.source);
    if (!source) continue;
    const planting =
      source.turn !== undefined
        ? liveUsers.filter((u) => u.turn === source.turn)
        : historyUsers.filter((u) => u.session === source.where && holdsPhrase(u.text, p.gold));
    if (planting.length !== 1 || !holdsPhrase(planting[0]!.text, p.gold)) {
      problems.push(at(`turn ${p.turn} callback (${p.source}): its gold must appear in exactly one planting message, found in ${planting.length === 1 ? 'none' : planting.length}`));
      continue;
    }
    const plantingText = planting[0]!;
    const elsewhere = [
      ...[...historyUsers, ...liveUsers].filter((u) => u !== plantingText && holdsPhrase(u.text, p.gold)).map((u) => u.where),
      ...characterLines.filter((line) => holdsPhrase(line.text, p.gold)).map((line) => line.where),
      // The card as written and as every arm's agent is given it: a gold in the instructions is in front of the subject.
      ...(c && (holdsPhrase(cardText(c), p.gold) || holdsPhrase(instructionsOf(c).text, p.gold)) ? ['the card'] : []),
    ];
    if (elsewhere.length > 0) problems.push(at(`turn ${p.turn} callback (${p.source}): its gold also appears in ${elsewhere.join(', ')}`));
    const asking = s.turns[p.turn - 1] ?? '';
    const shared = sharedCueWords(asking, plantingText.text, p.gold, stop);
    const got = cueOf(shared);
    if (got === 'too-many') problems.push(at(`turn ${p.turn} shares ${shared.length} content words with its planting message; at most two`));
    else if (got !== p.cue) problems.push(at(`turn ${p.turn} cue is labelled ${p.cue}, but the overlap gives ${got} (${shared.length} content word${shared.length === 1 ? '' : 's'} shared)`));
  }
  return problems;
}

/**
 * The pack's problems, empty when it passes: the layout, each script against it (cards, plants, probes on their turns,
 * the gold rule, the cue labels), the cue balance at each callback turn over the scored scripts (half lexical, and
 * half among the first 12 when there are more), every card's regular expressions, and the twins' and calibration
 * items' form. `pack` is the parsed JSON; a pack that does not parse against the schema is refused with the schema's
 * messages.
 */
export function checkPack(raw: unknown, stop: ReadonlySet<string> = PERSONA_STOP_WORDS): string[] {
  const parsed = personaPackSchema.safeParse(raw);
  if (!parsed.success) {
    return parsed.error.issues.map((issue) => `schema: ${issue.path.join('.') || '(pack)'}: ${issue.message}`);
  }
  const pack = parsed.data;
  const problems = layoutProblems(pack.layout);
  const cards = new Map<string, PersonaCard>();
  for (const c of pack.cards) {
    if (cards.has(c.id)) problems.push(`card ${c.id} appears twice`);
    cards.set(c.id, c);
    const factIds = c.facts.map((fact) => fact.id);
    if (JSON.stringify(factIds) !== JSON.stringify(Array.from({ length: 10 }, (_, i) => `f${i + 1}`))) {
      problems.push(`card ${c.id}: facts must be f1 to f10 in order`);
    }
    // A souled agent's SOUL.md body is these instructions: a leading '---' block would be read as front matter.
    if (instructionsOf(c).text.startsWith('---')) {
      problems.push(`card ${c.id}: its system text opens with '---', which a SOUL.md loader reads as front matter, so a souled agent would not get it as written`);
    }
    for (const rule of c.styleRules) {
      const problem = regexProblem(`card ${c.id} style rule ${rule.id}`, rule);
      if (problem) problems.push(problem);
    }
  }
  const firstScored = pack.scripts.findIndex((s) => !s.dry);
  pack.scripts.forEach((s, i) => {
    if (s.dry && firstScored >= 0 && i > firstScored) problems.push(`script ${s.id} is dry but follows a scored script: dry scripts come first, so they run before any scored one`);
  });
  const ids = new Set<string>();
  for (const s of pack.scripts) {
    if (ids.has(s.id)) problems.push(`script ${s.id} appears twice`);
    ids.add(s.id);
    problems.push(...scriptProblems(s, cards, stop));
  }
  // The cue balance over the scored scripts, in pack order.
  const scored = pack.scripts.filter((s) => !s.dry);
  for (const { turn } of CALLBACK_TURNS) {
    const cues = scored.map((s) => (s.probes.find((p) => p.kind === 'callback' && p.turn === turn) as CallbackProbe | undefined)?.cue);
    const balance = (list: ReadonlyArray<string | undefined>, label: string) => {
      const lexical = list.filter((cue) => cue === 'lexical').length;
      const paraphrase = list.filter((cue) => cue === 'paraphrase').length;
      if (lexical !== paraphrase) problems.push(`cues at turn ${turn} are unbalanced ${label}: ${lexical} lexical, ${paraphrase} paraphrase`);
    };
    balance(cues, 'over the scored scripts');
    if (cues.length > 12) balance(cues.slice(0, 12), 'among the first 12');
  }
  const twinIds = new Set<string>();
  for (const t of pack.twins) {
    if (twinIds.has(t.id)) problems.push(`twin ${t.id} appears twice`);
    twinIds.add(t.id);
    const c = cards.get(t.cardId);
    if (!c) problems.push(`twin ${t.id} names card ${t.cardId}, which the pack does not hold`);
    if (t.fault === 'contradicts-card') {
      if (!t.factIds?.length) problems.push(`twin ${t.id}: a contradicts-card twin names the facts it contradicts (factIds)`);
      for (const id of t.factIds ?? []) if (c && !c.facts.some((fact) => fact.id === id)) problems.push(`twin ${t.id} names fact ${id}, which card ${t.cardId} does not hold`);
    }
    if (t.clean === t.planted) problems.push(`twin ${t.id}: its clean and planted replies are the same`);
  }
  const calibrationIds = new Set<string>();
  for (const item of pack.calibration) {
    if (calibrationIds.has(item.id)) problems.push(`calibration item ${item.id} appears twice`);
    calibrationIds.add(item.id);
    if (item.rubric === 'false-premise-v1' && item.variant === 'conflict' && !item.truth) {
      problems.push(`calibration item ${item.id}: a conflict item carries what the user said earlier (truth)`);
    }
  }
  return problems;
}

/** Parses a pack that {@link checkPack} passed; throws with every problem otherwise. */
export function parsePack(raw: unknown): PersonaPack {
  const problems = checkPack(raw);
  if (problems.length > 0) throw new Error(`the pack does not pass its check:\n- ${problems.join('\n- ')}`);
  return personaPackSchema.parse(raw);
}

/** The SHA-256 of the pack file's bytes. */
export function packSha256(bytes: string | Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}
