/**
 * @file evidence.ts
 * @description What a driver case's delivered-evidence record reads (`metadata.evidenceDelivery`,
 * core/metrics/computeEvidenceDelivery.ts): the text of the answering request as it was forwarded, and the items of
 * each stage with the dataset turn each names. A trace id names a turn only through the filing (filing.ts,
 * `filedTurns`), so the record carries the turn itself: a kind whose turns report no writes (cognitive memory under
 * `--driver gmi`) names candidates by memory id alone, and those are counted as items whose source was lost. Kept
 * apart from the drivers so it loads without the agent runtime.
 */
import type { DeliveredItem } from '../core/metrics/computeEvidenceDelivery.js';
import type { FiledTurn } from './filing.js';
import type { StoreRecall } from './storeProvider.js';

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

/**
 * The text the answering request carried: each forwarded body's messages, every role, one after another; a body that
 * is not a chat request's JSON as it was sent. The memory block keeps its framing (the agent driver's datamarked
 * JSON, the GMI runtime's application note), which the record's normalisation reads through.
 */
export function forwardedText(bodies: readonly string[]): string {
  return bodies
    .map((body) => {
      try {
        const messages = (JSON.parse(body) as { messages?: Array<{ content?: unknown }> } | null)?.messages;
        return Array.isArray(messages) ? messages.map((m) => messageText(m?.content)).join('\n') : body;
      } catch {
        return body;
      }
    })
    .join('\n');
}

/** A trace as a delivered item: the dataset turn the filing mapped it to, or nothing when it mapped none. */
function filedItem(traceId: string, filedTurns: ReadonlyMap<string, FiledTurn>): DeliveredItem {
  const turn = filedTurns.get(traceId);
  return turn ? { sessionId: turn.sessionId, turns: [turn.turnIndex] } : {};
}

/**
 * The memory store's recall at the question (the last recall of the case) as the record's two stages: every ranked
 * candidate (selection), and the ones whose lines the block kept (request). Undefined when the store recalled
 * nothing.
 */
export function storeRecallStages(
  recalls: readonly StoreRecall[],
  filedTurns: ReadonlyMap<string, FiledTurn>,
): { selection: DeliveredItem[]; request: DeliveredItem[] } | undefined {
  const atQuestion = recalls[recalls.length - 1];
  if (!atQuestion) return undefined;
  return {
    selection: atQuestion.candidates.map((c) => filedItem(c.traceId, filedTurns)),
    request: atQuestion.candidates.filter((c) => c.kept).map((c) => filedItem(c.traceId, filedTurns)),
  };
}

/**
 * The GMI runtime's recall capture (`memory-recall-capture/1`) as the selection stage: one item per ranked candidate.
 * The capture names a candidate by memory id alone, never its text, and cognitive memory reports no writes to map an
 * id to a turn, so each item's source is lost. Undefined when the capture holds no candidate list.
 */
export function gmiRecallSelection(memoryRecall: unknown): DeliveredItem[] | undefined {
  const candidates = (memoryRecall as { candidates?: unknown } | null | undefined)?.candidates;
  return Array.isArray(candidates) ? candidates.map(() => ({})) : undefined;
}
