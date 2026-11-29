/**
 * @file filing.ts
 * @description How a driver files a case's haystack through its agent's own session: each user turn is sent, the
 * replay proxy answers it with the dataset's own assistant turn (`Noted.` when it has none), the first turn of a
 * session opens `(Conversation of <date>)`, and the history is cleared after each session. A turn whose result
 * carries `memoryWrite` is waited for before the next is sent (it settles once the turn's writes have), and each
 * written trace is mapped to the dataset session it came from.
 */
import type { BenchCase } from '../core/IBenchmark.js';
import type { ReplayScript } from './replayProxy.js';

/** What a session turn of a driver's agent answers: the parts of `GenerateTextResult` the drivers read. */
export interface DriverTurnResult {
  text: string;
  usage: { promptTokens: number; completionTokens: number };
  memoryRecall?: unknown;
  memoryWrite?: Promise<{ entries: ReadonlyArray<MemoryWriteEntryLike> }>;
}

/** What a driver's session needs: `send` and `clear`. */
export interface FilingSession {
  send(text: string): Promise<DriverTurnResult>;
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
 * what it filed) and `filingMap` with each written trace's dataset session id.
 */
export async function fileHaystack(
  c: BenchCase,
  session: FilingSession,
  script: ReplayScript,
  counts: FilingCounts,
  filingMap: Record<string, string>,
): Promise<void> {
  const start = Date.now();
  for (const haystackSession of c.haystack) {
    let first = true;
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
      const result = await session.send(text);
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
  }
  counts.extraModelRequests = script.counts().extra;
  counts.ms = Date.now() - start;
}
