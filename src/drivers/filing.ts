/**
 * @file filing.ts
 * @description How a driver files a case's haystack through its agent's own session: each user turn is sent, the
 * replay proxy answers it with the dataset's own assistant turn (`Noted.` when it has none), the first turn of a
 * session opens `(Conversation of <date>)`, and the history is cleared after each session. Under a dated
 * `--turn-dates` mode each user turn is also sent at the time the case's plan gives its session (turnDates.ts): the
 * k-th filed user turn of a session at that time plus k × 10 seconds, and a session the plan gives no time with none.
 * A turn whose result carries `memoryWrite` is waited for before the next is sent (it settles once the turn's writes
 * have), and each written trace is mapped to the dataset session it came from and, for the delivered-evidence
 * record, to the dataset turn: the user turn for the person's side, the replayed assistant turn for the reply (none
 * for a `Noted.` the dataset did not give).
 */
import type { BenchCase } from '../core/IBenchmark.js';
import type { ReplayScript } from './replayProxy.js';
import { filedTurnAt, isFiledTurn } from './turnDates.js';

/** What a session turn of a driver's agent answers: the parts of `GenerateTextResult` the drivers read. */
export interface DriverTurnResult {
  text: string;
  usage: { promptTokens: number; completionTokens: number };
  toolCalls?: ReadonlyArray<{ name: string; error?: string }>;
  memoryRecall?: unknown;
  /** The memories the turn showed the model, under the GMI runtime's `recall.capture: 'metadata+text'`. */
  memoryShown?: unknown;
  memoryWrite?: Promise<{ entries: ReadonlyArray<MemoryWriteEntryLike> }>;
}

/** The options a driver passes a session turn: `at`, the time the turn's words were said, in Unix milliseconds. */
export interface FilingSendOptions {
  at?: number;
}

/**
 * What a driver's session needs: `send` and `clear`. A session that does not pass `options.at` on to the agent sends
 * every turn with no time: a driver says whether its sessions do (`DriverCaseSpec.forwardsAt`).
 */
export interface FilingSession {
  send(text: string, options?: FilingSendOptions): Promise<DriverTurnResult>;
  clear(): void;
}

export type MemoryWriteEntryLike =
  | { role: 'user' | 'assistant'; outcome: 'written'; traceId: string }
  | { role: 'user' | 'assistant'; outcome: 'skipped'; reason: string }
  | { role: 'user' | 'assistant'; outcome: 'failed'; errorName: string };

/** The dataset turn a written trace holds: its session and its index in that session's turns. */
export interface FiledTurn {
  sessionId: string;
  turnIndex: number;
}

/**
 * One side of a filing turn as it was sent: the user's text (the first of a session after its date line) or the
 * reply the replay answered with, its dataset session, and its dataset turn (none for a `Noted.` the dataset did not
 * give). What a kind that reports no writes filed is read back from this.
 */
export interface SentSide {
  sessionId: string;
  role: 'user' | 'assistant';
  text: string;
  turnIndex?: number;
}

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
 * what it filed), `filingMap` with each written trace's dataset session id, `filedTurns`, when given, with the
 * dataset turn each written trace holds, and `sent`, when given, with each side as it was sent. With `sessionAt` (the
 * case's plan, `planTurnDates`, by haystack index), each
 * user turn of a session the plan gives a time is sent at that time plus 10 seconds a turn before it; every other turn
 * goes with no time.
 */
export async function fileHaystack(
  c: BenchCase,
  session: FilingSession,
  script: ReplayScript,
  counts: FilingCounts,
  filingMap: Record<string, string>,
  sessionAt: ReadonlyArray<number | undefined> = [],
  filedTurns?: Map<string, FiledTurn>,
  sent?: SentSide[],
): Promise<void> {
  const start = Date.now();
  for (const [index, haystackSession] of c.haystack.entries()) {
    let first = true;
    // The k-th filed user turn of the session goes k × 10 seconds after the session's planned time; no time when the
    // plan gives it none.
    const at0 = sessionAt[index];
    let filed = 0;
    const turns = haystackSession.turns;
    for (let i = 0; i < turns.length; i += 1) {
      const turn = turns[i]!;
      if (!isFiledTurn(turn)) {
        counts.skippedTurns += 1;
        continue;
      }
      const userIndex = i;
      const next = turns[i + 1];
      const answered = next?.role === 'assistant' && next.content.trim().length > 0;
      const replyText = answered ? next!.content : 'Noted.';
      const text = first && haystackSession.date ? `(Conversation of ${haystackSession.date})\n${turn.content}` : turn.content;
      first = false;
      script.reply(replyText);
      const at = at0 !== undefined ? filedTurnAt(at0, filed) : undefined;
      filed += 1;
      const sessionId = String(haystackSession.sessionId);
      sent?.push({ sessionId, role: 'user', text, turnIndex: userIndex });
      sent?.push({ sessionId, role: 'assistant', text: replyText, ...(answered ? { turnIndex: userIndex + 1 } : {}) });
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
        if (entry.outcome !== 'written') continue;
        filingMap[entry.traceId] = haystackSession.sessionId;
        // The person's side is the user turn; the reply is the dataset's assistant turn, or none for a `Noted.`.
        const turnIndex = entry.role === 'user' ? userIndex : answered ? userIndex + 1 : undefined;
        if (turnIndex !== undefined) filedTurns?.set(entry.traceId, { sessionId, turnIndex });
      }
    }
    // The reader's context at the question holds no haystack turn: what it knows of the haystack is what recall finds.
    session.clear();
    counts.sessions += 1;
  }
  counts.extraModelRequests = script.counts().extra;
  counts.ms = Date.now() - start;
}
