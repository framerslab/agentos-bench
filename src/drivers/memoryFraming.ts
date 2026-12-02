/**
 * @file memoryFraming.ts
 * @description How the agent driver's recalled memory reaches the model (`--memory-framing`):
 *
 * - `production` (the default): as `agent()` sends it, a `<memory_recall>` JSON block in a user-role message with each
 *   item's text datamarked (`^` in place of each run of whitespace), and a system line that says so;
 * - `strip-datamark`: the same request with every `^` inside each `<memory_recall>` block read back as a space, and
 *   every other byte as production sends it: the system line and its datamark sentence, the JSON wrapper, the message
 *   roles and the parameters. The replay proxy rewrites each forwarded request ({@link stripDatamark}), so the contrast
 *   with a production row is the marks alone.
 *
 * Kept apart from the drivers so the CLI, the runner and the result store read it without loading the agent runtime.
 */

/** `--memory-framing`. */
export type MemoryFraming = 'production' | 'strip-datamark';

export const MEMORY_FRAMINGS: readonly MemoryFraming[] = ['production', 'strip-datamark'];

/** `--memory-framing <mode>`. */
export function parseMemoryFraming(value: string): MemoryFraming {
  if (value !== 'production' && value !== 'strip-datamark') {
    throw new Error(`--memory-framing must be 'production' | 'strip-datamark', got '${value}'`);
  }
  return value;
}

/** The framing a run sends its memory in: the one given, else `production`. */
export function memoryFramingOf(config: { memoryFraming?: MemoryFraming }): MemoryFraming {
  return config.memoryFraming ?? 'production';
}

/** A JSON string literal as written: a quote, then characters and escapes, then a quote. */
const JSON_STRING = /"(?:[^"\\]|\\[\s\S])*"/g;
/** One recall block, from its opening tag to the first closing tag after it. */
const RECALL_BLOCK = /<memory_recall>[\s\S]*?<\/memory_recall>/g;

/** What {@link stripDatamark} sent: the body, and how many blocks and marks it rewrote. */
export interface StrippedRequest {
  body: string;
  blocks: number;
  marks: number;
}

/** The marks left inside the recall blocks of every string a JSON value holds, read as a parser reads them. */
function marksLeft(value: unknown): number {
  if (typeof value === 'string') {
    let left = 0;
    for (const [block] of value.matchAll(RECALL_BLOCK)) left += block.split('^').length - 1;
    return left;
  }
  if (Array.isArray(value)) return value.reduce((sum: number, entry) => sum + marksLeft(entry), 0);
  if (value !== null && typeof value === 'object') return Object.values(value).reduce((sum: number, entry) => sum + marksLeft(entry), 0);
  return 0;
}

/**
 * A request body as `--memory-framing strip-datamark` sends it: inside each `<memory_recall>` block, every `^` written
 * as a space; every other byte as it came. The rewrite works on the body's own bytes, one JSON string literal at a time,
 * so a block is read within the message text that holds it (the system line names the opening tag and no block starts
 * there), a mark takes one byte and a space one, and nothing is parsed and written again. A caret the text held before
 * it was marked reads as a space too: the marked text cannot tell the two apart.
 *
 * A request whose block is in it once the JSON is read, but whose bytes write the block otherwise (a serializer that
 * escapes `<`), would go out with its marks: it is refused, with nothing sent. A body that is not JSON is sent as it
 * came.
 */
export function stripDatamark(body: string): StrippedRequest {
  let blocks = 0;
  let marks = 0;
  const rewritten = body.replace(JSON_STRING, (literal) =>
    literal.includes('<memory_recall>')
      ? literal.replace(RECALL_BLOCK, (block) => {
          blocks += 1;
          return block.replace(/\^/g, () => {
            marks += 1;
            return ' ';
          });
        })
      : literal,
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(rewritten);
  } catch {
    return { body, blocks: 0, marks: 0 };
  }
  const left = marksLeft(parsed);
  if (left > 0) {
    throw new Error(
      `--memory-framing strip-datamark: ${left} mark(s) inside a <memory_recall> block could not be rewritten in the request's bytes; nothing was sent`,
    );
  }
  return { body: rewritten, blocks, marks };
}
