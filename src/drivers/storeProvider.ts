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
import { SetupFaultError } from '../core/setupFault.js';

/** How many traces a recall reads unless the run sets a limit (`--store-recall-limit`): the souled provider's `RECALL_LIMIT`. */
export const STORE_RECALL_LIMIT = 8;

/** How the store memory provider recalls traces (`--store-recall-mode`). */
export type StoreRecallMode = 'keyword' | 'dense';

export const STORE_RECALL_MODES: readonly StoreRecallMode[] = ['keyword', 'dense'];

/** `--store-recall-mode <mode>`. */
export function parseStoreRecallMode(value: string): StoreRecallMode {
  if (!(STORE_RECALL_MODES as readonly string[]).includes(value)) {
    throw new Error(`--store-recall-mode must be 'keyword' | 'dense', got '${value}'`);
  }
  return value as StoreRecallMode;
}

/** Computes a dense vector embedding for one piece of text. */
export type DenseEmbedder = (text: string) => Promise<number[]>;

/** Cosine similarity between two equal-length vectors; returns 0 if either vector has zero norm or is empty. */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length) {
    throw new Error(`cosineSimilarity: vector dimension mismatch (${a.length} vs ${b.length})`);
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const av = a[i]!;
    const bv = b[i]!;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

const DEFAULT_EMBED_TIMEOUT_MS = 30_000;
const DEFAULT_EMBED_MAX_RETRIES = 2;
const DEFAULT_EMBED_RETRY_BASE_MS = 250;

/** Usage reported (or estimated when omitted by an endpoint) for one dense embedding request. */
export interface DenseEmbedUsage {
  tokensIn: number;
  estimated: boolean;
}

/**
 * Creates a {@link DenseEmbedder} backed by OpenAI's `/embeddings` endpoint at `baseUrl` under `apiKey`.
 * Sends directly to the real upstream (not the chat-only replay proxy), matching `gmiDriver` / `souledDriver`.
 * Refuses redirects, enforces a finite deadline through response-body consumption, retries transient 429/5xx
 * responses within the deadline, classifies auth/quota refusals as {@link SetupFaultError}, enforces consistent
 * vector dimensions, and reports per-request token usage.
 */
export function createOpenAiEmbedder(options: {
  model: string;
  apiKey: string;
  baseUrl: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  onSetupFault?: (fault: SetupFaultError) => void;
  onUsage?: (usage: DenseEmbedUsage) => void;
}): DenseEmbedder {
  const url = `${options.baseUrl.replace(/\/+$/, '')}/embeddings`;
  const timeoutMs = options.timeoutMs ?? DEFAULT_EMBED_TIMEOUT_MS;
  const maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_EMBED_MAX_RETRIES);
  const retryBaseDelayMs = Math.max(0, options.retryBaseDelayMs ?? DEFAULT_EMBED_RETRY_BASE_MS);
  let expectedDimension: number | null = null;

  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  return async (text: string): Promise<number[]> => {
    const deadline = Date.now() + timeoutMs;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new Error(`dense store embedder timed out after ${timeoutMs}ms`);
      }
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, remainingMs);

      let res: Response;
      try {
        res = await fetch(url, {
          method: 'POST',
          redirect: 'error',
          signal: controller.signal,
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${options.apiKey}`,
          },
          body: JSON.stringify({ model: options.model, input: text }),
        });

        if (!res.ok) {
          let detail = `HTTP ${res.status}`;
          let code: string | null = null;
          try {
            const errBody = (await res.json()) as { error?: { message?: unknown; code?: unknown } };
            if (typeof errBody?.error?.code === 'string' && errBody.error.code.length > 0) {
              code = errBody.error.code;
            }
            if (typeof errBody?.error?.message === 'string' && errBody.error.message.length > 0) {
              detail = `${detail}: ${errBody.error.message}`;
            }
          } catch {
            // Ignore body parse errors on failed responses.
          }
          if (code === 'insufficient_quota') {
            const fault = new SetupFaultError(
              'the provider reports the organisation out of quota or credit (insufficient_quota)',
            );
            options.onSetupFault?.(fault);
            throw fault;
          }
          if (res.status === 401 || res.status === 403) {
            const fault = new SetupFaultError(`the provider refused the key (HTTP ${res.status})`);
            options.onSetupFault?.(fault);
            throw fault;
          }
          const retryable = res.status === 429 || (res.status >= 500 && res.status < 600);
          if (retryable && attempt < maxRetries) {
            const leftMs = deadline - Date.now();
            if (leftMs > 0) {
              const delay = Math.min(retryBaseDelayMs * 2 ** attempt, leftMs);
              clearTimeout(timer);
              if (delay > 0) await sleep(delay);
              continue;
            }
          }
          throw new Error(`dense store embedder failed (${detail})`);
        }

        const payload = (await res.json()) as {
          data?: Array<{ embedding?: unknown }>;
          usage?: { prompt_tokens?: unknown; total_tokens?: unknown };
        };
        const vector = payload?.data?.[0]?.embedding;
        if (
          !Array.isArray(vector) ||
          vector.length === 0 ||
          !vector.every((n) => typeof n === 'number' && Number.isFinite(n))
        ) {
          throw new Error('dense store embedder returned an invalid embedding vector');
        }
        if (expectedDimension === null) {
          expectedDimension = vector.length;
        } else if (vector.length !== expectedDimension) {
          throw new Error(
            `dense store embedder returned inconsistent vector dimension (expected ${expectedDimension}, got ${vector.length})`,
          );
        }
        const reportedTokens = payload?.usage?.prompt_tokens ?? payload?.usage?.total_tokens;
        if (typeof reportedTokens === 'number' && Number.isSafeInteger(reportedTokens) && reportedTokens >= 0) {
          options.onUsage?.({ tokensIn: reportedTokens, estimated: false });
        } else {
          const estimatedTokens = text.length > 0 ? Math.max(1, Math.ceil(text.length / CHARS_PER_TOKEN)) : 0;
          options.onUsage?.({ tokensIn: estimatedTokens, estimated: true });
        }
        return vector as number[];
      } catch (err: unknown) {
        if (timedOut || controller.signal.aborted) {
          throw new Error(`dense store embedder timed out after ${timeoutMs}ms`);
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }
    throw new Error(`dense store embedder failed after ${maxRetries + 1} attempts`);
  };
}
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
  options: {
    scopeId: string;
    recalls: StoreRecall[];
    now?: () => number;
    calls?: { count: number };
    recallLimit?: number;
    dense?: { embed: DenseEmbedder };
  },
): AgentMemoryProvider {
  const now = options.now ?? Date.now;
  const limit = options.recallLimit ?? STORE_RECALL_LIMIT;
  const calls = options.calls ?? { count: 0 };
  const denseEntries: Array<{ trace: StoreTrace; speaker?: 'user' | 'assistant'; embedding: number[] }> = [];
  let denseDimension: number | null = null;
  const checkDenseVector = (vec: number[]): number[] => {
    if (vec.length === 0) {
      throw new Error('dense store embedder returned an empty embedding vector');
    }
    if (denseDimension === null) {
      denseDimension = vec.length;
    } else if (vec.length !== denseDimension) {
      throw new Error(`dense store vector dimension mismatch (expected ${denseDimension}, got ${vec.length})`);
    }
    return vec;
  };
  return {
    observe: async (role, text, context) => {
      const at = context?.at;
      const embedding = options.dense ? checkDenseVector(await options.dense.embed(text)) : undefined;
      const trace = await memory.remember(text, {
        type: 'episodic',
        scope: 'conversation',
        scopeId: options.scopeId,
        metadata: { [SPEAKER_KEY]: role },
        ...(at !== undefined ? { createdAt: at } : {}),
      });
      if (embedding !== undefined) {
        const speaker = role === 'user' || role === 'assistant' ? role : undefined;
        denseEntries.push({
          trace: { id: trace.id, content: text, createdAt: at ?? now() },
          ...(speaker ? { speaker } : {}),
          embedding,
        });
      }
      return { role, outcome: 'written', traceId: trace.id };
    },
    getContext: async (text, opts) => {
      const call = calls.count;
      calls.count += 1;
      const turnAt = opts?.context?.at;
      const at = turnAt ?? now();
      let scored: Array<{ trace: StoreTrace; score?: number }>;
      let lines: Line[];
      if (options.dense) {
        if (denseEntries.length === 0) {
          scored = [];
          lines = [];
        } else {
          const queryEmbedding = checkDenseVector(await options.dense.embed(text));
          const ranked = denseEntries
            .map((entry) => ({
              entry,
              score: cosineSimilarity(queryEmbedding, entry.embedding),
            }))
            .sort((a, b) => b.score - a.score)
            .slice(0, limit);
          scored = ranked.map(({ entry, score }) => ({ trace: entry.trace, score }));
          lines = ranked.map(({ entry }) => {
            const when = formatMemoryAge(entry.trace.createdAt, at);
            return {
              prefix: entry.speaker ? `[${entry.speaker}, ${when}] ` : `[${when}] `,
              content: onOneLine(entry.trace.content),
              id: entry.trace.id,
              ...(entry.speaker ? { speaker: entry.speaker } : {}),
              when,
            };
          });
        }
      } else {
        const recalled = await memory.recall(text, {
          scope: 'conversation',
          scopeId: options.scopeId,
          limit,
          ...(turnAt !== undefined ? { at: turnAt } : {}),
        });
        const rank = (score: unknown): number => (typeof score === 'number' && Number.isFinite(score) ? score : 0);
        scored = [...recalled].sort((a, b) => rank(b.score) - rank(a.score));
        lines = await Promise.all(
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
      }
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
