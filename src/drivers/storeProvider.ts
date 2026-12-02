/**
 * @file storeProvider.ts
 * @description The memory providers the agent driver hands `agent()` (`memoryProvider`):
 *
 * - {@link storeProvider}: a `Memory` store, filed and recalled as a souled agent's own provider does
 *   (`souledAgent.js` in `@framers/agentos` 0.21.7): each side of a turn is remembered as an episodic trace of the
 *   conversation's scope with its speaker in the metadata, at the time the turn names (`context.at`), and a turn
 *   recalls at most 8 traces of that scope at its time (`--store-recall-limit` sets another limit), each a line
 *   `[<speaker>, <age>] <text on one line>` with the age measured from that time, best first, while they fit the token
 *   budget. No soul, no wiki pages, no policy hook.
 *   It records every candidate a recall ranked, kept or cut, by trace id.
 * - {@link frozenProvider}: one fixed text as the whole recall (another run's memory block, replayed).
 * - {@link goldProvider}: a case's gold sessions, whole, one record each.
 */
import type { AgentMemoryProvider } from '@framers/agentos';
import type { BenchCase } from '../core/IBenchmark.js';

/** How many traces a recall reads unless the run sets a limit (`--store-recall-limit`): the souled provider's `RECALL_LIMIT`. */
export const STORE_RECALL_LIMIT = 8;
/** The hooks' default token budget (`DEFAULT_MEMORY_TOKEN_BUDGET`). */
const DEFAULT_TOKEN_BUDGET = 2000;
/** Characters a token is estimated at, as the library's `estimateTokens` counts them. */
const CHARS_PER_TOKEN = 4;
/** The metadata key the speaker of a trace is kept under (`SPEAKER_METADATA_KEY`). */
const SPEAKER_KEY = 'speaker';

/**
 * The `Memory` facade's calls the store provider makes. `remember` takes the trace's time as `createdAt` and `recall`
 * the time its accesses are recorded at as `at`, both in Unix milliseconds: options the facade keeps for a souled
 * agent's provider, which passes the time a turn names.
 */
export interface StoreMemory {
  remember(content: string, options: Record<string, unknown>): Promise<{ id: string }>;
  recall(query: string, options: Record<string, unknown>): Promise<Array<{ trace: StoreTrace; score?: number }>>;
  readTrace(id: string): Promise<{ metadata?: unknown } | undefined>;
}

interface StoreTrace {
  id: string;
  content: string;
  createdAt: number;
  tags?: string[];
}

/** One candidate a recall ranked: its trace id, rank (1 first), score, and whether its line went into the block. */
export interface StoreCandidate {
  traceId: string;
  rank: number;
  score: number | null;
  kept: boolean;
}

/** One `getContext` call's candidates, in the order the calls ran. */
export interface StoreRecall {
  candidates: StoreCandidate[];
  keptTokens: number;
}

/** What a recall answered, beside its record and out of the run file: the call's number, and each kept line's text. */
export interface StoreRecallDetail {
  call: number;
  lines: ReadonlyMap<string, string>;
}

const recallDetails = new WeakMap<StoreRecall, StoreRecallDetail>();

/** The call a recall answered and the text of each line it kept, by trace id; undefined for a record made elsewhere. */
export function storeRecallDetail(recall: StoreRecall): StoreRecallDetail | undefined {
  return recallDetails.get(recall);
}

const estimateTokens = (text: string): number => Math.ceil(text.length / CHARS_PER_TOKEN);

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** The last instant a `Date` holds (+275760-09-13), in epoch ms. */
const LATEST_DATE_MS = 8.64e15;

/**
 * A trace's age with its UTC calendar date beside it (`26 days ago, 2026-10-13`), as the library's memory block dates a
 * recalled trace (`formatMemoryAge` in `cognition/memory/core/prompt/MemoryFormatters.js`, 0.21.7). A trace a
 * minute or more after `now`, one filed at a time after the recall's own, reads ahead (`in 5m`, `in 3h`, `in 3d`,
 * `in 12 days`). Written out here: that module is reachable only through the package's wildcard export, which the test
 * runner's resolver does not serve.
 */
export function formatMemoryAge(timestampMs: number, now: number): string {
  const elapsed = now - timestampMs;
  if (elapsed <= -MINUTE_MS && timestampMs <= LATEST_DATE_MS) {
    const ahead = Math.floor(-elapsed / MINUTE_MS);
    let until: string;
    if (ahead < 60) until = `in ${ahead}m`;
    else if (Math.floor(ahead / 60) < 24) until = `in ${Math.floor(ahead / 60)}h`;
    else {
      const days = Math.floor(timestampMs / DAY_MS) - Math.floor(now / DAY_MS);
      until = days < 7 ? `in ${days}d` : `in ${days} days`;
    }
    return withDate(until, timestampMs);
  }
  const minutes = Math.floor(elapsed / MINUTE_MS);
  let age: string;
  if (minutes < 1) age = 'just now';
  else if (minutes < 60) age = `${minutes}m ago`;
  else if (Math.floor(minutes / 60) < 24) age = `${Math.floor(minutes / 60)}h ago`;
  else {
    const days = Math.floor(now / DAY_MS) - Math.floor(timestampMs / DAY_MS);
    age = days < 7 ? `${days}d ago` : `${days} days ago`;
  }
  return withDate(age, timestampMs);
}

/** `age` with the UTC calendar date of `timestampMs` beside it, or alone when the time has no date. */
function withDate(age: string, timestampMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return age;
  const date = new Date(timestampMs);
  return Number.isNaN(date.getTime()) ? age : `${age}, ${date.toISOString().slice(0, 10)}`;
}

/** A trace's stored metadata, parsed: an object, or `{}` for none or anything else (`parseTraceMetadata`). */
function parseTraceMetadata(raw: string): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** A trace's text on one line, as the souled provider writes it. */
function onOneLine(text: string): string {
  return text
    .split(/[\n\r\v\f\u0085\u2028\u2029]/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join(' ');
}

function codePointPrefix(text: string, maxUnits: number): string {
  const splitsPair = /[\uD800-\uDBFF]/.test(text.charAt(maxUnits - 1)) && /[\uDC00-\uDFFF]/.test(text.charAt(maxUnits));
  const end = splitsPair ? maxUnits - 1 : maxUnits;
  return end > 0 ? text.slice(0, end) : String.fromCodePoint(text.codePointAt(0) ?? 0);
}

interface Line {
  prefix: string;
  content: string;
  id: string;
  speaker?: 'user' | 'assistant';
  when: string;
}

/** The lines that fit `tokenBudget`, as the souled provider's `fitRecallLines` keeps them. */
function fitLines(lines: Line[], tokenBudget: number): Line[] {
  if (tokenBudget <= 0) return [];
  const budget = Number.isNaN(tokenBudget) ? DEFAULT_TOKEN_BUDGET : Math.floor(tokenBudget);
  const recalled = lines.filter((line) => line.content.length > 0);
  if (recalled.length === 0) return [];
  const kept: Line[] = [];
  let block = '';
  for (const line of recalled) {
    const text = `${line.prefix}${line.content}`;
    const next = block ? `${block}\n${text}` : text;
    if (estimateTokens(next) > budget) break;
    block = next;
    kept.push(line);
  }
  if (kept.length > 0) return kept;
  const first = recalled[0]!;
  const room = budget * CHARS_PER_TOKEN - first.prefix.length;
  const prefix = room >= 1 ? first.prefix : '';
  const maxChars = Math.max(1, room >= 1 ? room : budget * CHARS_PER_TOKEN);
  const head = codePointPrefix(first.content, maxChars);
  const whole = head.length >= first.content.length;
  const cut = whole || /\s/.test(first.content.charAt(maxChars)) ? head : head.replace(/\s+\S*$/, '');
  return [{ ...first, prefix, content: cut.trimEnd() || head }];
}

function speakerIn(metadata: unknown): 'user' | 'assistant' | undefined {
  const parsed = typeof metadata === 'string' ? parseTraceMetadata(metadata) : ((metadata ?? {}) as Record<string, unknown>);
  const speaker = parsed[SPEAKER_KEY];
  return speaker === 'user' || speaker === 'assistant' ? speaker : undefined;
}

/**
 * A memory provider over `memory`, under one conversation scope (`scopeId`). Each `observe` remembers one side of a
 * turn and resolves `{ role, outcome: 'written', traceId }`; each `getContext` recalls at most `recallLimit` traces
 * ({@link STORE_RECALL_LIMIT} unless given) and records its candidates in `recalls`. A turn that names its time (`context.at`, the `at` its `send` named) is filed at it, and
 * its recall is made at it, each line's age measured from it, as a souled agent's own provider does
 * (`dist/api/souledAgent.js`, 0.21.7). A turn that names none is filed at the time of the call, and its lines are
 * dated from `now`, which defaults to the wall clock at recall; the agent driver keeps the default, so a store row's
 * lines read as a souled agent's do. Each `getContext` call takes the next number of `calls` as it starts, so a recall
 * that completes is known by the call it answered ({@link storeRecallDetail}), and one that never completes records
 * nothing.
 */
export function storeProvider(
  memory: StoreMemory,
  options: { scopeId: string; recalls: StoreRecall[]; now?: () => number; calls?: { count: number }; recallLimit?: number },
): AgentMemoryProvider {
  const now = options.now ?? Date.now;
  const limit = options.recallLimit ?? STORE_RECALL_LIMIT;
  const calls = options.calls ?? { count: 0 };
  return {
    observe: async (role, text, context) => {
      const at = context?.at;
      const trace = await memory.remember(text, {
        type: 'episodic',
        scope: 'conversation',
        scopeId: options.scopeId,
        metadata: { [SPEAKER_KEY]: role },
        ...(at !== undefined ? { createdAt: at } : {}),
      });
      return { role, outcome: 'written', traceId: trace.id };
    },
    getContext: async (text, opts) => {
      const call = calls.count;
      calls.count += 1;
      const turnAt = opts?.context?.at;
      const recalled = await memory.recall(text, {
        scope: 'conversation',
        scopeId: options.scopeId,
        limit,
        ...(turnAt !== undefined ? { at: turnAt } : {}),
      });
      const rank = (score: unknown): number => (typeof score === 'number' && Number.isFinite(score) ? score : 0);
      const scored = [...recalled].sort((a, b) => rank(b.score) - rank(a.score));
      const at = turnAt ?? now();
      const lines: Line[] = await Promise.all(
        scored.map(async ({ trace }) => {
          const speaker = speakerIn((await memory.readTrace(trace.id))?.metadata);
          const when = formatMemoryAge(trace.createdAt, at);
          return {
            prefix: speaker ? `[${speaker}, ${when}] ` : `[${when}] `,
            content: onOneLine(trace.content),
            id: trace.id,
            ...(speaker ? { speaker } : {}),
            when,
          };
        }),
      );
      const kept = fitLines(lines, opts?.tokenBudget ?? DEFAULT_TOKEN_BUDGET);
      const keptIds = new Set(kept.map((line) => line.id));
      const recall: StoreRecall = {
        candidates: scored.map(({ trace, score }, i) => ({
          traceId: trace.id,
          rank: i + 1,
          score: typeof score === 'number' && Number.isFinite(score) ? score : null,
          kept: keptIds.has(trace.id),
        })),
        keptTokens: estimateTokens(kept.map((line) => `${line.prefix}${line.content}`).join('\n')),
      };
      recallDetails.set(recall, { call, lines: new Map(kept.map((line) => [line.id, line.content])) });
      options.recalls.push(recall);
      if (kept.length === 0) return null;
      return {
        contextText: kept.map((line) => `${line.prefix}${line.content}`).join('\n'),
        items: kept.map((line) => ({
          id: line.id,
          ...(line.prefix && line.speaker ? { speaker: line.speaker } : {}),
          ...(line.prefix ? { when: line.when } : {}),
          text: line.content,
        })),
      };
    },
  };
}

/** A provider whose every recall is `text`, whole: another run's memory block, replayed. Files nothing. */
export function frozenProvider(text: string): AgentMemoryProvider {
  return { getContext: async () => (text.length > 0 ? { contextText: text } : null) };
}

/**
 * A provider whose every recall is the case's gold sessions (`metadata.answerSessionIds`), whole, one record a
 * session, in haystack order: `(Conversation of <date>)` then each turn as `<role>: <text>`. Files nothing.
 */
export function goldProvider(c: BenchCase): AgentMemoryProvider {
  const text = goldText(c);
  return { getContext: async () => (text.length > 0 ? { contextText: text } : null) };
}

/** The case's gold sessions as {@link goldProvider} sends them; '' when it names none the haystack holds. */
export function goldText(c: BenchCase): string {
  return goldSessionBlocks(c)
    .map((block) => block.text)
    .join('\n\n');
}

/**
 * Each gold session of the case, in haystack order, as {@link goldText} writes it, with its session id and the index
 * of every turn its text holds (the delivered-evidence record names them by source).
 */
export function goldSessionBlocks(c: BenchCase): Array<{ sessionId: string; text: string; turns: number[] }> {
  const gold = new Set(((c.metadata?.answerSessionIds as string[] | undefined) ?? []).map(String));
  return c.haystack
    .filter((session) => gold.has(String(session.sessionId)))
    .map((session) => ({
      sessionId: String(session.sessionId),
      text: [
        ...(session.date ? [`(Conversation of ${session.date})`] : []),
        ...session.turns.map((turn) => `${turn.role}: ${turn.content}`),
      ].join('\n'),
      turns: session.turns.map((_turn, index) => index),
    }));
}
