/**
 * @file turnDates.ts
 * @description The times a driver sends its turns at (`--turn-dates`). A haystack session's date is read from the
 * dataset as UTC; the k-th filed user turn of a session goes at that time plus k × 10 seconds, so the order of a
 * session's turns survives; the question goes at its own date. A case's times are planned before it sends anything
 * ({@link planTurnDates}): a date that does not parse, or one AgentOS would refuse, gives no time, the turn goes with
 * none, and the case is marked undated. Kept apart from the drivers so the CLI and the runner can read it without
 * loading the agent runtime.
 */
import type { BenchCase, Turn } from '../core/IBenchmark.js';
import { AGENTOS_VERSION, TURN_DATES_AGENTOS_VERSION } from './constants.js';

/**
 * `--turn-dates`:
 * - `all` (the default): each filed turn at its session's date, the question at the question's date;
 * - `filed`: each filed turn at its session's date, the question with no time (its ages measured from the run's clock);
 * - `off`: no turn carries a time, as the drivers sent before `gmi-driver/2` and `agent-driver/2`.
 */
export type TurnDatesMode = 'all' | 'filed' | 'off';

/** Every mode `--turn-dates` takes. */
export const TURN_DATES_MODES: readonly TurnDatesMode[] = ['all', 'filed', 'off'];

/** The time between two filed user turns of one session: 10 seconds, so a session's turns keep their order. */
export const TURN_STEP_MS = 10_000;

/**
 * How far after the wall clock AgentOS takes a turn's time (`EVENT_TIME_SKEW_MS` in
 * `cognition/memory/core/eventTime`, a day): a later `at` is refused before the turn starts.
 */
export const AT_SKEW_MS = 86_400_000;

/**
 * Whether AgentOS takes `at` as a turn's time on the wall clock `now`: a whole number of milliseconds after the epoch
 * and no more than {@link AT_SKEW_MS} after `now`. The library reads its clock when the turn is sent, later than `now`,
 * so a time taken here is taken there.
 */
export function sendableAt(at: number, now: number): boolean {
  return Number.isInteger(at) && at > 0 && at <= now + AT_SKEW_MS;
}

/** `--turn-dates <mode>`. */
export function parseTurnDates(value: string): TurnDatesMode {
  if (!(TURN_DATES_MODES as readonly string[]).includes(value)) {
    throw new Error(`--turn-dates must be 'all' | 'filed' | 'off', got '${value}'`);
  }
  return value as TurnDatesMode;
}

/** The mode a driver run sends its turns under: the one given, else `all`. */
export function turnDatesOf(config: { turnDates?: TurnDatesMode }): TurnDatesMode {
  return config.turnDates ?? 'all';
}

/** LongMemEval's form: `2023/05/20 (Sat) 02:21`; the weekday and the time may be left out. */
const SLASHED = /^(\d{4})\/(\d{2})\/(\d{2})(?: \((?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\))?(?: (\d{2}):(\d{2}))?$/;
/**
 * An ISO date (`2026-04-01`), or an ISO date-time (`2026-04-01T09:30`, seconds, a fraction of a second and an offset
 * optional). The offset is `Z`, `±HH:MM`, `±HHMM` or `±HH`.
 */
const ISO = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}(?::?\d{2})?)?)?$/;

/**
 * The UTC time of the calendar fields given, or undefined when one is out of its range (a 30 February, a 24th hour).
 * Every field is checked against the date it makes, so nothing rolls over into the next day or month.
 */
function utcTime(year: number, month: number, day: number, hour = 0, minute = 0, second = 0, ms = 0): number | undefined {
  if (hour > 23 || minute > 59 || second > 59) return undefined;
  const time = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  const date = new Date(time);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined;
  return time;
}

/** An offset such as `+02:00`, `+0200` or `+02` in milliseconds east of UTC, or undefined when it is out of range. */
function offsetMs(offset: string | undefined): number | undefined {
  if (offset === undefined || offset === 'Z') return 0;
  const digits = offset.slice(1).replace(':', '');
  const hours = Number(digits.slice(0, 2));
  const minutes = digits.length > 2 ? Number(digits.slice(2, 4)) : 0;
  if (hours > 23 || minutes > 59) return undefined;
  return (offset.startsWith('-') ? -1 : 1) * (hours * 60 + minutes) * 60_000;
}

/**
 * A dataset's date as a time in Unix milliseconds, read as UTC: LongMemEval's `YYYY/MM/DD (Ddd) HH:MM`, an ISO date or
 * an ISO date-time (one with no offset is UTC, never the machine's local time). A fraction finer than a millisecond is
 * cut to the millisecond it falls in (`.2509` is 250 ms), since AgentOS takes whole milliseconds. Undefined for an
 * empty or unparseable date, and for one at or before the epoch, which no turn can be sent at.
 */
export function parseDatasetDate(text: string | undefined | null): number | undefined {
  if (typeof text !== 'string') return undefined;
  const value = text.trim();
  let time: number | undefined;
  const slashed = SLASHED.exec(value);
  if (slashed) {
    const [, year, month, day, hour, minute] = slashed;
    time = utcTime(Number(year), Number(month), Number(day), Number(hour ?? 0), Number(minute ?? 0));
  } else {
    const iso = ISO.exec(value);
    if (!iso) return undefined;
    const [, year, month, day, hour, minute, second, fraction, offset] = iso;
    const local = utcTime(
      Number(year),
      Number(month),
      Number(day),
      Number(hour ?? 0),
      Number(minute ?? 0),
      Number(second ?? 0),
      fraction === undefined ? 0 : Number(fraction.slice(0, 3).padEnd(3, '0')),
    );
    const shift = offsetMs(offset);
    time = local === undefined || shift === undefined ? undefined : local - shift;
  }
  return time !== undefined && time > 0 ? time : undefined;
}

/** The time of the k-th filed user turn of a session (k from 0): the session's time plus k × {@link TURN_STEP_MS}. */
export function filedTurnAt(sessionAt: number, k: number): number {
  return sessionAt + k * TURN_STEP_MS;
}

/**
 * What a case's `metadata.turnDates` records: the mode; the sessions filed at their date (`datedSessions`) and those a
 * dated mode filed with no time (`undatedSessions`: their date did not parse, or AgentOS would refuse it), counting
 * only sessions that filed a turn, both 0 under `off`; whether the question went at its date (`dated`), with no time
 * because its date did not parse or AgentOS would refuse it (`undated`), or with none by the mode (`off`, under
 * `filed` and `off`); the filed user turns sent at a time after the question's (`afterQuestion`, under `all`), which a
 * recall at the question would date ahead of it; and `undated`, true when the case's times cannot be read as dated: a
 * dated mode sent a filed session or the question with no time (under `filed`, when the question's date does not
 * parse), a turn was filed after the question's time, or (`--agent-memory frozen`) the replayed block was dated
 * otherwise than this run.
 */
export interface TurnDatesRecord {
  mode: TurnDatesMode;
  datedSessions: number;
  undatedSessions: number;
  question: 'dated' | 'undated' | 'off';
  afterQuestion: number;
  undated: boolean;
}

/** A record with nothing counted yet. */
export function emptyTurnDates(mode: TurnDatesMode): TurnDatesRecord {
  return { mode, datedSessions: 0, undatedSessions: 0, question: 'off', afterQuestion: 0, undated: false };
}

/** Whether a haystack turn is filed: a user turn with words. The rest are skipped. */
export function isFiledTurn(turn: Turn): boolean {
  return turn.role === 'user' && turn.content.trim().length > 0;
}

/** The times a case's turns go at, planned before it sends anything, and what its metadata records of them. */
export interface TurnDatesPlan {
  /** Each haystack session's time, by its index in the haystack: undefined for one filed with no time. */
  sessionAt: ReadonlyArray<number | undefined>;
  /** The question's time, or undefined to send it with none. */
  questionAt: number | undefined;
  record: TurnDatesRecord;
}

/**
 * The times `c`'s turns go at under `mode`, on the wall clock `now`. Under a dated mode a session goes at its date
 * when that parses and AgentOS takes every filed turn of it, the last one 10 seconds a turn after the session's time;
 * otherwise with no time, and the case is marked undated. Under `all` the question goes at its date on the same terms;
 * filed turns that lie after it are counted, and mark the case undated. Under `filed` the question goes with no time,
 * and a question date that does not parse marks the case. Under `off` nothing carries a time.
 */
export function planTurnDates(
  c: Pick<BenchCase, 'haystack' | 'questionDate'>,
  mode: TurnDatesMode,
  now: number = Date.now(),
): TurnDatesPlan {
  const record = emptyTurnDates(mode);
  const sessionAt: Array<number | undefined> = c.haystack.map(() => undefined);
  if (mode === 'off') return { sessionAt, questionAt: undefined, record };
  const questionDate = parseDatasetDate(c.questionDate);
  const questionAt = mode === 'all' && questionDate !== undefined && sendableAt(questionDate, now) ? questionDate : undefined;
  if (mode === 'all') record.question = questionAt !== undefined ? 'dated' : 'undated';
  c.haystack.forEach((session, i) => {
    const filed = session.turns.filter(isFiledTurn).length;
    if (filed === 0) return;
    const at = parseDatasetDate(session.date);
    if (at === undefined || !sendableAt(filedTurnAt(at, filed - 1), now)) {
      record.undatedSessions += 1;
      return;
    }
    sessionAt[i] = at;
    record.datedSessions += 1;
    if (questionAt === undefined) return;
    for (let k = 0; k < filed; k += 1) if (filedTurnAt(at, k) > questionAt) record.afterQuestion += 1;
  });
  const questionMissing = mode === 'all' ? questionAt === undefined : questionDate === undefined;
  record.undated = record.undatedSessions > 0 || questionMissing || record.afterQuestion > 0;
  return { sessionAt, questionAt, record };
}

/**
 * A run file's `metadata.turnDates` as this release reads it: a case saved before the drivers dated their turns
 * carries none, and was sent with no time, so it reads as `off`.
 */
export function turnDatesRecordOf(value: unknown): TurnDatesRecord {
  const r = value as Partial<TurnDatesRecord> | null | undefined;
  if (!r || typeof r !== 'object' || !(TURN_DATES_MODES as readonly unknown[]).includes(r.mode)) return emptyTurnDates('off');
  return {
    mode: r.mode!,
    datedSessions: typeof r.datedSessions === 'number' ? r.datedSessions : 0,
    undatedSessions: typeof r.undatedSessions === 'number' ? r.undatedSessions : 0,
    question: r.question === 'dated' || r.question === 'undated' ? r.question : 'off',
    afterQuestion: typeof r.afterQuestion === 'number' ? r.afterQuestion : 0,
    undated: r.undated === true,
  };
}

/** A release's major, minor and patch numbers and whether it is a pre-release, or undefined for an unreadable version. */
function releaseOf(version: string): { parts: [number, number, number]; pre: boolean } | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(version);
  if (!match) return undefined;
  return { parts: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] !== undefined };
}

/**
 * Whether `installed` is a release at or after `required`. An unreadable version is not, and neither is any
 * pre-release: one of a later version may be cut from a checkout before `required` (a `0.22.0-dev.0` built before the
 * release that takes a turn's time), so only a release is trusted to carry it.
 */
export function atLeastRelease(installed: string, required: string): boolean {
  const have = releaseOf(installed);
  const need = releaseOf(required);
  if (!have || !need || have.pre) return false;
  for (let i = 0; i < 3; i += 1) {
    if (have.parts[i] !== need.parts[i]) return have.parts[i]! > need.parts[i]!;
  }
  return true;
}

/**
 * Why a run under `mode` cannot go ahead on the installed `@framers/agentos`, or null. A release before
 * {@link TURN_DATES_AGENTOS_VERSION} drops a turn's time without a word, so a dated mode on one would record undated
 * answers as dated; `off` sends no time and runs on any release. An `unknown` version, and any pre-release, counts as
 * older.
 */
export function turnDatesAgentosProblem(mode: TurnDatesMode, installed: string = AGENTOS_VERSION): string | null {
  if (mode === 'off' || atLeastRelease(installed, TURN_DATES_AGENTOS_VERSION)) return null;
  return (
    `--turn-dates ${mode} sends each turn at its date, which @framers/agentos ${TURN_DATES_AGENTOS_VERSION} or newer takes; ` +
    `the installed release is ${installed}, which would drop each turn's time without a word. ` +
    `Install ${TURN_DATES_AGENTOS_VERSION} or newer, or run with --turn-dates off`
  );
}
