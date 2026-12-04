/**
 * @file wireMemory.ts
 * @description The memory a driver case's answering request carried, counted as it was sent (`metadata.wireMemory`),
 * so rows can be matched on what the reader received: each `<memory_recall>` block `agent()` sent, tags, JSON and
 * marks included, and each application note the GMI runtime sent, its frame line included. Counted in `o200k_base`
 * tokens (`gpt-tokenizer`), the encoding of the gpt-4o, gpt-4.1 and gpt-5 families: one encoding for every row, so a
 * count compares across rows whatever the reader. A count of characters a token would read the marks and the spaces of
 * one block alike; the encoder does not.
 *
 * Kept apart from the drivers so it loads without the agent runtime.
 */
import { APPLICATION_NOTE_FRAME } from './constants.js';
import { RECALL_BLOCK_TEXT } from './memoryFraming.js';

/**
 * The version of the record, part of every driver case's cache key: an answer cached before the record existed carries
 * none, so it is asked again.
 */
export const WIRE_MEMORY_VERSION = 'wire-memory/1';

/** The message the GMI sends its memory block in under `memory.recall.layout` `records` and `records-dated`. */
const RECORDS_MESSAGE_TEXT = /^<memory>\n[\s\S]*\n<\/memory>$/;

/** The encoding the record counts in. */
export const WIRE_MEMORY_ENCODING = 'o200k_base';

/** The memory one request carried. */
export interface WireMemory {
  /** The encoding `tokens` counts in. */
  encoding: typeof WIRE_MEMORY_ENCODING;
  /** The recall blocks and application notes counted. */
  blocks: number;
  /** Their characters, as the model received them. */
  chars: number;
  /** Their tokens, each counted on its own (a special token's name is read as text, as a provider reads it). */
  tokens: number;
}

/** A chat message's text parts, in order: a string as it is, text parts one by one. */
function textParts(content: unknown): string[] {
  if (typeof content === 'string') return [content];
  if (Array.isArray(content)) {
    return content.flatMap((part: { type?: unknown; text?: unknown }) =>
      part?.type === 'text' && typeof part.text === 'string' ? [part.text] : [],
    );
  }
  return [];
}

/**
 * The memory a request body carried, as the model received it: a text that opens with the application note's frame
 * line, whole (the GMI's note, in the question's message or, under `memory.recall.layout: 'split'`, a message of its
 * own); a text that is one `<memory_recall>` block, whole, as `agent()` sends a block (a message or a text part of its
 * own); a user message before the last user message whose text runs from `<memory>` and a newline to a newline and
 * `</memory>`, whole, the message the GMI sends its block in under the `records` layouts. A tag quoted in other text
 * (a question, a filed turn), and a question that is itself such a text, is no memory. A body that is not a chat request
 * carries none.
 */
export function wireMemoryPieces(body: string | undefined): string[] {
  if (!body) return [];
  let messages: unknown;
  try {
    messages = (JSON.parse(body) as { messages?: unknown } | null)?.messages;
  } catch {
    return [];
  }
  if (!Array.isArray(messages)) return [];
  // The records layouts send their message as a user message before the question's, never as the question's own: the
  // last user message is the question, whatever its text looks like.
  let lastUser = -1;
  messages.forEach((m: { role?: unknown } | null, i: number) => {
    if (m?.role === 'user') lastUser = i;
  });
  return messages.flatMap((m: { role?: unknown; content?: unknown } | null, i: number) =>
    textParts(m?.content).filter(
      (text) =>
        text.startsWith(APPLICATION_NOTE_FRAME) ||
        RECALL_BLOCK_TEXT.test(text) ||
        (m?.role === 'user' && i < lastUser && RECORDS_MESSAGE_TEXT.test(text)),
    ),
  );
}

/** The memory a request body carried, counted ({@link wireMemoryPieces}); none for no body. */
export async function wireMemoryOf(body: string | undefined): Promise<WireMemory> {
  return countWireMemory(wireMemoryPieces(body));
}

export async function countWireMemory(pieces: readonly string[]): Promise<WireMemory> {
  if (pieces.length === 0) return { encoding: WIRE_MEMORY_ENCODING, blocks: 0, chars: 0, tokens: 0 };
  // Loaded on first use: the encoder's tables are large, and a run with no driver never needs them.
  const { countTokens } = await import('gpt-tokenizer');
  const asText = { disallowedSpecial: new Set<string>() };
  return {
    encoding: WIRE_MEMORY_ENCODING,
    blocks: pieces.length,
    chars: pieces.reduce((sum, piece) => sum + piece.length, 0),
    tokens: pieces.reduce((sum, piece) => sum + countTokens(piece, asText), 0),
  };
}
