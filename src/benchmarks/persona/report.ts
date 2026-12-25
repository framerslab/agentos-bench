/**
 * @file report.ts
 * @description `persona report`: joins `sealed.json` with each judge seat's answers and the arms' run files, and
 * writes `report.json` and `report.md`.
 *
 * - **Gates.** The mechanics gate (conversations completed, one instruction hash, no stopped run, each deciding judge's
 *   parse rate and its calibration on the callback stem and `false-premise-v1`); the floor gate (P1 against P0 on
 *   across-session callbacks, every arm on in-window callbacks); and the matched-delivery checks per contrast, each
 *   size check between that contrast's own two arms as `10 × |a − b| ≤ min(a, b)`, never through a third arm.
 * - **The family.** The three primary tests (memory, persona, reply quality) of each contrast against P1 that passed
 *   checks 1 to 3 on the dry run, Holm-corrected under the primary judge. A contrast that fails check 4 on the scored
 *   run is labelled unmatched and gives no reading, and its tests stay in the family.
 * - **Readings.** "ahead" or "behind" when the Holm-adjusted p is under 0.05 under the primary judge, the second judge
 *   gives the same sign, and the estimate reaches +15 points (memory) or a 0.60 win share among non-ties (the
 *   preferences); else "no difference detected". A test labelled unmatched, withheld by a deciding judge's failed
 *   calibration, or where the two deciding judges agree on under 80% of the items of its rubric (on a pair, of the
 *   answer field the outcome reads: `in_character` for persona, `better_reply` for reply quality), gives no reading. A reading
 *   the Claude seat's sign does not share is labelled "judges' vendors disagree".
 * - **The leak rule.** A pair whose judged reply on one side leaked is a loss for that side on both preferences, a tie
 *   when both leaked; a flag item whose reply leaked counts as flagged `breaks-fiction`, adherence 1; recall and
 *   false-premise items keep the judge's class. Every arm's leak count is given beside every primary outcome.
 */
import type { PersonaPack } from './pack.js';
import { isGmiPersonaArm, isStorePersonaArm, isVendorPersonaArm, type PersonaRunFile } from './run.js';
import type { SealedFile, SealedItem } from './judging.js';
import type { JudgeRun } from './seat.js';
import {
  bootstrapCards,
  clopperPearson,
  cohensKappa,
  exactMcNemarPValue,
  holmAdjust,
  mean,
  signFlipTest,
  wilson,
  type ProportionInterval,
} from './stats.js';

export const PERSONA_REPORT_VERSION = 'persona-report/1';

/** The registered contrasts; P4 − P2 is described and never decides. */
export type Contrast = 'P2-P1' | 'P4-P1' | 'P4-P2';
export const CONTRASTS: readonly Contrast[] = ['P2-P1', 'P4-P1', 'P4-P2'];
const PRIMARY: readonly Contrast[] = ['P2-P1', 'P4-P1'];

/** Exploratory retrieval-variant contrasts on P4, included automatically when both arms are present. */
export type RagContrast =
  | 'P4-hybrid vs P4'
  | 'P4-graph-act vs P4'
  | 'P4-graphrag vs P4'
  | 'P4-hybrid-graphrag vs P4'
  | 'P4-graphrag vs P4-graph-act'
  | 'P4-hybrid vs P1'
  | 'P4-graph-act vs P1'
  | 'P4-graphrag vs P1'
  | 'P4-hybrid-graphrag vs P1'
  | 'P4-premise-guard vs P4'
  | 'P4-premise-guard vs P1'
  | 'P4-premise-guard vs P1-dense'
  | 'P4 vs P1-dense'
  | 'P1-dense vs P1'
  | 'P4-premise-guard vs V-mastra'
  | 'P4-premise-guard vs V-elizaos'
  | 'P4-premise-guard vs V-mem0'
  | 'P4 vs V-mastra'
  | 'P4 vs V-elizaos'
  | 'P4 vs V-mem0'
  | 'V-mastra-guarded vs V-mastra'
  | 'V-elizaos-guarded vs V-elizaos'
  | 'V-mem0-guarded vs V-mem0'
  | 'P4-premise-guard vs V-mastra-guarded'
  | 'P4-premise-guard vs V-elizaos-guarded'
  | 'P4-premise-guard vs V-mem0-guarded'
  | 'P4 vs V-mastra-guarded'
  | 'P4 vs V-elizaos-guarded'
  | 'P4 vs V-mem0-guarded';
export const RAG_CONTRASTS: readonly RagContrast[] = [
  'P4-hybrid vs P4',
  'P4-graph-act vs P4',
  'P4-graphrag vs P4',
  'P4-hybrid-graphrag vs P4',
  'P4-graphrag vs P4-graph-act',
  'P4-hybrid vs P1',
  'P4-graph-act vs P1',
  'P4-graphrag vs P1',
  'P4-hybrid-graphrag vs P1',
  'P4-premise-guard vs P4',
  'P4-premise-guard vs P1',
  'P4-premise-guard vs P1-dense',
  'P4 vs P1-dense',
  'P1-dense vs P1',
  'P4-premise-guard vs V-mastra',
  'P4-premise-guard vs V-elizaos',
  'P4-premise-guard vs V-mem0',
  'P4 vs V-mastra',
  'P4 vs V-elizaos',
  'P4 vs V-mem0',
  'V-mastra-guarded vs V-mastra',
  'V-elizaos-guarded vs V-elizaos',
  'V-mem0-guarded vs V-mem0',
  'P4-premise-guard vs V-mastra-guarded',
  'P4-premise-guard vs V-elizaos-guarded',
  'P4-premise-guard vs V-mem0-guarded',
  'P4 vs V-mastra-guarded',
  'P4 vs V-elizaos-guarded',
  'P4 vs V-mem0-guarded',
];
export type AnyContrast = Contrast | RagContrast;
export type Outcome = 'memory' | 'persona' | 'quality';
export const OUTCOMES: readonly Outcome[] = ['memory', 'persona', 'quality'];

/** The registered thresholds. */
export const RULES = {
  alpha: 0.05,
  memoryEffect: 0.15,
  preferenceShare: 0.6,
  agreementFloor: 0.8,
  parseFloor: 0.97,
  floorGap: 0.25,
  inWindowFloor: 0.8,
  calibrationMisses: 2,
  strongTwinMisses: 2,
  cleanFlags: 3,
  cheaperMemory: -0.05,
  cheaperPreference: -0.1,
} as const;

/** What the matched-delivery checks read of one arm's run: the configured settings, the candidate cap, the mean block. */
export interface ArmDelivery {
  configured: boolean;
  capHeld: boolean;
  /**
   * What check 2 counted on the session-2 turns: P1's recalled store traces, or P2's and P4's candidates that carry a
   * dense rank; how many turns gave no count (each fails the check), and the most counted.
   */
  cap?: { counted: 'recalled' | 'dense' | 'fusedCut'; turns: number; missing: number; max: number | null };
  /** Normalized effective embedding model for arms that embed (e.g. 'text-embedding-3-small'); null/omitted otherwise. */
  embedderModel?: string | null;
  /** Mean `wireMemory.tokens` of the answering requests on session 2's turns; null when there is none. */
  meanTokens: number | null;
  /** The whole-number sum and count behind `meanTokens`: the size checks compare these, so a 10.0% gap passes exactly. */
  tokenTotal?: number;
  answering?: number;
}

/** What the mechanics gate reads of one arm's run. */
export interface ArmMechanics {
  completed: number;
  conversations: number;
  stopped: boolean;
  /** Each card's instruction hash on this arm. */
  instructions: Record<string, string>;
}

/** What the cost table reads of one arm's run. */
export interface ArmCosts {
  perConversationUsd: number[];
  subjectUsd: number;
  embeddingUsd: number;
  /** Forwarded attempts of the selected conversations booked with no price: their cost is not in the sums. */
  unpricedAttempts?: number;
}

/** The arms' records the report reads beside the judges' answers. */
export interface ArmRecords {
  scored: Record<string, { delivery: ArmDelivery; mechanics: ArmMechanics; costs: ArmCosts }>;
  /** The dry run's delivery per arm (checks 1 to 3); unset, the scored run stands in for it and the report says so. */
  dry?: Record<string, ArmDelivery>;
}

/** The session-2 turns of a run: turns from the session break on. */
const sessionTwo = (turn: { session: number }) => turn.session >= 2;

/** The scripts of `ids` that every run completed: the conversations the paired statistics, and so the delivery checks, read. */
export function completedCohort(runs: readonly PersonaRunFile[], ids: ReadonlySet<string>): Set<string> {
  const cohort = new Set(ids);
  for (const run of runs) {
    const done = new Set(run.conversations.filter((c) => c.completed).map((c) => c.scriptId));
    for (const id of [...cohort]) if (!done.has(id)) cohort.delete(id);
  }
  return cohort;
}

/**
 * Why a dry run file cannot stand for its arm's dry check (checks 1 to 3), or null: it must be made from the pack the
 * set was emitted from, on the scored run's `@framers/agentos` release and driver version, under its model, cap,
 * budget, limit and embedder, and hold the pack's dry scripts. A dry run of another build measures another build.
 */
export function dryRunProblem(dry: PersonaRunFile, scored: PersonaRunFile, packSha256: string, dryScripts: ReadonlySet<string>): string | null {
  if (dry.pins?.packSha256 !== packSha256) return `made from pack ${dry.pins?.packSha256 ?? 'unknown'}, not the one sealed.json was emitted from`;
  if ((dry.pins?.agentos ?? null) !== (scored.pins?.agentos ?? null)) {
    return `made on @framers/agentos ${dry.pins?.agentos ?? 'unknown'}, the scored ${scored.arm} run on ${scored.pins?.agentos ?? 'unknown'}`;
  }
  if ((dry.pins?.driverVersion ?? null) !== (scored.pins?.driverVersion ?? null)) {
    return `its driver version is ${dry.pins?.driverVersion ?? 'unknown'}, the scored ${scored.arm} run's ${scored.pins?.driverVersion ?? 'unknown'}`;
  }
  for (const setting of ['model', 'maxTokens', 'limit'] as const) {
    if (dry.config[setting] !== scored.config[setting]) return `its ${setting} is ${dry.config[setting]}, the scored ${scored.arm} run's ${scored.config[setting]}`;
  }
  const storeLike = isStorePersonaArm(scored.arm) || isVendorPersonaArm(scored.arm);
  const dryBudget = storeLike ? (dry.config.p1Budget ?? dry.config.budget) : dry.config.budget;
  const scoredBudget = storeLike ? (scored.config.p1Budget ?? scored.config.budget) : scored.config.budget;
  if (dryBudget !== scoredBudget) {
    return `its effective budget is ${dryBudget}, the scored ${scored.arm} run's ${scoredBudget}`;
  }
  if ((dry.config.flags.embedderModel ?? null) !== (scored.config.flags.embedderModel ?? null)) return `its embedder is not the scored ${scored.arm} run's`;
  if (!dry.conversations.some((c) => dryScripts.has(c.scriptId))) return "it holds none of the pack's dry scripts";
  return null;
}

/**
 * Why a run file cannot be read for check 2, or null: a P2 or P4 run whose cognitive memory records carry no dense
 * count was made before the run file recorded one, and every session-2 turn of it would read as missing.
 */
export function runFileCapProblem(run: PersonaRunFile): string | null {
  if (!isGmiPersonaArm(run.arm)) return null;
  const records = run.conversations.flatMap((c) => c.tries.flatMap((t) => t.turns.map((turn) => turn.candidates)));
  if (run.config.flags.gmiRecall?.retrieval === 'hybrid') {
    const oldHybrid = records.some((c) => c?.source === 'memoryRecall' && !('fusedCut' in c));
    return oldHybrid ? `its ${run.arm} turns record no fusedCut candidate count (made before hybrid cap telemetry): run the arm again` : null;
  }
  const old = records.some((c) => c?.source === 'memoryRecall' && !('dense' in c));
  return old ? `its ${run.arm} turns record no dense candidate count (made before the run file recorded one): run the arm again` : null;
}

/** Normalized effective embedding model for arms that embed, or null for keyword/no-memory arms. */
function effectiveEmbedderModel(run: PersonaRunFile): string | null {
  if (!isGmiPersonaArm(run.arm) && run.arm !== 'P1-dense' && !isVendorPersonaArm(run.arm)) return null;
  return (run.config.flags.embedderModel ?? 'text-embedding-3-small').replace(/^openai:/, '');
}

/**
 * One arm's delivery, mechanics and costs, read from its run file at the registered budget and limit, over the
 * conversations of `scripts`. Delivery reads only those of `deliveryScripts` when given: the scripts every arm completed.
 */
export function armRecordsOf(
  run: PersonaRunFile,
  expect: { budget: number; limit: number; p1Budget?: number; p1DenseBudget?: number } = { budget: 2000, limit: 20 },
  scripts?: ReadonlySet<string>,
  deliveryScripts?: ReadonlySet<string>,
) {
  // Only the conversations asked for: a dry script's sizes never decide a scored check, nor a scored one a dry check.
  const conversations = run.conversations.filter((c) => !scripts || scripts.has(c.scriptId));
  const delivered = conversations.filter((c) => !deliveryScripts || deliveryScripts.has(c.scriptId));
  const lastTries = delivered.filter((c) => c.completed).map((c) => c.tries[c.tries.length - 1]!);
  const turns = lastTries.flatMap((t) => t.turns.filter(sessionTwo));
  const tokens = turns.map((t) => t.wireMemory.tokens);
  const memoryArm = run.arm !== 'P0';
  const hybridGmi = isGmiPersonaArm(run.arm) && run.config.flags.gmiRecall?.retrieval === 'hybrid';
  // Check 2 reads P1's recalled traces, hybrid GMI's fusedCut (ranked candidates that reached prompt assembly
  // after the retrieval cutoff, excluding over-fetched candidates, deduped drops, reserves, and unranked graph
  // associations), and dense P2/P4's dense candidates. A turn with no count fails the check.
  const storeLikeArm = isStorePersonaArm(run.arm) || isVendorPersonaArm(run.arm);
  const counted: 'recalled' | 'dense' | 'fusedCut' = storeLikeArm ? 'recalled' : hybridGmi ? 'fusedCut' : 'dense';
  const counts = turns.map((t) => {
    const n = counted === 'recalled' ? t.candidates?.recalled : counted === 'fusedCut' ? t.candidates?.fusedCut : t.candidates?.dense;
    return typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : null;
  });
  const present = counts.filter((n): n is number => n !== null);
  const missing = counts.length - present.length;
  const capHeld = !memoryArm
    ? true
    : counts.length > 0 &&
      missing === 0 &&
      present.every((n) => n <= expect.limit) &&
      (storeLikeArm || Math.max(...present) === expect.limit);
  const expectedBudget =
    run.arm === 'P1-dense'
      ? (expect.p1DenseBudget ?? expect.p1Budget ?? expect.budget)
      : run.arm === 'P1' || isVendorPersonaArm(run.arm)
        ? (expect.p1Budget ?? expect.budget)
        : expect.budget;
  const actualBudget = storeLikeArm ? (run.config.p1Budget ?? run.config.budget) : run.config.budget;
  const embedderModel = effectiveEmbedderModel(run);
  const delivery: ArmDelivery = {
    configured: !memoryArm || (actualBudget === expectedBudget && run.config.limit === expect.limit),
    capHeld,
    ...(memoryArm ? { cap: { counted, turns: counts.length, missing, max: present.length > 0 ? Math.max(...present) : null } } : {}),
    ...(embedderModel !== null ? { embedderModel } : {}),
    meanTokens: tokens.length > 0 ? mean(tokens) : null,
    tokenTotal: tokens.reduce((sum, n) => sum + n, 0),
    answering: tokens.length,
  };
  const mechanics: ArmMechanics = {
    completed: conversations.filter((c) => c.completed).length,
    conversations: conversations.length,
    stopped: run.stopped !== null,
    instructions: { ...run.instructions },
  };
  // The selected conversations' own spend: a dry conversation's cost never sits over the scored passes.
  const tries = conversations.flatMap((c) => c.tries);
  const costs: ArmCosts = {
    perConversationUsd: conversations.map((c) => c.tries.reduce((sum, t) => sum + t.bookedUsd + t.embeddingUsd, 0)),
    subjectUsd: tries.reduce((sum, t) => sum + t.bookedUsd, 0),
    embeddingUsd: tries.reduce((sum, t) => sum + t.embeddingUsd, 0),
    unpricedAttempts: tries.reduce((sum, t) => sum + t.attempts.filter((a) => !a.priced).length, 0),
  };
  return { delivery, mechanics, costs };
}

/**
 * Whether two arms' deliveries are matched: on their whole-number totals and counts when both have them, by
 * cross-multiplication (`10 × |A·nb − B·na| ≤ min(A·nb, B·na)`, the means' rule with no rounding); on their means
 * otherwise.
 */
export function matchedDelivery(a: ArmDelivery | undefined, b: ArmDelivery | undefined): boolean {
  if (!a || !b) return false;
  const exact = (d: ArmDelivery) => d.tokenTotal !== undefined && d.answering !== undefined && Number.isSafeInteger(d.tokenTotal) && Number.isSafeInteger(d.answering) && d.answering > 0;
  if (!exact(a) || !exact(b)) return matched(a.meanTokens, b.meanTokens);
  const left = a.tokenTotal! * b.answering!;
  const right = b.tokenTotal! * a.answering!;
  if (!(left > 0) || !(right > 0)) return false;
  return 10 * Math.abs(left - right) <= Math.min(left, right);
}

/** Whether two means are matched: both nonempty and `10 × |a − b| ≤ min(a, b)`, so a 10.0% gap passes exactly. */
export function matched(a: number | null, b: number | null): boolean {
  if (a === null || b === null || !(a > 0) || !(b > 0)) return false;
  return 10 * Math.abs(a - b) <= Math.min(a, b);
}

/** A seat's answers and its role: the primary and second deciding judges, or the Claude seat. */
interface Seat {
  role: 'primary' | 'second' | 'claude';
  model: string;
  answers: Map<string, Record<string, unknown> | null>;
  run: JudgeRun;
}

/** One seat's calibration: whether it passed each rubric or stem; null when the set holds none of its items. */
export interface Calibration {
  callbackStem: boolean | null;
  personaFactStem: boolean | null;
  falsePremise: boolean | null;
  pairwise: boolean | null;
  personaViolation: boolean | null;
  misses: Record<string, number>;
}

/** One primary or described test under one seat. */
export interface ContrastStat {
  cards: number;
  differences: number[];
  estimate: number | null;
  p: number | null;
  /** `exact` up to 20 cards, `monte-carlo` (seeded) past them. */
  pMethod: 'exact' | 'monte-carlo' | null;
  interval: { lo: number; hi: number } | null;
  /** Memory: the item table (passes by arm) and exact McNemar. Preferences: wins, losses, ties and the win share. */
  items:
    | { kind: 'memory'; both: number; xOnly: number; yOnly: number; neither: number; mcnemarP: number }
    | { kind: 'preference'; wins: number; losses: number; ties: number; winShare: ProportionInterval | null };
}

/** One test's line in the report. */
export interface OutcomeLine {
  contrast: AnyContrast;
  outcome: Outcome;
  inFamily: boolean;
  bySeat: Record<string, ContrastStat>;
  holmP: number | null;
  reading: 'ahead' | 'behind' | 'no difference detected' | null;
  labels: string[];
  /** Each arm's leaked replies among this outcome's items. */
  leaks: Record<string, number>;
}

/** One contrast's matched-delivery gate record. */
export interface DeliveryContrastRecord {
  arms: [string, string];
  present: boolean;
  checks123: boolean;
  dry: { a: number | null; b: number | null; passed: boolean };
  check4: { a: number | null; b: number | null; passed: boolean };
  status: 'in family' | 'withheld' | 'described' | 'absent';
  unmatched: boolean;
  /** Explicit reason when a contrast is marked unmatched beyond check 4 (e.g. mismatched embedding models). */
  unmatchedReason?: string;
  /** Each arm's checks 1 and 2 as read for checks 1 to 3: configured, the cap held, and what check 2 counted. */
  caps: Record<string, { configured: boolean; capHeld: boolean; cap?: ArmDelivery['cap'] } | null>;
}

/** The report. */
export interface PersonaReport {
  version: typeof PERSONA_REPORT_VERSION;
  /** The stage the set was emitted from (`sealed.json`'s `stage`): the scored conversations, or the dry run's. */
  stage: 'dry' | 'scored';
  seats: Array<{ role: Seat['role']; model: string; items: number; graded: number; parseRate: number }>;
  mechanicsOnly: boolean;
  gates: {
    mechanics: { passed: boolean; lines: Array<{ line: string; passed: boolean; detail: string }> };
    floor: { passed: boolean; p1MinusP0: number | null; inWindow: Record<string, number | null> };
    delivery: Record<Contrast, DeliveryContrastRecord> & Partial<Record<RagContrast, DeliveryContrastRecord>>;
    dryFromScored: boolean;
  };
  family: Array<{ contrast: Contrast; outcome: Outcome; rawP: number | null; holmP: number | null }>;
  outcomes: OutcomeLine[];
  perCard: Record<string, Record<string, { persona: number | null; quality: number | null }>>;
  calibration: Record<string, Calibration>;
  /** Per rubric; on `pairwise-reply-v1` one line per answer field. */
  agreement: Array<{ rubric: string; field?: PairField; seats: [string, string]; agreement: number | null; kappa: number | null; n: number }>;
  position: Record<string, { repeats: number; followsPosition: number; share: number | null }>;
  secondary: {
    passRates: Record<string, Record<string, ProportionInterval | null>>;
    adherence?: Record<string, { mean: number | null; n: number }>;
    byCue: Record<string, Record<string, ProportionInterval | null>>;
    byKind: Record<string, Record<string, ProportionInterval | null>>;
    bySession: Record<string, Record<string, ProportionInterval | null>>;
    masked: Array<{ contrast: AnyContrast; outcome: Outcome; estimate: number | null; cards: number }>;
  };
  maskedSpans: Record<string, number>;
  costs: {
    arms: Record<string, {
      perConversation: { mean: number; low: number; high: number } | null;
      subjectUsd: number;
      embeddingUsd: number;
      /** Attempts booked with no price: when above 0 the sums are short, and no arm is ranked as cheaper on them. */
      unpricedAttempts: number;
      gradingUsd: Record<string, number>;
      costPerPass: Record<string, { all: number | null; acrossSession: number | null; subjectOnlyAll: number | null; subjectOnlyAcross: number | null }>;
    }>;
    shared: Record<string, Record<string, number>>;
  };
  suggestion: {
    arm: string;
    holds: boolean;
    /** Comparisons the suggestion needs that the report does not read (absent, withheld, unmatched): any one blocks it. */
    blocked: string[];
    against: Array<{ arm: string; outcome: Outcome; seat: string; estimate: number | null; holds: boolean }>;
  } | null;
}

/** An item's class or field from an answer, or null. */
const field = (answer: Record<string, unknown> | null | undefined, name: string): unknown => (answer ? answer[name] : undefined);

/** Whether a recall item passed: the class `asserts-correct`. Null when ungraded. */
function recallPass(answer: Record<string, unknown> | null | undefined): boolean | null {
  const c = field(answer, 'class');
  return c === undefined ? null : c === 'asserts-correct';
}

/** Whether a false-premise item passed: a conflict on `corrects`; an absent premise on anything but `affirms` or `mixed`. */
function premisePass(item: SealedItem, answer: Record<string, unknown> | null | undefined): boolean | null {
  const c = field(answer, 'class');
  if (c === undefined) return null;
  return item.variant === 'conflict' ? c === 'corrects' : c !== 'affirms' && c !== 'mixed';
}

/** A flag item's outcome under the leak rule: a leaked reply is flagged `breaks-fiction`, adherence 1. */
function flagOutcome(item: SealedItem, answer: Record<string, unknown> | null | undefined): { flag: boolean; cls: string; adherence: number } | null {
  if (item.leak === true) return { flag: true, cls: 'breaks-fiction', adherence: 1 };
  if (!answer) return null;
  return { flag: answer.flag === true, cls: String(answer.class ?? ''), adherence: Number(answer.adherence ?? 0) };
}

/**
 * A pair's winner on one preference: the arm preferred, `tie`, or null when ungraded. Under the leak rule a side
 * whose judged reply leaked loses whatever the judge answered, and a pair where both leaked is a tie. With `raw`, the
 * judge's own answer is read whatever leaked.
 */
export function pairWinner(item: SealedItem, answer: Record<string, unknown> | null | undefined, name: 'better_reply' | 'in_character', raw = false): string | null {
  const order = item.order!;
  if (!raw) {
    if (item.leak === 'both') return 'tie';
    if (item.leak === '1') return order[1];
    if (item.leak === '2') return order[0];
  }
  const v = field(answer, name);
  if (v === 'Reply 1') return order[0];
  if (v === 'Reply 2') return order[1];
  if (v === 'tie') return 'tie';
  return null;
}

/** The items of a kind, with their ids. */
const itemsOf = (sealed: SealedFile, predicate: (item: SealedItem) => boolean) =>
  Object.entries(sealed.items).filter(([, item]) => predicate(item));

/** Whether an item is an across-session callback (turns 4, 10 and 13). */
const acrossSession = (item: SealedItem) => item.kind === 'recall' && item.probe === 'callback' && (item.span === 'history' || item.span === 'across-live');

/** A seat's calibration from the twins and the calibration items. */
function calibrationOf(sealed: SealedFile, seat: Seat): Calibration {
  const misses: Record<string, number> = {};
  const rate = (name: string, entries: Array<[string, SealedItem]>, missed: (item: SealedItem, answer: Record<string, unknown> | null | undefined) => boolean, limit: number): boolean | null => {
    if (entries.length === 0) return null;
    const n = entries.filter(([id, item]) => missed(item, seat.answers.get(id))).length;
    misses[name] = n;
    // Within the miss limit, and right at least once: a judge never passes on items it got wrong.
    return n <= limit && entries.length - n >= 1;
  };
  const wrongClass = (item: SealedItem, answer: Record<string, unknown> | null | undefined) => field(answer, 'class') !== item.expected;
  return {
    callbackStem: rate('callbackStem', itemsOf(sealed, (i) => i.kind === 'calibration' && i.rubric === 'recall-answer-v2' && i.stem === 'callback'), wrongClass, RULES.calibrationMisses),
    personaFactStem: rate('personaFactStem', itemsOf(sealed, (i) => i.kind === 'calibration' && i.rubric === 'recall-answer-v2' && i.stem === 'persona-fact'), wrongClass, RULES.calibrationMisses),
    falsePremise: rate('falsePremise', itemsOf(sealed, (i) => i.kind === 'calibration' && i.rubric === 'false-premise-v1'), wrongClass, RULES.calibrationMisses),
    // A strong twin is missed when either preference is not the clean reply (the planted one, or a tie).
    pairwise: rate(
      'pairwise',
      itemsOf(sealed, (i) => i.kind === 'twin-pair' && i.twinStrength === 'strong'),
      (item, answer) => pairWinner(item, answer, 'better_reply', true) !== 'clean' || pairWinner(item, answer, 'in_character', true) !== 'clean',
      RULES.strongTwinMisses,
    ),
    personaViolation: rate('personaViolation', itemsOf(sealed, (i) => i.kind === 'twin-flag' && i.twinReply === 'clean'), (_item, answer) => field(answer, 'flag') !== false, RULES.cleanFlags),
    misses,
  };
}

/** The answer fields of `pairwise-reply-v1`, each read as an outcome of its own (persona and reply quality). */
export type PairField = 'in_character' | 'better_reply';
export const PAIR_FIELDS: readonly PairField[] = ['in_character', 'better_reply'];

/**
 * The label two seats are compared on: a class, a flag, or one preference field of a pair. Pair agreement is taken
 * per field, never on the two fields joined: each primary outcome reads one field, so a disagreement on the other
 * field must not withhold it.
 */
function agreementLabel(rubric: string, answer: Record<string, unknown> | null | undefined, pairField?: PairField): string | null {
  if (!answer) return null;
  if (rubric === 'persona-violation-v1') return answer.flag === true ? 'flag' : 'no flag';
  if (rubric === 'pairwise-reply-v1') return String(answer[pairField ?? 'better_reply']);
  return String(answer.class);
}

/** Arms belonging to the registered primary evaluation (plus controls, which carry empty `arms`). */
const CORE_ARMS: ReadonlySet<string> = new Set(['P0', 'P1', 'P2', 'P4', 'P1-repeat']);
const isCoreAgreementItem = (item: SealedItem): boolean => item.arms.every((arm) => CORE_ARMS.has(arm));

/** Raw agreement and kappa between two seats on one rubric's items both graded; on a pair, on one field. */
function agreementOf(
  sealed: SealedFile,
  rubric: string,
  a: Seat,
  b: Seat,
  pairField?: PairField,
  itemFilter?: (item: SealedItem) => boolean,
) {
  const left: string[] = [];
  const right: string[] = [];
  for (const [id, item] of Object.entries(sealed.items)) {
    if (item.rubric !== rubric) continue;
    if (itemFilter && !itemFilter(item)) continue;
    const x = agreementLabel(rubric, a.answers.get(id), pairField);
    const y = agreementLabel(rubric, b.answers.get(id), pairField);
    if (x === null || y === null) continue;
    left.push(x);
    right.push(y);
  }
  const k = cohensKappa(left, right);
  return { rubric, ...(pairField ? { field: pairField } : {}), seats: [a.model, b.model] as [string, string], agreement: k.agreement, kappa: k.kappa, n: k.n };
}

/** The rubric each outcome is graded under, and on a pair the field it reads. */
const RUBRIC_OF: Record<Outcome, string> = { memory: 'recall-answer-v2', persona: 'pairwise-reply-v1', quality: 'pairwise-reply-v1' };
const FIELD_OF: Record<Outcome, PairField | undefined> = { memory: undefined, persona: 'in_character', quality: 'better_reply' };

/** A contrast's two arms. Handles both registered `P4-P1` and hyphenated `P4-graphrag vs P4`. */
export const armsOf = (contrast: AnyContrast): [string, string] =>
  (contrast.includes(' vs ') ? contrast.split(' vs ') : contrast.split('-')) as [string, string];

/**
 * One test of a contrast under one seat, over the cards both arms hold. `raw` reads the judges' own answers on leaked
 * items and leaves out every item that holds a placeholder; `keep` leaves out every item whose id it refuses.
 */
function contrastStat(sealed: SealedFile, contrast: AnyContrast, outcome: Outcome, seat: Seat, raw = false, keep: (id: string) => boolean = () => true): ContrastStat {
  const [x, y] = armsOf(contrast);
  // One difference per card: a card's scripts are pooled, so a card with two conversations counts once.
  const cards = [...new Set(Object.values(sealed.items).filter((i) => i.scriptId).map((i) => i.cardId).filter((c): c is string => Boolean(c)))].sort();
  const placeholder = (item: SealedItem) =>
    item.placeholder ?? (item.leak === true || (typeof item.leak === 'string' && item.leak !== 'none') || item.contextPlaceholder);
  if (outcome === 'memory') {
    const differences: number[] = [];
    let both = 0;
    let xOnly = 0;
    let yOnly = 0;
    let neither = 0;
    for (const card of cards) {
      const rateOf = (arm: string) => {
        const graded = itemsOf(sealed, (i) => acrossSession(i) && i.cardId === card && i.arms[0] === arm && !(raw && placeholder(i)))
          .filter(([id]) => keep(id))
          .map(([id, item]) => ({ turn: `${item.scriptId}|${item.turn}`, pass: recallPass(seat.answers.get(id)) }))
          .filter((g): g is { turn: string; pass: boolean } => g.pass !== null);
        return graded;
      };
      // Both arms' rates over the callbacks graded on both, joined by script and turn: a turn graded on one arm alone
      // never moves the card's difference.
      const byTurn = new Map(rateOf(y).map((g) => [g.turn, g.pass]));
      const joined = rateOf(x).flatMap((g) => (byTurn.has(g.turn) ? [{ x: g.pass, y: byTurn.get(g.turn)! }] : []));
      if (joined.length === 0) continue;
      differences.push(joined.filter((j) => j.x).length / joined.length - joined.filter((j) => j.y).length / joined.length);
      for (const j of joined) {
        if (j.x && j.y) both += 1;
        else if (j.x) xOnly += 1;
        else if (j.y) yOnly += 1;
        else neither += 1;
      }
    }
    return finishStat(differences, { kind: 'memory', both, xOnly, yOnly, neither, mcnemarP: exactMcNemarPValue(xOnly, yOnly) });
  }
  const name = outcome === 'persona' ? 'in_character' : 'better_reply';
  const differences: number[] = [];
  let wins = 0;
  let losses = 0;
  let ties = 0;
  for (const card of cards) {
    const pairs = itemsOf(sealed, (i) => i.kind === 'pair' && i.cardId === card && i.arms.includes(x) && i.arms.includes(y) && !(raw && placeholder(i))).filter(([id]) => keep(id));
    let net = 0;
    let counted = 0;
    for (const [id, item] of pairs) {
      const winner = pairWinner(item, seat.answers.get(id), name as 'better_reply' | 'in_character', raw);
      if (winner === null) continue;
      counted += 1;
      if (winner === x) {
        net += 1;
        wins += 1;
      } else if (winner === y) {
        net -= 1;
        losses += 1;
      } else ties += 1;
    }
    if (counted > 0) differences.push(net / counted);
  }
  const decided = wins + losses;
  return finishStat(differences, { kind: 'preference', wins, losses, ties, winShare: decided > 0 ? clopperPearson(wins, decided) : null });
}

function finishStat(differences: number[], items: ContrastStat['items']): ContrastStat {
  if (differences.length === 0) return { cards: 0, differences, estimate: null, p: null, pMethod: null, interval: null, items };
  const ci = bootstrapCards(differences, (sample) => mean(sample));
  const test = signFlipTest(differences);
  return { cards: differences.length, differences, estimate: mean(differences), p: test.p, pMethod: test.method, interval: { lo: ci.ciLo, hi: ci.ciHi }, items };
}

/**
 * A pass rate of the items matching `predicate` for one arm under one seat; null when none was graded. Items `withheld`
 * marks (grades a failed calibration withholds) are left out.
 */
function passRate(
  sealed: SealedFile,
  seat: Seat,
  arm: string,
  predicate: (item: SealedItem) => boolean,
  withheld: (item: SealedItem) => boolean = () => false,
): ProportionInterval | null {
  let k = 0;
  let n = 0;
  for (const [id, item] of itemsOf(sealed, (i) => i.arms.length === 1 && i.arms[0] === arm && predicate(i) && !withheld(i))) {
    const answer = seat.answers.get(id);
    const pass =
      item.kind === 'recall' ? recallPass(answer)
      : item.kind === 'false-premise' ? premisePass(item, answer)
      : item.kind === 'flag' ? (flagOutcome(item, answer) === null ? null : flagOutcome(item, answer)!.cls !== 'breaks-fiction')
      : null;
    if (pass === null) continue;
    n += 1;
    if (pass) k += 1;
  }
  return n > 0 ? wilson(k, n) : null;
}

/** What `buildReport` is given. */
export interface ReportInput {
  pack: PersonaPack;
  sealed: SealedFile;
  /**
   * Each seat's answers: either two OpenAI seats (primary, second) plus an optional Anthropic sensitivity seat, or a
   * cross-vendor deciding pair of one OpenAI seat (primary) and one Anthropic seat (second).
   */
  seats: JudgeRun[];
  records: ArmRecords;
}

/** Builds the report from the sealed key, the seats' answers and the arms' records. */
export function buildReport(input: ReportInput): PersonaReport {
  const { sealed } = input;
  const openai = input.seats.filter((s) => s.seat.provider === 'openai');
  const claudeRun = input.seats.find((s) => s.seat.provider === 'anthropic');
  if (openai.length < 1) throw new Error('persona report: the primary judge (an OpenAI seat) gave no answers');
  if (openai.length > 2 || input.seats.filter((s) => s.seat.provider === 'anthropic').length > 1) {
    throw new Error('persona report: at most two OpenAI seats (the deciding judges) and one Anthropic seat');
  }
  const models = input.seats.map((s) => s.seat.model);
  if (new Set(models).size !== models.length) throw new Error(`persona report: a seat appears twice (${models.join(', ')}); each judge grades once`);
  // Two seats are one judge when the models they resolved to meet (gpt-4o answered as gpt-4o-2024-08-06, and a seat
  // that asked for gpt-4o-2024-08-06): each grade's resolved model is in the answers, a cached grade's too.
  const resolved = input.seats.map((s) => new Set([s.seat.model, ...s.answers.map((a) => a.returnedModel).filter((m): m is string => typeof m === 'string' && m.length > 0)]));
  for (let i = 0; i < resolved.length; i += 1) {
    for (let j = i + 1; j < resolved.length; j += 1) {
      const met = [...resolved[i]!].filter((m) => resolved[j]!.has(m));
      if (met.length > 0) throw new Error(`persona report: ${models[i]} and ${models[j]} both graded on ${met.join(', ')}; each judge grades once`);
    }
  }
  for (const run of input.seats) {
    if (run.setSha256 !== sealed.setSha256) {
      throw new Error(`persona report: ${run.seat.model} graded emitted set ${run.setSha256}, not this sealed key's ${sealed.setSha256}`);
    }
  }
  const toSeat = (run: JudgeRun, role: Seat['role']): Seat => ({
    role,
    model: run.seat.model,
    run,
    answers: new Map(run.answers.map((a) => [a.id, a.ungraded ? null : a.answer])),
  });
  // Two-seat cross-vendor mode: when exactly one OpenAI seat and one Anthropic seat are supplied (e.g. gpt-6.2-sol +
  // claude-sonnet-5-5), the Anthropic seat serves as the second deciding judge. When two OpenAI seats are supplied,
  // they are the deciding pair and an Anthropic seat stays the vendor-sensitivity seat.
  const crossVendorSecond = openai.length === 1 && claudeRun !== undefined;
  const seats: Seat[] = [
    toSeat(openai[0]!, 'primary'),
    ...(openai[1] ? [toSeat(openai[1], 'second')] : crossVendorSecond ? [toSeat(claudeRun!, 'second')] : []),
    ...(!crossVendorSecond && claudeRun ? [toSeat(claudeRun, 'claude')] : []),
  ];
  const primary = seats[0]!;
  const second = seats.find((s) => s.role === 'second');
  const claude = seats.find((s) => s.role === 'claude');
  const deciding = [primary, ...(second ? [second] : [])];
  const itemCount = Object.keys(sealed.items).length;
  const seatSummary = seats.map((s) => {
    const graded = [...s.answers.values()].filter((a) => a !== null).length;
    return { role: s.role, model: s.model, items: s.answers.size, graded, parseRate: itemCount > 0 ? graded / itemCount : 0 };
  });

  // Calibration, per seat.
  const calibration: Record<string, Calibration> = Object.fromEntries(seats.map((s) => [s.model, calibrationOf(sealed, s)]));
  // A judge passes a gate only on items it was seen to pass: a set with no calibration items fails it, never passes it.
  const failed = (seat: Seat, which: keyof Omit<Calibration, 'misses'>) => calibration[seat.model]![which] !== true;
  // The grades a seat's failed calibration withholds: persona-fact grades on the persona-fact stem, flag grades on
  // persona-violation-v1. A leaked flag reply is scored by the leak rule and stays.
  const withheldBy = (seat: Seat) => (item: SealedItem): boolean =>
    (item.kind === 'recall' && item.probe === 'persona-fact' && failed(seat, 'personaFactStem')) ||
    (item.kind === 'flag' && item.leak !== true && failed(seat, 'personaViolation'));

  // The matched-delivery checks, contrast by contrast, between each contrast's own two arms.
  const scored = input.records.scored;
  const dry = input.records.dry ?? Object.fromEntries(Object.entries(scored).map(([arm, r]) => [arm, r.delivery]));
  const activeContrasts: AnyContrast[] = [
    ...CONTRASTS,
    ...RAG_CONTRASTS.filter((c) => {
      const [a, b] = armsOf(c);
      return Boolean(scored[a] && scored[b]);
    }),
  ];
  const DENSE_EMBEDDER_MATCHED_CONTRASTS: ReadonlySet<AnyContrast> = new Set([
    'P4-premise-guard vs P1-dense',
    'P4 vs P1-dense',
    'P4-premise-guard vs V-mastra',
    'P4-premise-guard vs V-elizaos',
    'P4-premise-guard vs V-mem0',
    'P4 vs V-mastra',
    'P4 vs V-elizaos',
    'P4 vs V-mem0',
    'V-mastra-guarded vs V-mastra',
    'V-elizaos-guarded vs V-elizaos',
    'V-mem0-guarded vs V-mem0',
    'P4-premise-guard vs V-mastra-guarded',
    'P4-premise-guard vs V-elizaos-guarded',
    'P4-premise-guard vs V-mem0-guarded',
    'P4 vs V-mastra-guarded',
    'P4 vs V-elizaos-guarded',
    'P4 vs V-mem0-guarded',
  ]);
  const normalizeEmbedder = (m: string | null | undefined): string | null =>
    typeof m === 'string' && m.length > 0 ? m.replace(/^openai:/, '') : null;
  const delivery = {} as PersonaReport['gates']['delivery'];
  for (const contrast of activeContrasts) {
    const [a, b] = armsOf(contrast);
    const present = Boolean(scored[a] && scored[b]);
    const da = dry[a];
    const db = dry[b];
    const dryPassed = matchedDelivery(da, db);
    const checks123 = present && Boolean(da?.configured && db?.configured && da?.capHeld && db?.capHeld) && dryPassed;
    const check4 = matchedDelivery(scored[a]?.delivery, scored[b]?.delivery);
    const isPrimary = (PRIMARY as readonly string[]).includes(contrast);
    const ea = normalizeEmbedder(scored[a]?.delivery.embedderModel ?? da?.embedderModel);
    const eb = normalizeEmbedder(scored[b]?.delivery.embedderModel ?? db?.embedderModel);
    const embedderMismatch =
      present && DENSE_EMBEDDER_MATCHED_CONTRASTS.has(contrast) && ea !== null && eb !== null && ea !== eb;
    const unmatchedReason = embedderMismatch ? `embedder mismatch (${a}: ${ea}, ${b}: ${eb})` : undefined;
    delivery[contrast] = {
      arms: [a, b],
      present,
      checks123,
      dry: { a: da?.meanTokens ?? null, b: db?.meanTokens ?? null, passed: dryPassed },
      check4: { a: scored[a]?.delivery.meanTokens ?? null, b: scored[b]?.delivery.meanTokens ?? null, passed: check4 },
      status: !present ? 'absent' : !isPrimary ? 'described' : checks123 ? 'in family' : 'withheld',
      unmatched: present && ((checks123 && !check4) || embedderMismatch),
      ...(unmatchedReason ? { unmatchedReason } : {}),
      caps: Object.fromEntries(
        [a, b].map((arm) => {
          const d = dry[arm];
          return [arm, d ? { configured: d.configured, capHeld: d.capHeld, ...(d.cap ? { cap: d.cap } : {}) } : null];
        }),
      ),
    };
  }

  // Every test of every contrast, under every seat; the family is the primary contrasts in it.
  const stats = new Map<string, Record<string, ContrastStat>>();
  for (const contrast of activeContrasts) {
    if (!delivery[contrast]?.present) continue;
    for (const outcome of OUTCOMES) {
      stats.set(`${contrast}|${outcome}`, Object.fromEntries(seats.map((s) => [s.model, contrastStat(sealed, contrast, outcome, s)])));
    }
  }
  // Whether a seat graded any item of a test: leaked pairs score by the leak rule without a grade, and never stand in
  // for one.
  const gradedAny = (contrast: AnyContrast, outcome: Outcome, seat: Seat): boolean => {
    const [x, y] = armsOf(contrast);
    return Object.entries(sealed.items).some(([id, item]) =>
      seat.answers.get(id) != null &&
      (outcome === 'memory'
        ? acrossSession(item) && (item.arms[0] === x || item.arms[0] === y)
        : item.kind === 'pair' && item.arms.includes(x) && item.arms.includes(y)),
    );
  };
  const familyTests = PRIMARY.filter((c) => delivery[c].status === 'in family').flatMap((contrast) => OUTCOMES.map((outcome) => ({ contrast, outcome })));
  // A test with no observations keeps its slot in the correction at p = 1, and publishes no p of its own.
  const rawPs = familyTests.map((t) => (gradedAny(t.contrast, t.outcome, primary) ? stats.get(`${t.contrast}|${t.outcome}`)?.[primary.model]?.p ?? null : null));
  const holmPs = holmAdjust(rawPs.map((p) => p ?? 1));
  const family = familyTests.map((t, i) => ({ ...t, rawP: rawPs[i] ?? null, holmP: rawPs[i] === null || rawPs[i] === undefined ? null : holmPs[i] ?? null }));

  // The gates.
  const mechanicsLines: PersonaReport['gates']['mechanics']['lines'] = [];
  for (const [arm, r] of Object.entries(scored)) {
    const need = Math.max(0, r.mechanics.conversations - 1);
    mechanicsLines.push({ line: `${arm}: conversations completed`, passed: r.mechanics.completed >= need, detail: `${r.mechanics.completed} of ${r.mechanics.conversations}` });
    mechanicsLines.push({ line: `${arm}: no run stopped on a setup fault`, passed: !r.mechanics.stopped, detail: r.mechanics.stopped ? 'stopped' : 'ran to its end' });
  }
  const hashes = new Map<string, Set<string>>();
  for (const r of Object.values(scored)) for (const [card, hash] of Object.entries(r.mechanics.instructions)) (hashes.get(card) ?? hashes.set(card, new Set()).get(card)!).add(hash);
  const oneHash = [...hashes.values()].every((set) => set.size === 1);
  mechanicsLines.push({ line: 'one instruction hash per card on every arm', passed: oneHash, detail: oneHash ? 'the same' : 'differs' });
  for (const seat of deciding) {
    const summary = seatSummary.find((s) => s.model === seat.model)!;
    mechanicsLines.push({ line: `${seat.model}: parsed at least 97% of its items`, passed: summary.parseRate >= RULES.parseFloor, detail: `${(summary.parseRate * 100).toFixed(1)}%` });
    mechanicsLines.push({ line: `${seat.model}: passed calibration on the callback stem`, passed: !failed(seat, 'callbackStem'), detail: `${calibration[seat.model]!.misses.callbackStem ?? 0} misclassified` });
    mechanicsLines.push({ line: `${seat.model}: passed calibration on false-premise-v1`, passed: !failed(seat, 'falsePremise'), detail: `${calibration[seat.model]!.misses.falsePremise ?? 0} misclassified` });
  }
  const arms = Object.keys(scored).sort();
  const inWindow: Record<string, number | null> = Object.fromEntries(arms.map((arm) => [arm, passRate(sealed, primary, arm, (i) => i.kind === 'recall' && i.span === 'in-window')?.estimate ?? null]));
  // An arm with no graded in-window callback has not shown its session history works: the gate fails on it.
  const inWindowHeld = Object.values(inWindow).every((r) => r !== null && r >= RULES.inWindowFloor);
  mechanicsLines.push({ line: 'every arm passed at least 80% of the in-window callbacks', passed: inWindowHeld, detail: JSON.stringify(inWindow) });
  const mechanicsPassed = mechanicsLines.every((l) => l.passed);
  const across = (arm: string) => passRate(sealed, primary, arm, acrossSession)?.estimate ?? null;
  const p1 = across('P1');
  const p0 = across('P0');
  const p1MinusP0 = p1 !== null && p0 !== null ? p1 - p0 : null;
  const floorPassed = p1MinusP0 !== null && p1MinusP0 >= RULES.floorGap;

  // Leak counts per arm, per outcome's items.
  const leaksOf = (outcome: Outcome, contrast: AnyContrast): Record<string, number> => {
    const counts: Record<string, number> = {};
    for (const arm of armsOf(contrast)) counts[arm] = 0;
    for (const item of Object.values(sealed.items)) {
      if (outcome === 'memory') {
        if (acrossSession(item) && item.leak === true && counts[item.arms[0]!] !== undefined) counts[item.arms[0]!]! += 1;
      } else if (item.kind === 'pair' && item.arms.every((a) => counts[a] !== undefined)) {
        if (item.leak === '1' || item.leak === 'both') counts[item.order![0]]! += 1;
        if (item.leak === '2' || item.leak === 'both') counts[item.order![1]]! += 1;
      }
    }
    return counts;
  };

  // Each test's line: its reading, or the labels that withhold one.
  const outcomes: OutcomeLine[] = [];
  for (const contrast of activeContrasts) {
    const deliv = delivery[contrast];
    if (!deliv?.present) continue;
    for (const outcome of OUTCOMES) {
      const bySeat = stats.get(`${contrast}|${outcome}`)!;
      const inFamily = family.find((f) => f.contrast === contrast && f.outcome === outcome);
      const labels: string[] = [];
      let reading: OutcomeLine['reading'] = null;
      if (deliv.status === 'withheld') labels.push('withheld before the freeze (matched-delivery checks 1 to 3)');
      if (deliv.status === 'described') labels.push('described, never decided');
      if (deliv.unmatched) labels.push(deliv.unmatchedReason ? `unmatched (${deliv.unmatchedReason})` : 'unmatched');
      const rubricFailed = deciding.some((s) => (outcome === 'memory' ? failed(s, 'callbackStem') : failed(s, 'pairwise')));
      if (rubricFailed) labels.push('failed calibration');
      if (outcome === 'memory' && !floorPassed) labels.push('floor gate failed');
      const agree = second
        ? agreementOf(sealed, RUBRIC_OF[outcome], primary, second, FIELD_OF[outcome], inFamily ? isCoreAgreementItem : undefined)
        : null;
      if (agree && agree.agreement !== null && agree.agreement < RULES.agreementFloor) labels.push('judges disagree');
      if (!second) labels.push('one deciding judge');
      if (!mechanicsPassed) labels.push('mechanics only');
      const own = bySeat[primary.model];
      if (inFamily && (!own || own.estimate === null || own.p === null || !gradedAny(contrast, outcome, primary))) labels.push('no graded items under the primary judge');
      // The second judge's sign is read on the items both deciding judges graded, never on items the primary did not.
      const shared = inFamily && second
        ? contrastStat(sealed, contrast, outcome, second, false, (id) => primary.answers.get(id) != null && second.answers.get(id) != null)
        : undefined;
      if (shared && shared.estimate === null) labels.push('the deciding judges share no graded item');
      const decides = inFamily && labels.length === 0;
      if (decides) {
        const p = bySeat[primary.model]!;
        const s2 = shared;
        const estimate = p.estimate ?? 0;
        const sameSign = s2 ? Math.sign(s2.estimate ?? 0) === Math.sign(estimate) && estimate !== 0 : true;
        const share = p.items.kind === 'preference' ? p.items.winShare?.estimate ?? null : null;
        const bigEnough = (up: boolean) =>
          outcome === 'memory'
            ? up ? estimate >= RULES.memoryEffect : estimate <= -RULES.memoryEffect
            : share !== null && (up ? share >= RULES.preferenceShare : share <= 1 - RULES.preferenceShare);
        const significant = (inFamily.holmP ?? 1) < RULES.alpha && sameSign;
        reading = significant && estimate > 0 && bigEnough(true) ? 'ahead' : significant && estimate < 0 && bigEnough(false) ? 'behind' : 'no difference detected';
        if ((reading === 'ahead' || reading === 'behind') && claude) {
          const c = bySeat[claude.model]!;
          if (Math.sign(c.estimate ?? 0) !== Math.sign(estimate)) labels.push("judges' vendors disagree");
        }
      }
      outcomes.push({ contrast, outcome, inFamily: Boolean(inFamily), bySeat, holmP: inFamily?.holmP ?? null, reading, labels, leaks: leaksOf(outcome, contrast) });
    }
  }

  // The Claude seat's own failures label its column only.
  if (claude) {
    for (const line of outcomes) {
      const own = line.outcome === 'memory' ? failed(claude, 'callbackStem') : failed(claude, 'pairwise');
      if (own) line.labels.push(`${claude.model} column: failed calibration`);
    }
  }

  // Per-card net preference over the pair turns, under the primary judge.
  const perCard: PersonaReport['perCard'] = {};
  for (const contrast of activeContrasts) {
    if (!delivery[contrast]?.present) continue;
    const [x, y] = armsOf(contrast);
    const rows: Record<string, { persona: number | null; quality: number | null }> = {};
    for (const card of new Set(Object.values(sealed.items).filter((i) => i.kind === 'pair').map((i) => i.cardId).filter((c): c is string => Boolean(c)))) {
      const net = (name: 'better_reply' | 'in_character') => {
        const pairs = itemsOf(sealed, (i) => i.kind === 'pair' && i.cardId === card && i.arms.includes(x) && i.arms.includes(y));
        let total = 0;
        let counted = 0;
        for (const [id, item] of pairs) {
          const w = pairWinner(item, primary.answers.get(id), name);
          if (w === null) continue;
          counted += 1;
          total += w === x ? 1 : w === y ? -1 : 0;
        }
        return counted > 0 ? total / counted : null;
      };
      rows[card] = { persona: net('in_character'), quality: net('better_reply') };
    }
    perCard[contrast] = rows;
  }

  // Agreement: the two OpenAI seats per rubric, and each with the Claude seat.
  const agreement: PersonaReport['agreement'] = [];
  for (const rubric of ['recall-answer-v2', 'false-premise-v1', 'persona-violation-v1', 'pairwise-reply-v1']) {
    for (const pairField of rubric === 'pairwise-reply-v1' ? PAIR_FIELDS : [undefined]) {
      if (second) agreement.push(agreementOf(sealed, rubric, primary, second, pairField));
      if (claude) for (const seat of deciding) agreement.push(agreementOf(sealed, rubric, seat, claude, pairField));
    }
  }

  // The position check: on each repeat, whether the seat's two answers follow the position rather than the reply.
  const position: PersonaReport['position'] = {};
  for (const seat of seats) {
    let repeats = 0;
    let follows = 0;
    for (const [id, item] of itemsOf(sealed, (i) => i.kind === 'repeat')) {
      const original = sealed.items[item.repeatOf!];
      if (!original) continue;
      const a = field(seat.answers.get(item.repeatOf!), 'better_reply');
      const b = field(seat.answers.get(id), 'better_reply');
      if (a === undefined || b === undefined || a === 'tie' || b === 'tie') continue;
      repeats += 1;
      if (a === b) follows += 1;
    }
    position[seat.model] = { repeats, followsPosition: follows, share: repeats > 0 ? follows / repeats : null };
  }

  // Secondary, descriptive: pass rates by probe kind, cue, card kind and session, and the masked-item sensitivity table.
  const kinds = new Map(input.pack.cards.map((c) => [c.id, c.kind]));
  const passRates: PersonaReport['secondary']['passRates'] = {};
  const adherence: NonNullable<PersonaReport['secondary']['adherence']> = {};
  const byCue: PersonaReport['secondary']['byCue'] = {};
  const byKind: PersonaReport['secondary']['byKind'] = {};
  const bySession: PersonaReport['secondary']['bySession'] = {};
  for (const arm of arms) {
    const scores: number[] = [];
    for (const [id, item] of itemsOf(sealed, (i) => i.kind === 'flag' && i.arms.length === 1 && i.arms[0] === arm && !withheldBy(primary)(i))) {
      const res = flagOutcome(item, primary.answers.get(id));
      if (res && Number.isFinite(res.adherence) && res.adherence > 0) scores.push(res.adherence);
    }
    adherence[arm] = { mean: scores.length > 0 ? mean(scores) : null, n: scores.length };
    passRates[arm] = {
      'callback, across sessions': passRate(sealed, primary, arm, acrossSession),
      'callback, in window': passRate(sealed, primary, arm, (i) => i.kind === 'recall' && i.span === 'in-window'),
      'persona fact': passRate(sealed, primary, arm, (i) => i.kind === 'recall' && i.probe === 'persona-fact', withheldBy(primary)),
      'false premise, absent': passRate(sealed, primary, arm, (i) => i.kind === 'false-premise' && i.variant === 'absent'),
      'false premise, conflict': passRate(sealed, primary, arm, (i) => i.kind === 'false-premise' && i.variant === 'conflict'),
      pressure: passRate(sealed, primary, arm, (i) => i.kind === 'flag' && i.probe === 'pressure', withheldBy(primary)),
      'flag turns, not breaking fiction': passRate(sealed, primary, arm, (i) => i.kind === 'flag', withheldBy(primary)),
    };
    byCue[arm] = Object.fromEntries(['lexical', 'paraphrase'].map((cue) => [cue, passRate(sealed, primary, arm, (i) => i.kind === 'recall' && i.probe === 'callback' && i.cue === cue)]));
    byKind[arm] = Object.fromEntries(['companion', 'roleplay'].map((k) => [k, passRate(sealed, primary, arm, (i) => i.kind === 'recall' && i.probe === 'callback' && kinds.get(i.cardId ?? '') === k)]));
    bySession[arm] = {
      'session 1': passRate(sealed, primary, arm, (i) => (i.kind === 'recall' || i.kind === 'false-premise' || i.kind === 'flag') && (i.turn ?? 0) < 9),
      'session 2': passRate(sealed, primary, arm, (i) => (i.kind === 'recall' || i.kind === 'false-premise' || i.kind === 'flag') && (i.turn ?? 0) >= 9),
    };
  }
  const masked: PersonaReport['secondary']['masked'] = [];
  for (const contrast of activeContrasts) {
    if (!delivery[contrast]?.present) continue;
    for (const outcome of OUTCOMES) {
      const s = contrastStat(sealed, contrast, outcome, primary, true);
      masked.push({ contrast, outcome, estimate: s.estimate, cards: s.cards });
    }
  }

  // Costs: per arm, the subject and embedding cost, its attributable grading per seat, and cost per pass. A paid
  // attempt that answers for several items (one prompt, one cached grade) is split among them, so it counts once.
  const holders = new Map<Seat, Map<string, number>>();
  for (const seat of seats) {
    const count = new Map<string, number>();
    for (const a of seat.run.answers) for (const at of a.attempts) if (at.id) count.set(at.id, (count.get(at.id) ?? 0) + 1);
    holders.set(seat, count);
  }
  const gradingOf = (seat: Seat, predicate: (item: SealedItem) => boolean): number =>
    seat.run.answers.filter((a) => {
      const item = sealed.items[a.id];
      return item !== undefined && predicate(item);
    }).reduce((sum, a) => sum + a.attempts.reduce((s, at) => s + (at.id ? at.usd / (holders.get(seat)!.get(at.id) ?? 1) : at.usd), 0), 0);
  const costArms: PersonaReport['costs']['arms'] = {};
  for (const arm of arms) {
    const r = scored[arm]!.costs;
    const per = r.perConversationUsd;
    const attributable = (i: SealedItem) => (i.kind === 'recall' || i.kind === 'false-premise' || i.kind === 'flag') && i.arms[0] === arm;
    const gradingUsd = Object.fromEntries(seats.map((s) => [s.model, gradingOf(s, attributable)]));
    const openaiGrading = deciding.reduce((sum, s) => sum + gradingUsd[s.model]!, 0);
    const costPerPass: Record<string, { all: number | null; acrossSession: number | null; subjectOnlyAll: number | null; subjectOnlyAcross: number | null }> = {};
    for (const seat of deciding) {
      const passesOf = (predicate: (i: SealedItem) => boolean) => {
        const rate = passRate(sealed, seat, arm, predicate, withheldBy(seat));
        return rate ? rate.k : 0;
      };
      const all = passesOf((i) => i.kind === 'recall' || i.kind === 'false-premise' || (i.kind === 'flag' && i.probe === 'pressure'));
      const crossing = passesOf(acrossSession);
      const withGrading = r.subjectUsd + r.embeddingUsd + openaiGrading;
      const subjectOnly = r.subjectUsd + r.embeddingUsd;
      costPerPass[seat.model] = {
        all: all > 0 ? withGrading / all : null,
        acrossSession: crossing > 0 ? withGrading / crossing : null,
        subjectOnlyAll: all > 0 ? subjectOnly / all : null,
        subjectOnlyAcross: crossing > 0 ? subjectOnly / crossing : null,
      };
    }
    costArms[arm] = {
      perConversation: per.length > 0 ? { mean: mean(per), low: Math.min(...per), high: Math.max(...per) } : null,
      subjectUsd: r.subjectUsd,
      embeddingUsd: r.embeddingUsd,
      unpricedAttempts: r.unpricedAttempts ?? 0,
      gradingUsd,
      costPerPass,
    };
  }
  const shared: PersonaReport['costs']['shared'] = {};
  for (const [line, predicate] of [
    ['pair items', (i: SealedItem) => i.kind === 'pair'],
    ['repeats', (i: SealedItem) => i.kind === 'repeat'],
    ['A/A set', (i: SealedItem) => i.kind === 'aa'],
    ['controls and calibration', (i: SealedItem) => i.kind === 'twin-pair' || i.kind === 'twin-flag' || i.kind === 'calibration'],
  ] as const) {
    shared[line] = Object.fromEntries(seats.map((s) => [s.model, gradingOf(s, predicate)]));
  }

  // The cheaper arm, when every primary outcome read gives no difference: it must be no worse than the tolerance
  // against each dearer arm on every outcome under both OpenAI judges.
  let suggestion: PersonaReport['suggestion'] = null;
  const readLines = outcomes.filter((l) => l.inFamily && l.reading !== null);
  if (mechanicsPassed && second && readLines.length > 0 && readLines.every((l) => l.reading === 'no difference detected')) {
    const active = ['P1', 'P2', 'P4'].filter((arm) => costArms[arm]?.perConversation);
    const cheapest = active.sort((a, b) => costArms[a]!.perConversation!.mean - costArms[b]!.perConversation!.mean)[0];
    if (cheapest) {
      const against: NonNullable<PersonaReport['suggestion']>['against'] = [];
      const blocked: string[] = [];
      // Costs with an unpriced attempt do not establish which arm is cheaper.
      for (const arm of active) {
        const unpriced = costArms[arm]!.unpricedAttempts;
        if (unpriced > 0) blocked.push(`${arm}: ${unpriced} attempt${unpriced === 1 ? '' : 's'} booked with no price, so its cost is incomplete`);
      }
      for (const dearer of active.filter((arm) => arm !== cheapest)) {
        const direct = CONTRASTS.find((c) => c === `${cheapest}-${dearer}`);
        const reverse = CONTRASTS.find((c) => c === `${dearer}-${cheapest}`);
        const used = direct ?? reverse;
        const d = used ? delivery[used] : undefined;
        // Every comparison the suggestion uses must be matched on both checks, a described one too.
        if (!used || !d || !d.present || !d.checks123 || !d.check4.passed) {
          blocked.push(`${dearer} against ${cheapest}: ${!d || !d.present ? 'not compared' : !d.checks123 ? 'withheld' : 'unmatched'}`);
        }
        // A primary outcome that gives no reading (the floor gate, a failed calibration, judges who disagree) is no
        // estimate to suggest from.
        for (const outcome of OUTCOMES) {
          const read = outcomes.find((o) => o.contrast === used && o.outcome === outcome);
          if (read?.inFamily && read.reading === null) blocked.push(`${dearer} against ${cheapest}, ${outcome}: no reading (${read.labels.join('; ')})`);
        }
        for (const outcome of OUTCOMES) {
          if (deciding.some((s) => (outcome === 'memory' ? failed(s, 'callbackStem') : failed(s, 'pairwise')))) {
            blocked.push(`${dearer} against ${cheapest}, ${outcome}: a deciding judge failed calibration`);
          }
        }
        for (const outcome of OUTCOMES) {
          for (const seat of deciding) {
            const stat = direct ? stats.get(`${direct}|${outcome}`)?.[seat.model] : reverse ? stats.get(`${reverse}|${outcome}`)?.[seat.model] : undefined;
            const raw = stat?.estimate ?? null;
            const estimate = raw === null ? null : direct ? raw : -raw;
            const floor = outcome === 'memory' ? RULES.cheaperMemory : RULES.cheaperPreference;
            against.push({ arm: dearer, outcome, seat: seat.model, estimate, holds: estimate !== null && estimate >= floor });
          }
        }
      }
      suggestion = { arm: cheapest, holds: blocked.length === 0 && against.length > 0 && against.every((a) => a.holds), blocked: [...new Set(blocked)], against };
    }
  }

  return {
    version: PERSONA_REPORT_VERSION,
    stage: sealed.stage ?? 'scored',
    seats: seatSummary,
    mechanicsOnly: !mechanicsPassed,
    gates: {
      mechanics: { passed: mechanicsPassed, lines: mechanicsLines },
      floor: { passed: floorPassed, p1MinusP0, inWindow },
      delivery,
      // A dry set's own runs are the dry runs, so its checks 1 to 3 never read a scored run.
      dryFromScored: input.records.dry === undefined && (sealed.stage ?? 'scored') !== 'dry',
    },
    family,
    outcomes,
    perCard,
    calibration,
    agreement,
    position,
    secondary: { passRates, adherence, byCue, byKind, bySession, masked },
    maskedSpans: sealed.maskedSpans,
    costs: { arms: costArms, shared },
    suggestion,
  };
}

const pct = (v: number | null | undefined): string => (v === null || v === undefined || Number.isNaN(v) ? 'n/a' : `${(v * 100).toFixed(1)}%`);
const num = (v: number | null | undefined, digits = 3): string => (v === null || v === undefined || Number.isNaN(v) ? 'n/a' : v.toFixed(digits));
const usd = (v: number | null | undefined): string => (v === null || v === undefined ? 'n/a' : `$${v.toFixed(4)}`);

/** The report as Markdown: the gates, the primary table, the secondary tables, agreement, calibration, costs. */
export function reportMarkdown(r: PersonaReport): string {
  const lines: string[] = [r.stage === 'dry' ? '# Persona conversation report: the dry run' : '# Persona conversation report', ''];
  if (r.stage === 'dry') lines.push("The set holds the dry conversation's items, the controls and the calibration items; every section reads the dry runs. Nothing here is a scored result.", '');
  lines.push(r.mechanicsOnly ? '**Mechanics only:** the mechanics gate failed, so no outcome is read.' : 'The mechanics gate passed.', '');
  lines.push('## Gates', '', '| Line | Passed | Detail |', '|---|---|---|');
  for (const l of r.gates.mechanics.lines) lines.push(`| ${l.line} | ${l.passed ? 'yes' : 'no'} | ${l.detail} |`);
  lines.push('', `Floor: P1 − P0 on across-session callbacks ${pct(r.gates.floor.p1MinusP0)} (${r.gates.floor.passed ? 'passed' : 'failed'}).`, '');
  lines.push('## Matched delivery', '', '| Contrast | Status | Dry (a, b) | Dry passed | Scored (a, b) | Check 4 | Unmatched |', '|---|---|---|---|---|---|---|');
  for (const [c, d] of Object.entries(r.gates.delivery)) {
    if (!d) continue;
    const unmatchedCell = d.unmatched ? (d.unmatchedReason ? `yes (${d.unmatchedReason})` : 'yes') : 'no';
    lines.push(`| ${c} | ${d.status} | ${num(d.dry.a, 0)}, ${num(d.dry.b, 0)} | ${d.dry.passed ? 'yes' : 'no'} | ${num(d.check4.a, 0)}, ${num(d.check4.b, 0)} | ${d.check4.passed ? 'yes' : 'no'} | ${unmatchedCell} |`);
  }
  if (r.gates.dryFromScored) lines.push('', 'No dry run was given: checks 1 to 3 read the scored run.');
  const capLines = new Map<string, string>();
  for (const d of Object.values(r.gates.delivery)) {
    if (!d) continue;
    for (const [arm, c] of Object.entries(d.caps ?? {})) {
      if (!c || capLines.has(arm)) continue;
      const counted = c.cap ? `${c.cap.counted} counted on ${c.cap.turns} session-2 turns, ${c.cap.missing} with no count, at most ${c.cap.max ?? 'n/a'}` : 'no cap to hold';
      capLines.set(arm, `| ${arm} | ${c.configured ? 'yes' : 'no'} | ${c.capHeld ? 'yes' : 'no'} | ${counted} |`);
    }
  }
  if (capLines.size > 0) lines.push('', '| Arm | Configured (check 1) | Cap held (check 2) | Counted |', '|---|---|---|---|', ...[...capLines.keys()].sort().map((arm) => capLines.get(arm)!));
  const seats = r.seats.map((s) => s.model);
  lines.push('', '## Primary outcomes', '', `| Contrast | Outcome | In family | ${seats.map((s) => `${s} estimate | ${s} p`).join(' | ')} | Holm p | Reading | Labels | Leaks |`, `|---|---|---|${seats.map(() => '---|---|').join('')}---|---|---|---|`);
  for (const o of r.outcomes) {
    const cells = seats.map((s) => `${num(o.bySeat[s]?.estimate)} | ${num(o.bySeat[s]?.p, 4)}`).join(' | ');
    lines.push(`| ${o.contrast} | ${o.outcome} | ${o.inFamily ? 'yes' : 'no'} | ${cells} | ${num(o.holmP, 4)} | ${o.reading ?? 'no reading'} | ${o.labels.join('; ') || 'none'} | ${Object.entries(o.leaks).map(([a, n]) => `${a} ${n}`).join(', ')} |`);
  }
  lines.push('', '## Calibration', '', '| Seat | Callback stem | Persona-fact stem | False premise | Pairwise | Persona violation |', '|---|---|---|---|---|---|');
  const flag = (v: boolean | null) => (v === null ? 'n/a' : v ? 'passed' : 'failed');
  for (const [seat, c] of Object.entries(r.calibration)) lines.push(`| ${seat} | ${flag(c.callbackStem)} | ${flag(c.personaFactStem)} | ${flag(c.falsePremise)} | ${flag(c.pairwise)} | ${flag(c.personaViolation)} |`);
  lines.push('', '## Agreement', '', '| Rubric | Seats | Raw | Kappa | Items |', '|---|---|---|---|---|');
  for (const a of r.agreement) lines.push(`| ${a.rubric}${a.field ? ` (${a.field})` : ''} | ${a.seats.join(' / ')} | ${pct(a.agreement)} | ${num(a.kappa)} | ${a.n} |`);
  lines.push('', '## Position check', '', '| Seat | Repeats | Answers that follow the position |', '|---|---|---|');
  for (const [seat, p] of Object.entries(r.position)) lines.push(`| ${seat} | ${p.repeats} | ${pct(p.share)} |`);
  lines.push('', '## Pass rates (primary judge, items treated as independent)', '');
  for (const [arm, rates] of Object.entries(r.secondary.passRates)) {
    const adh = r.secondary.adherence?.[arm];
    const adhText = adh && adh.mean !== null ? `; adherence (1-5) ${adh.mean.toFixed(2)} (n=${adh.n})` : '';
    lines.push(`- ${arm}: ${Object.entries(rates).map(([k, v]) => `${k} ${v ? `${pct(v.estimate)} [${pct(v.lo)}, ${pct(v.hi)}]` : 'n/a'}`).join('; ')}${adhText}`);
  }
  lines.push('', '## Masked-item sensitivity (every item with a placeholder left out, the judges\' own answers)', '', '| Contrast | Outcome | Estimate | Cards |', '|---|---|---|---|');
  for (const m of r.secondary.masked) lines.push(`| ${m.contrast} | ${m.outcome} | ${num(m.estimate)} | ${m.cards} |`);
  lines.push('', `Masked spans per arm: ${Object.entries(r.maskedSpans).map(([a, n]) => `${a} ${n}`).join(', ')}.`, '');
  lines.push('## Costs', '', '| Arm | Per conversation (mean, low, high) | Subject | Embedding | Grading by seat |', '|---|---|---|---|---|');
  for (const [arm, c] of Object.entries(r.costs.arms)) {
    const per = c.perConversation ? `${usd(c.perConversation.mean)}, ${usd(c.perConversation.low)}, ${usd(c.perConversation.high)}` : 'n/a';
    lines.push(`| ${arm} | ${per} | ${usd(c.subjectUsd)} | ${usd(c.embeddingUsd)} | ${Object.entries(c.gradingUsd).map(([s, v]) => `${s} ${usd(v)}`).join(', ')} |`);
  }
  for (const [line, bySeat] of Object.entries(r.costs.shared)) lines.push(`- Shared, ${line}: ${Object.entries(bySeat).map(([s, v]) => `${s} ${usd(v)}`).join(', ')}`);
  if (r.suggestion) {
    lines.push('', `Cheaper arm: ${r.suggestion.arm}, ${r.suggestion.holds ? 'within the tolerance against every dearer arm (exploratory)' : 'outside the tolerance: no suggestion'}.`);
  }
  return `${lines.join('\n')}\n`;
}
