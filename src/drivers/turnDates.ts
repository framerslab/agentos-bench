/**
 * @file turnDates.ts
 * @description The times a driver sends its turns at (`--turn-dates`). A haystack session's date is read from the
 * dataset as UTC; the k-th filed user turn of a session goes at that time plus k × 10 seconds, so the order of a
 * session's turns survives; the question goes at its own date. A date that does not parse gives no time: the turn goes
 * with none, and the case is marked undated. Kept apart from the drivers so the CLI and the runner can read it without
 * loading the agent runtime.
 */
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
/** An ISO date (`2026-04-01`), or an ISO date-time (`2026-04-01T09:30`, seconds, milliseconds and an offset optional). */
const ISO = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})?)?$/;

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

/** An offset such as `+02:00` in milliseconds east of UTC, or undefined when it is out of range. */
function offsetMs(offset: string | undefined): number | undefined {
  if (offset === undefined || offset === 'Z') return 0;
  const hours = Number(offset.slice(1, 3));
  const minutes = Number(offset.slice(4, 6));
  if (hours > 23 || minutes > 59) return undefined;
  return (offset.startsWith('-') ? -1 : 1) * (hours * 60 + minutes) * 60_000;
}

/**
 * A dataset's date as a time in Unix milliseconds, read as UTC: LongMemEval's `YYYY/MM/DD (Ddd) HH:MM`, an ISO date or
 * an ISO date-time (one with no offset is UTC, never the machine's local time). Undefined for an empty or unparseable
 * date, and for one at or before the epoch, which no turn can be sent at.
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
      fraction === undefined ? 0 : Number(fraction.padEnd(3, '0')),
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
 * dated mode filed with no time because their date did not parse (`undatedSessions`), counting only sessions that filed
 * a turn, both 0 under `off`; whether the question went at its date (`dated`), with no time because its date did not
 * parse (`undated`), or with none by the mode (`off`, under `filed` and `off`); and `undated`, true when a dated mode
 * sent any filed session or the question with no time.
 */
export interface TurnDatesRecord {
  mode: TurnDatesMode;
  datedSessions: number;
  undatedSessions: number;
  question: 'dated' | 'undated' | 'off';
  undated: boolean;
}

/** A record with nothing counted yet. */
export function emptyTurnDates(mode: TurnDatesMode): TurnDatesRecord {
  return { mode, datedSessions: 0, undatedSessions: 0, question: 'off', undated: false };
}

/** A release's major, minor and patch numbers and whether it is a pre-release, or undefined for an unreadable version. */
function releaseOf(version: string): { parts: [number, number, number]; pre: boolean } | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(version);
  if (!match) return undefined;
  return { parts: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] !== undefined };
}

/** Whether `installed` is `required` or a later release; an unreadable version, or a pre-release of `required`, is not. */
function atLeast(installed: string, required: string): boolean {
  const have = releaseOf(installed);
  const need = releaseOf(required);
  if (!have || !need) return false;
  for (let i = 0; i < 3; i += 1) {
    if (have.parts[i] !== need.parts[i]) return have.parts[i]! > need.parts[i]!;
  }
  return !have.pre || need.pre;
}

/**
 * Why a run under `mode` cannot go ahead on the installed `@framers/agentos`, or null. A release before
 * {@link TURN_DATES_AGENTOS_VERSION} drops a turn's time without a word, so a dated mode on one would record undated
 * answers as dated; `off` sends no time and runs on any release. An `unknown` version counts as older.
 */
export function turnDatesAgentosProblem(mode: TurnDatesMode, installed: string = AGENTOS_VERSION): string | null {
  if (mode === 'off' || atLeast(installed, TURN_DATES_AGENTOS_VERSION)) return null;
  return (
    `--turn-dates ${mode} sends each turn at its date, which @framers/agentos ${TURN_DATES_AGENTOS_VERSION} or newer takes; ` +
    `the installed release is ${installed}, which would drop each turn's time without a word. ` +
    `Install ${TURN_DATES_AGENTOS_VERSION} or newer, or run with --turn-dates off`
  );
}
