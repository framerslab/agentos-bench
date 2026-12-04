/**
 * @file evidence.ts
 * @description What a driver case's delivered-evidence record reads (`metadata.evidenceDelivery`,
 * core/metrics/computeEvidenceDelivery.ts):
 *
 * - the text of the request that produced the answer, read at the boundaries it was written at: the request body's
 *   JSON, the agent's `<memory_recall>` block's JSON and the datamark of its items' text, with the question taken out
 *   of the question's own message only;
 * - the items of each stage, each with the dataset turn it holds where that is known: a store trace through the filing
 *   (filing.ts, `filedTurns`), a memory the GMI runtime showed through the side it was filed as (its text, as sent),
 *   and the gold sessions the request carried.
 *
 * Kept apart from the drivers so it loads without the agent runtime.
 */
import type { BenchCase } from '../core/IBenchmark.js';
import { normaliseEvidenceText, type DeliveredItem } from '../core/metrics/computeEvidenceDelivery.js';
import type { FiledTurn, SentSide } from './filing.js';
import type { ForwardedExchange } from './replayProxy.js';
import { goldSessionBlocks, storeRecallDetail, type StoreRecall } from './storeProvider.js';

/** The agent's recall block tag and its datamark (`memoryDataBlock.ts` in `@framers/agentos` 0.21.7). */
const RECALL_BLOCK = '<memory_recall>([\\s\\S]*?)</memory_recall>';
const DATA_MARK = /\^/g;
/** Blocks nested in a recalled text (a replayed block inside another) are read this many levels deep. */
const MAX_BLOCK_DEPTH = 3;

/**
 * `text` with each `<memory_recall>` block read: the block's JSON parsed, and each item's text, where the datamark
 * stands for each run of whitespace, written back with spaces, one item a line. A caret outside an item's text, or
 * in a block that does not parse, is left as written.
 */
export function readRecallFraming(text: string, depth = 0): string {
  // A fresh pattern a call: a nested block is read by a call of its own while this one's replace runs.
  return text.replace(new RegExp(RECALL_BLOCK, 'g'), (whole: string, json: string) => {
    let items: unknown;
    try {
      items = (JSON.parse(json) as { items?: unknown } | null)?.items;
    } catch {
      return whole;
    }
    if (!Array.isArray(items)) return whole;
    return items
      .map((item: { text?: unknown }) => (typeof item?.text === 'string' ? item.text.replace(DATA_MARK, ' ') : ''))
      .map((line) => (depth + 1 < MAX_BLOCK_DEPTH ? readRecallFraming(line, depth + 1) : line))
      .join('\n');
  });
}

/** A chat message's text: a string as it is, text parts one after another, anything else as JSON. */
function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part: { type?: unknown; text?: unknown }) => (part?.type === 'text' && typeof part.text === 'string' ? part.text : JSON.stringify(part)))
      .join('\n');
  }
  return content === undefined || content === null ? '' : JSON.stringify(content);
}

/** `text` without its last copy of `question`; as it is when it holds none. */
function withoutQuestion(text: string, question: string): string {
  const at = question ? text.lastIndexOf(question) : -1;
  return at < 0 ? text : `${text.slice(0, at)}\n${text.slice(at + question.length)}`;
}

/**
 * A forwarded request's text: each message's, every role, one after another, the recall blocks read
 * ({@link readRecallFraming}), and the question taken out of the last user message, where the driver sent it. A
 * body that is not a chat request's JSON is read as it was sent.
 */
function requestText(body: string, question: string): string {
  let messages: Array<{ role?: unknown; content?: unknown }> | undefined;
  try {
    const parsed = (JSON.parse(body) as { messages?: unknown } | null)?.messages;
    if (Array.isArray(parsed)) messages = parsed as Array<{ role?: unknown; content?: unknown }>;
  } catch {
    // Not JSON: read as sent.
  }
  if (!messages) return readRecallFraming(withoutQuestion(body, question));
  let lastUser = -1;
  messages.forEach((m, i) => {
    if (m?.role === 'user') lastUser = i;
  });
  return messages
    .map((m, i) => {
      const text = messageText(m?.content);
      return readRecallFraming(i === lastUser ? withoutQuestion(text, question) : text);
    })
    .join('\n');
}

/** A reply as compared with the answer: whitespace folded, trimmed. */
const replyKey = (text: string): string => text.replace(/\s+/g, ' ').trim();

/**
 * The forwarded request that produced `answer`: of the requests the provider answered, the last whose reply is the
 * answer (the agent's own steps before it, a tool call say, are not), else the last answered one; a request the
 * provider refused is never chosen. Undefined when none was answered.
 */
export function answeringExchange(exchanges: readonly ForwardedExchange[], answer: string): ForwardedExchange | undefined {
  const answered = exchanges.filter((e) => e.ok);
  const key = replyKey(answer);
  const byReply = [...answered].reverse().find((e) => e.reply !== null && replyKey(e.reply) === key);
  return byReply ?? answered[answered.length - 1];
}

/**
 * The text of the request that produced `answer` ({@link answeringExchange}), its framing read and the question taken
 * out. Empty when none was answered.
 */
export function answeringRequestText(exchanges: readonly ForwardedExchange[], answer: string, question: string): string {
  const chosen = answeringExchange(exchanges, answer);
  return chosen ? requestText(chosen.body, question) : '';
}

/**
 * A trace as a delivered item: the dataset turn the filing mapped it to; its session alone, with no turn, for a trace
 * filed from no dataset turn (a `Noted.` reply); nothing when the filing mapped it to no session.
 */
function filedItem(traceId: string, filedTurns: ReadonlyMap<string, FiledTurn>, filingMap: Readonly<Record<string, string>>): DeliveredItem {
  const turn = filedTurns.get(traceId);
  if (turn) return { sessionId: turn.sessionId, turns: [turn.turnIndex] };
  const sessionId = filingMap[traceId];
  return sessionId !== undefined ? { sessionId: String(sessionId), turns: [] } : {};
}

/**
 * The memory store's recall at the question as the record's two stages: every ranked candidate (selection), and the
 * ones whose lines the block kept (request). With `asked`, the recall read is the question's own (the store's call
 * numbered `asked.call`), and a kept line counts in the request only when the answering request's text
 * (`asked.requestText`, its framing read) holds it: a question whose recall did not complete records no store stages,
 * never an earlier turn's, and a recall that came back after the answer went out names no request item. Without it,
 * the last recall of the case, as kept. Undefined when there is no such recall.
 */
export function storeRecallStages(
  recalls: readonly StoreRecall[],
  filedTurns: ReadonlyMap<string, FiledTurn>,
  filingMap: Readonly<Record<string, string>> = {},
  asked?: { call: number; requestText: string },
): { selection: DeliveredItem[]; request: DeliveredItem[] } | undefined {
  const atQuestion = asked
    ? recalls.find((recall) => storeRecallDetail(recall)?.call === asked.call)
    : recalls[recalls.length - 1];
  if (!atQuestion) return undefined;
  const lines = asked ? storeRecallDetail(atQuestion)?.lines : undefined;
  const carried = asked ? normaliseEvidenceText(asked.requestText) : '';
  // A line goes out with each run of whitespace datamarked, and is read back with a space for each mark.
  const inRequest = (traceId: string): boolean => {
    if (!asked) return true;
    const line = lines?.get(traceId);
    return line !== undefined && carried.includes(normaliseEvidenceText(line.replace(/\^/g, ' ')));
  };
  return {
    selection: atQuestion.candidates.map((c) => filedItem(c.traceId, filedTurns, filingMap)),
    request: atQuestion.candidates
      .filter((c) => c.kept && inRequest(c.traceId))
      .map((c) => filedItem(c.traceId, filedTurns, filingMap)),
  };
}

/**
 * The prefix the GMI runtime's memory block writes before an agent's own earlier reply (`OWN_WORDS_PREFIX`,
 * `MemoryFormatters.ts` in `@framers/agentos` 0.21.7).
 */
const OWN_WORDS_PREFIX = 'you said: ';

/** One memory the GMI runtime reports it showed the model (`memoryShown`, under `recall.capture: 'metadata+text'`). */
interface ShownMemory {
  id: string;
  text: string;
  speaker?: string;
}

function shownMemoriesOf(memoryShown: unknown): ShownMemory[] {
  if (!Array.isArray(memoryShown)) return [];
  return memoryShown.flatMap((entry: { source?: unknown; id?: unknown; text?: unknown; speaker?: unknown }) =>
    entry?.source === 'memory' && typeof entry.id === 'string' && typeof entry.text === 'string'
      ? [{ id: entry.id, text: entry.text, ...(typeof entry.speaker === 'string' ? { speaker: entry.speaker } : {}) }]
      : [],
  );
}

/**
 * A shown memory as a delivered item: its text, and the dataset turn of the one filed side whose text, as sent, is
 * the memory's (an agent's reply under its own-words prefix too). Two sides with the same text, or none, leave the
 * item to its text.
 */
function shownItem(memory: ShownMemory, sent: readonly SentSide[]): DeliveredItem {
  const text = normaliseEvidenceText(memory.text);
  const own = memory.speaker === 'assistant' && text.startsWith(OWN_WORDS_PREFIX) ? text.slice(OWN_WORDS_PREFIX.length) : undefined;
  const matches = sent.filter((side) => {
    if (memory.speaker === 'user' || memory.speaker === 'assistant') {
      if (side.role !== memory.speaker) return false;
    }
    const sideText = normaliseEvidenceText(side.text);
    return sideText === text || sideText === own;
  });
  const side = matches.length === 1 ? matches[0]! : undefined;
  if (!side) return { text: memory.text };
  return { sessionId: side.sessionId, turns: side.turnIndex !== undefined ? [side.turnIndex] : [], text: memory.text };
}

/**
 * The GMI runtime's recall at the question as the record's stages. The capture (`memory-recall-capture/1`) names each
 * ranked candidate by memory id alone, and cognitive memory reports no writes to map an id to a turn; the memories
 * the runtime reports it showed (`memoryShown`) carry their text, which names the side it was filed as. So each
 * shown candidate is an item with its text and turn, and a candidate left out is an item whose source is lost.
 * Selection includes every ranked candidate. Request includes shown memories whose text is present in the answering
 * cognitive block. Undefined when the capture holds no candidate list.
 */
export function gmiRecallStages(
  memoryRecall: unknown,
  memoryShown: unknown,
  sent: readonly SentSide[],
  blockText: string,
): { selection: DeliveredItem[]; request?: DeliveredItem[] } | undefined {
  const candidates = (memoryRecall as { candidates?: unknown } | null | undefined)?.candidates;
  if (!Array.isArray(candidates)) return undefined;
  const shown = shownMemoriesOf(memoryShown);
  const byId = new Map(shown.map((memory) => [memory.id, shownItem(memory, sent)]));
  const selection = candidates.map((c: { id?: unknown }) => (typeof c?.id === 'string' ? byId.get(c.id) : undefined) ?? {});
  const carried = normaliseEvidenceText(blockText);
  const request = shown.filter((memory) => {
    const text = normaliseEvidenceText(memory.text);
    return text.length > 0 && carried.includes(text);
  }).map((memory) => byId.get(memory.id)!);
  return { selection, request };
}

/**
 * The gold sessions a gold request carried, each as one item naming every turn of it: the provider sends a gold
 * session whole, so a session whose block is in the request's text holds each of its turns, short ones included. A
 * session whose block the request does not hold whole is left to the text match.
 */
export function goldRequestItems(c: BenchCase, text: string): DeliveredItem[] {
  const held = normaliseEvidenceText(text);
  return goldSessionBlocks(c)
    .filter((block) => held.includes(normaliseEvidenceText(block.text)))
    .map((block) => ({ sessionId: block.sessionId, turns: block.turns }));
}
