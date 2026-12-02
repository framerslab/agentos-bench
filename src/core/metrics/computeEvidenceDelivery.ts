/**
 * @file computeEvidenceDelivery.ts
 * @description The delivered-evidence record: whether a stage of a case held the turns LongMemEval marks
 * `has_answer` (the annotated evidence turns), so a reader miss can be told from a recall miss, and a cut before
 * the reader from a retrieval miss. A case records two stages:
 *
 * - `selection`: the ranked candidates the memory returned, before any cut;
 * - `request`: what the answering request carried.
 *
 * Each stage reads as:
 *
 * - `direct`: every annotated turn of the case, whole or as a span of it;
 * - `partial`: some of the annotated turns (a question that needs more than one);
 * - `indirect`: no annotated turn, but a turn of a gold session that is not annotated;
 * - `none`: nothing from a gold session;
 * - `unknown`: none of the above, and items whose source was lost (no session and no text);
 * - `unannotated`: the case has no annotated turn.
 *
 * A turn counts as held by its source (an item that names its session and the turn's index in it) or by its text:
 * the stage's text, normalised ({@link normaliseEvidenceText}), contains the turn's normalised text whole, or shares
 * a run of {@link SPAN_WINDOW_CHARS} × 2 − 1 characters or more with it. The question's own words are taken out of
 * the stage's text first, so a turn that only repeats the question is never held by its text.
 *
 * @module agentos-bench/core/metrics/computeEvidenceDelivery
 */

import type { BenchCase, CaseResult } from '../IBenchmark.js';

/** The record's version, in each case's `metadata.evidenceDelivery.version`. */
export const EVIDENCE_DELIVERY_VERSION = 'evidence-delivery/1';

/**
 * The window a long turn's text is matched in: a turn longer than this is held when any of its windows, taken every
 * 64 characters, is in the stage's text, so a shared run of 127 characters or more is always found.
 */
export const SPAN_WINDOW_CHARS = 64;

/** The shortest annotated turn, normalised, that its text alone can show was held. Shorter ones need their source. */
export const ANNOTATED_TEXT_MIN_CHARS = 16;

/**
 * The shortest turn of a gold session that is not annotated, normalised, that its text alone can show was held:
 * longer than for an annotated turn, since short replies ("Thanks, that helps!") recur across sessions.
 */
export const OTHER_TEXT_MIN_CHARS = 48;

/** How a stage held the case's evidence. */
export type EvidenceDeliveryStatus = 'direct' | 'partial' | 'indirect' | 'none' | 'unknown' | 'unannotated';

/** Every status, in the order a summary lists them. */
export const EVIDENCE_DELIVERY_STATUSES: readonly EvidenceDeliveryStatus[] = [
  'direct',
  'partial',
  'indirect',
  'none',
  'unknown',
  'unannotated',
];

/** A turn of the haystack: its session and its index in that session's turns, as the dataset numbers them. */
export interface EvidenceTurnRef {
  sessionId: string;
  turnIndex: number;
}

/** A turn a stage held, and how that was found: by an item that names it (`source`), or by its text. */
export interface EvidenceTurnHit extends EvidenceTurnRef {
  by: 'source' | 'text';
}

/** One item of a stage: a ranked candidate, or a record the request carried. */
export interface DeliveredItem {
  /** The haystack session the item came from, when known. */
  sessionId?: string;
  /** The indexes, in that session's turns, of the turns the item holds, when known. */
  turns?: readonly number[];
  /** The item's text as it was ranked or sent. */
  text?: string;
}

/** A stage to classify: its items, and the text that went out with it (a reader's prompt, a forwarded request). */
export interface DeliveryStageInput {
  items: readonly DeliveredItem[];
  /** Matched as a whole; with it, an item with no source is read through this text rather than counted unknown. */
  text?: string;
}

/** One stage of a case's record. */
export interface EvidenceDeliveryStage {
  status: EvidenceDeliveryStatus;
  /** Items the stage held. */
  items: number;
  /** The case's annotated turns. */
  annotated: number;
  /** The annotated turns the stage held. */
  direct: EvidenceTurnHit[];
  /** Turns of a gold session the stage held that are not annotated. */
  indirect: EvidenceTurnHit[];
  /** Items from a gold session that name no turn (a session-tagged summary, say). */
  goldItemsWithoutTurns: number;
  /** Items with neither a session nor any text, in a stage with no text of its own: what they held cannot be told. */
  unknownItems: number;
}

/** A case's record, in `metadata.evidenceDelivery`. */
export interface EvidenceDeliveryRecord {
  version: typeof EVIDENCE_DELIVERY_VERSION;
  caseType: string;
  /** An abstention question: summed on its own line. */
  abstention: boolean;
  /** The case's annotated turns. */
  annotated: EvidenceTurnRef[];
  /** The ranked candidates, before any cut. Absent on a path that ranks none (a fixed block). */
  selection?: EvidenceDeliveryStage;
  /** What the answering request carried. */
  request?: EvidenceDeliveryStage;
}

/** The six JSON escapes of one character, read back. */
const JSON_ESCAPES: Readonly<Record<string, string>> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
const JSON_ESCAPE = /\\(?:u([0-9a-fA-F]{4})|(["\\/bfnrt]))/g;

/**
 * A text as the delivered-evidence match reads it: JSON string escapes read back (up to three levels, for a block of
 * JSON inside a message inside a request body), each `^` read as a space (the agent driver's datamark, which writes
 * `^` for each run of whitespace in a recalled item), Unicode in its compatibility form, lower case, and each run of
 * whitespace one space. The same reading applies to a turn and to the text it is looked for in.
 */
export function normaliseEvidenceText(text: string): string {
  let out = text.normalize('NFKC');
  for (let level = 0; level < 3; level += 1) {
    JSON_ESCAPE.lastIndex = 0;
    if (!JSON_ESCAPE.test(out)) break;
    JSON_ESCAPE.lastIndex = 0;
    out = out.replace(JSON_ESCAPE, (_m, hex: string | undefined, ch: string | undefined) =>
      hex !== undefined ? String.fromCharCode(parseInt(hex, 16)) : JSON_ESCAPES[ch!]!,
    );
  }
  return out.replace(/\^/g, ' ').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** Whether `haystack` (normalised) holds `turn` (normalised): whole, or a window of it every {@link SPAN_WINDOW_CHARS}. */
function holdsText(haystack: string, turn: string, minChars: number): boolean {
  if (turn.length < minChars || haystack.length === 0) return false;
  if (turn.length <= SPAN_WINDOW_CHARS) return haystack.includes(turn);
  for (let at = 0; at + SPAN_WINDOW_CHARS <= turn.length; at += SPAN_WINDOW_CHARS) {
    if (haystack.includes(turn.slice(at, at + SPAN_WINDOW_CHARS))) return true;
  }
  return haystack.includes(turn.slice(turn.length - SPAN_WINDOW_CHARS));
}

/** The case's annotated turns, in haystack order. */
export function annotatedTurnsOf(c: BenchCase): EvidenceTurnRef[] {
  const refs: EvidenceTurnRef[] = [];
  for (const session of c.haystack) {
    session.turns.forEach((turn, turnIndex) => {
      if (turn.hasAnswer === true) refs.push({ sessionId: String(session.sessionId), turnIndex });
    });
  }
  return refs;
}

const refKey = (sessionId: string, turnIndex: number): string => `${sessionId}\u0000${turnIndex}`;

/** How one stage of `c` held its evidence. */
export function classifyEvidenceDelivery(c: BenchCase, stage: DeliveryStageInput): EvidenceDeliveryStage {
  const gold = new Set(((c.metadata?.answerSessionIds as string[] | undefined) ?? []).map(String));
  const annotated = annotatedTurnsOf(c);
  const annotatedKeys = new Set(annotated.map((a) => refKey(a.sessionId, a.turnIndex)));

  const bySource = new Set<string>();
  let goldItemsWithoutTurns = 0;
  let unknownItems = 0;
  for (const item of stage.items) {
    if (item.sessionId !== undefined) {
      const sessionId = String(item.sessionId);
      if (item.turns && item.turns.length > 0) for (const t of item.turns) bySource.add(refKey(sessionId, t));
      else if (gold.has(sessionId)) goldItemsWithoutTurns += 1;
    } else if (!item.text && stage.text === undefined) {
      unknownItems += 1;
    }
  }

  // The stage's text: its own and its items', with the question's words taken out.
  let text = normaliseEvidenceText([stage.text ?? '', ...stage.items.map((item) => item.text ?? '')].join('\n'));
  const question = normaliseEvidenceText(c.question);
  if (question.length > 0) text = text.split(question).join(' ');

  const direct: EvidenceTurnHit[] = [];
  const indirect: EvidenceTurnHit[] = [];
  for (const session of c.haystack) {
    const sessionId = String(session.sessionId);
    const isGold = gold.has(sessionId);
    session.turns.forEach((turn, turnIndex) => {
      const key = refKey(sessionId, turnIndex);
      const isAnnotated = annotatedKeys.has(key);
      if (!isAnnotated && !isGold) return;
      const hits = isAnnotated ? direct : indirect;
      if (bySource.has(key)) {
        hits.push({ sessionId, turnIndex, by: 'source' });
      } else if (holdsText(text, normaliseEvidenceText(turn.content), isAnnotated ? ANNOTATED_TEXT_MIN_CHARS : OTHER_TEXT_MIN_CHARS)) {
        hits.push({ sessionId, turnIndex, by: 'text' });
      }
    });
  }

  let status: EvidenceDeliveryStatus;
  if (annotated.length === 0) status = 'unannotated';
  else if (direct.length === annotated.length) status = 'direct';
  else if (direct.length > 0) status = 'partial';
  else if (indirect.length > 0 || goldItemsWithoutTurns > 0) status = 'indirect';
  else if (unknownItems > 0) status = 'unknown';
  else status = 'none';

  return {
    status,
    items: stage.items.length,
    annotated: annotated.length,
    direct,
    indirect,
    goldItemsWithoutTurns,
    unknownItems,
  };
}

/** A case's record over the stages its path has. */
export function recordEvidenceDelivery(
  c: BenchCase,
  stages: { selection?: DeliveryStageInput; request?: DeliveryStageInput },
): EvidenceDeliveryRecord {
  return {
    version: EVIDENCE_DELIVERY_VERSION,
    caseType: c.type,
    abstention: c.metadata?.abstention === true,
    annotated: annotatedTurnsOf(c),
    ...(stages.selection ? { selection: classifyEvidenceDelivery(c, stages.selection) } : {}),
    ...(stages.request ? { request: classifyEvidenceDelivery(c, stages.request) } : {}),
  };
}

/** How many cases of a line held their evidence each way at one stage. */
export type EvidenceDeliveryCounts = { cases: number } & Record<EvidenceDeliveryStatus, number>;

/** One line of the summary. */
export interface EvidenceDeliveryLine {
  /** Cases whose record holds the selection stage, by status. */
  selection: EvidenceDeliveryCounts;
  /** Cases whose record holds the request stage, by status. */
  request: EvidenceDeliveryCounts;
  /**
   * Cases whose request held fewer annotated turns than their ranked candidates: evidence that was found and then
   * cut before the reader, told apart from evidence never found.
   */
  cutAfterSelection: number;
}

/** A run's summary, in `BenchResult.evidenceDelivery`. */
export interface EvidenceDeliverySummary {
  version: typeof EVIDENCE_DELIVERY_VERSION;
  /** Every question with a record but the abstention questions. */
  overall: EvidenceDeliveryLine;
  /** The same, per question type. */
  byType: Record<string, EvidenceDeliveryLine>;
  /** The abstention questions, which no other line counts. */
  abstention: EvidenceDeliveryLine;
  /** Cases with no record: another path, or an answer made before the record existed. */
  notRecorded: number;
}

function emptyCounts(): EvidenceDeliveryCounts {
  return { cases: 0, direct: 0, partial: 0, indirect: 0, none: 0, unknown: 0, unannotated: 0 };
}

function emptyLine(): EvidenceDeliveryLine {
  return { selection: emptyCounts(), request: emptyCounts(), cutAfterSelection: 0 };
}

function addTo(line: EvidenceDeliveryLine, record: EvidenceDeliveryRecord): void {
  for (const stage of ['selection', 'request'] as const) {
    const held = record[stage];
    if (!held) continue;
    line[stage].cases += 1;
    line[stage][held.status] += 1;
  }
  if (record.selection && record.request && record.request.direct.length < record.selection.direct.length) {
    line.cutAfterSelection += 1;
  }
}

function isRecord(value: unknown): value is EvidenceDeliveryRecord {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { version?: unknown }).version === EVIDENCE_DELIVERY_VERSION
  );
}

/**
 * Sums the cases' records (`metadata.evidenceDelivery`) per run and per question type, abstention questions on their
 * own line. Undefined when no case carries a record.
 */
export function summariseEvidenceDelivery(cases: readonly CaseResult[]): EvidenceDeliverySummary | undefined {
  const summary: EvidenceDeliverySummary = {
    version: EVIDENCE_DELIVERY_VERSION,
    overall: emptyLine(),
    byType: {},
    abstention: emptyLine(),
    notRecorded: 0,
  };
  let recorded = 0;
  for (const c of cases) {
    const record = (c.metadata as Record<string, unknown> | undefined)?.evidenceDelivery;
    if (!isRecord(record)) {
      summary.notRecorded += 1;
      continue;
    }
    recorded += 1;
    if (record.abstention) {
      addTo(summary.abstention, record);
      continue;
    }
    addTo(summary.overall, record);
    const type = record.caseType || 'unknown';
    addTo((summary.byType[type] ??= emptyLine()), record);
  }
  return recorded > 0 ? summary : undefined;
}
