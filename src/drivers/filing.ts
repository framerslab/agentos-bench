/**
 * @file filing.ts
 * @description How a driver files a case's haystack through its agent's own session: each user turn is sent, the
 * replay proxy answers it with the dataset's own assistant turn (`Noted.` when it has none), the first turn of a
 * session opens `(Conversation of <date>)`, and the history is cleared after each session. Under a dated
 * `--turn-dates` mode each user turn is also sent at its session's date (turnDates.ts): the k-th filed user turn of a
 * session at that time plus k × 10 seconds, and a session whose date does not parse with no time. A turn whose result
 * carries `memoryWrite` is waited for before the next is sent (it settles once the turn's writes have), and each
 * written trace is mapped to the dataset session it came from.
 */
import type { BenchCase } from '../core/IBenchmark.js';
import type { ReplayScript } from './replayProxy.js';
import { filedTurnAt, parseDatasetDate, type TurnDatesRecord } from './turnDates.js';

/** What a session turn of a driver's agent answers: the parts of `GenerateTextResult` the drivers read. */
export interface DriverTurnResult {
  text: string;
  usage: { promptTokens: number; completionTokens: number };
  memoryRecall?: unknown;
  memoryWrite?: Promise<{ entries: ReadonlyArray<MemoryWriteEntryLike> }>;
}

/** The options a driver passes a session turn: `at`, the time the turn's words were said, in Unix milliseconds. */
export interface FilingSendOptions {
  at?: number;
}

/** What a driver's session needs: `send` and `clear`. */
export interface FilingSession {
  send(text: string, options?: FilingSendOptions): Promise<DriverTurnResult>;
  clear(): void;
}

export type MemoryWriteEntryLike =
  | { role: 'user' | 'assistant'; outcome: 'written'; traceId: string }
  | { role: 'user' | 'assistant'; outcome: 'skipped'; reason: string }
  | { role: 'user' | 'assistant'; outcome: 'failed'; errorName: string };

/** The counts a case's `metadata.ingest` records. */
export interface FilingCounts {
  sessions: number;
  userTurns: number;
  replayedAssistantTurns: number;
  skippedTurns: number;
  filedChars: number;
  extraModelRequests: number;
  ms: number;
  /** The sides each filing turn's `memoryWrite` reported, by outcome; all 0 when the kind reports none. */
  writes: { written: number; skipped: number; failed: number };
}

/** An empty count, for a case that fails before it files anything. */
export function emptyFiling(): FilingCounts {
  return {
    sessions: 0,
    userTurns: 0,
    replayedAssistantTurns: 0,
    skippedTurns: 0,
    filedChars: 0,
    extraModelRequests: 0,
    ms: 0,
    writes: { written: 0, skipped: 0, failed: 0 },
  };
}

/**
 * Files `c`'s haystack through `session`, filling `counts` as it goes (so a case that fails partway still reports
 * what it filed) and `filingMap` with each written trace's dataset session id. With `turnDates` under a mode other
 * than `off`, each user turn is sent at its session's date plus 10 seconds a turn before it, and each session that
 * filed a turn is counted as dated or undated there.
 */
export async function fileHaystack(
  c: BenchCase,
  session: FilingSession,
  script: ReplayScript,
  counts: FilingCounts,
  filingMap: Record<string, string>,
  turnDates?: TurnDatesRecord,
): Promise<void> {
  const start = Date.now();
  const dating = turnDates !== undefined && turnDates.mode !== 'off';
  for (const haystackSession of c.haystack) {
    let first = true;
    // The k-th filed user turn of the session goes k × 10 seconds after the session's time; no time when its date
    // does not parse.
    const sessionAt = dating ? parseDatasetDate(haystackSession.date) : undefined;
    let filed = 0;
    const turns = haystackSession.turns;
    for (let i = 0; i < turns.length; i += 1) {
      const turn = turns[i]!;
      if (turn.role !== 'user' || !turn.content.trim()) {
        counts.skippedTurns += 1;
        continue;
      }
      const next = turns[i + 1];
      const answered = next?.role === 'assistant' && next.content.trim().length > 0;
      const replyText = answered ? next!.content : 'Noted.';
      const text = first && haystackSession.date ? `(Conversation of ${haystackSession.date})\n${turn.content}` : turn.content;
      first = false;
      script.reply(replyText);
      const at = sessionAt !== undefined ? filedTurnAt(sessionAt, filed) : undefined;
      filed += 1;
      const result = await (at !== undefined ? session.send(text, { at }) : session.send(text));
      counts.userTurns += 1;
      if (answered) {
        counts.replayedAssistantTurns += 1;
        i += 1;
      }
      counts.filedChars += text.length + replyText.length;
      // The turn's writes settle before the next turn is sent: recall at the question then reads every filed side.
      const written = result.memoryWrite ? await result.memoryWrite : undefined;
      for (const entry of written?.entries ?? []) {
        counts.writes[entry.outcome] += 1;
        if (entry.outcome === 'written') filingMap[entry.traceId] = haystackSession.sessionId;
      }
    }
    // The reader's context at the question holds no haystack turn: what it knows of the haystack is what recall finds.
    session.clear();
    counts.sessions += 1;
    if (turnDates && dating && filed > 0) {
      if (sessionAt !== undefined) turnDates.datedSessions += 1;
      else turnDates.undatedSessions += 1;
    }
  }
  counts.extraModelRequests = script.counts().extra;
  counts.ms = Date.now() - start;
}
