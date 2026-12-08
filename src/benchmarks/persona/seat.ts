/**
 * @file seat.ts
 * @description `persona judge`: one judge seat grades every line of `items.jsonl` on one named model, one call an
 * item, and writes its answers. It reads `items.jsonl` and `schemas.json` and never `sealed.json`, so it cannot learn
 * which arm wrote a reply.
 *
 * - **OpenAI** (`--judge-provider openai`): Chat Completions with the rubric's answer schema as a strict
 *   `json_schema` response format; `temperature: 0` on a `gpt-4o` model, `reasoning_effort: 'low'` on any other.
 * - **Anthropic** (`--judge-provider anthropic`): through AgentOS's provider path (`generateText`), thinking off in the
 *   model's own off shape (`between_tools` on Sonnet 5.5), effort `low`, and no temperature, which the model refuses.
 *   Its request carries no schema, so a boolean field of its answer (the persona-violation `flag`) is read from `0` or
 *   `1` as well as from `false` or `true`.
 *
 * A reply that does not parse against the schema is sent once more; both attempts are booked, and an item whose second
 * reply does not parse is counted `ungraded`. Every attempt is booked to the seat's spend, a failed one too. Answers
 * are cached by model and prompt hash, so a resumed run, and a later run that grades the same item, pays nothing
 * twice. A response that names another model stops the seat.
 */
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { CostTracker } from '../../core/CostTracker.js';
import { SetupFaultError } from '../../core/setupFault.js';
import { isDatedSnapshot } from '../../core/snapshots.js';
import { gmiUpstreamProblem } from '../../drivers/upstream.js';
import { answerProblem, readNumericBooleans, type AnswerSchema, type EmittedItem, type RubricId } from './judging.js';

export const PERSONA_ANSWERS_VERSION = 'persona-answers/1';

/** A judge seat: its provider and the model it grades on. */
export interface JudgeSeat {
  provider: 'openai' | 'anthropic';
  model: string;
}

/** One call to a seat: what it answered and what it used. */
export interface SeatReply {
  text: string;
  model: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
}

/** One attempt, as booked. */
export interface JudgeAttempt {
  /**
   * The paid call: its cache key, the item that paid for it and the try. Items that share a prompt share the cached
   * grade and so this id, which lets a report count the call once.
   */
  id?: string;
  ok: boolean;
  parsed: boolean;
  promptTokens: number | null;
  completionTokens: number | null;
  usd: number;
  error?: string;
}

/** One item's answer from a seat. */
export interface JudgeAnswer {
  id: string;
  rubric: RubricId;
  model: string;
  /** The parsed answer; null when the item is ungraded. */
  answer: Record<string, unknown> | null;
  /** The model the graded response named (the seat's model as it resolved); a cached grade's from the cache. */
  returnedModel?: string | null;
  ungraded: boolean;
  /** Taken from the cache: no call was made this run, and `attempts` are the ones that paid for it then. */
  cached: boolean;
  attempts: JudgeAttempt[];
}

/** What a seat's run wrote. */
export interface JudgeRun {
  version: typeof PERSONA_ANSWERS_VERSION;
  seat: JudgeSeat;
  /** The digest of the emitted set the seat graded (`sealed.json`'s `setSha256`); the report refuses another. */
  setSha256: string;
  answers: JudgeAnswer[];
  /** This invocation's spend: a cached answer's earlier attempts are in its `attempts`, never counted here again. */
  costs: { usd: number; attempts: number; calls: number; cachedItems: number };
  /**
   * Why the seat stopped before its last item: `spend-stop`, a response naming another `model`, a `setup-fault`, or a
   * `cache` write that failed after a grade was paid for (that grade is kept in `answers`; nothing more is sent).
   */
  stopped: null | { reason: 'spend-stop' | 'model' | 'setup-fault' | 'cache'; message: string; before?: string };
}

/** Sends one prompt to a seat under a schema. Injected in tests; {@link seatCaller} builds the real one. */
export type SeatCall = (prompt: string, rubric: RubricId, schema: AnswerSchema) => Promise<SeatReply>;

/** The settings an OpenAI seat sends with a model: temperature 0 on gpt-4o, reasoning effort low otherwise. */
export function openaiSeatSettings(model: string): { temperature: 0 } | { reasoning_effort: 'low' } {
  return /^gpt-4o(-|$)/.test(model) ? { temperature: 0 } : { reasoning_effort: 'low' };
}

/**
 * Whether a response's model is the seat's: the same id, or, for an undated id, a dated version of it: OpenAI's
 * `-YYYY-MM-DD` snapshot, or Anthropic's compact `-YYYYMMDD`.
 */
export function sameJudgeModel(requested: string, returned: string | null, provider: JudgeSeat['provider'] = 'openai'): boolean {
  if (returned === null) return false;
  if (returned === requested) return true;
  if (!returned.startsWith(`${requested}-`)) return false;
  const suffix = returned.slice(requested.length + 1);
  if (provider === 'anthropic') return /^\d{8}$/.test(suffix) && !/-\d{8}$/.test(requested);
  // The date alone: gpt-4o-mini-2024-07-18 is another model than gpt-4o, though it starts with it and is dated.
  return !isDatedSnapshot(requested) && /^\d{4}-\d{2}-\d{2}$/.test(suffix);
}

/** A usage count: a whole number of 0 or more, else null. */
const count = (value: unknown): number | null => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null);

/**
 * The endpoint a seat sends to, as its cache key reads it: `OPENAI_BASE_URL` (else api.openai.com) or
 * `ANTHROPIC_BASE_URL` (else api.anthropic.com), with no credentials, query or fragment.
 */
export function seatEndpoint(provider: JudgeSeat['provider'], env: NodeJS.ProcessEnv = process.env): string {
  const raw = (provider === 'openai' ? env.OPENAI_BASE_URL?.trim() || 'https://api.openai.com/v1' : env.ANTHROPIC_BASE_URL?.trim() || 'https://api.anthropic.com').replace(/\/+$/, '');
  try {
    const url = new URL(raw);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString().replace(/\/+$/, '');
  } catch {
    return raw;
  }
}

/** Why a seat's endpoint cannot take the key and the prompts: only the vendor's own host over https, or this machine. */
export function seatEndpointProblem(provider: JudgeSeat['provider'], baseUrl: string): string | null {
  if (provider === 'openai') return gmiUpstreamProblem(baseUrl, false);
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return `ANTHROPIC_BASE_URL '${baseUrl}' is not a URL`;
  }
  if (/[?#]/.test(baseUrl)) return `ANTHROPIC_BASE_URL must not carry a query or a fragment, got '${baseUrl}'`;
  const host = url.hostname.toLowerCase();
  if (host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]') return null;
  if (host !== 'api.anthropic.com') return `ANTHROPIC_BASE_URL points at ${host}: a judge seat sends only to api.anthropic.com or to a stub on this machine`;
  return url.protocol === 'https:' ? null : `ANTHROPIC_BASE_URL must reach api.anthropic.com over https, got '${baseUrl}'`;
}

/** The answer object a reply's text holds: the whole text as JSON, else its first `{...}` span; undefined if none. */
export function parseAnswerText(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start < 0 || end <= start) return undefined;
    try {
      return JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      return undefined;
    }
  }
}

/** The real call of a seat: OpenAI's Chat Completions, or Anthropic through AgentOS's `generateText`. */
export function seatCaller(seat: JudgeSeat, env: NodeJS.ProcessEnv = process.env): SeatCall {
  if (seat.provider === 'openai') {
    const key = env.OPENAI_API_KEY?.trim();
    if (!key) throw new SetupFaultError('--judge-provider openai: OPENAI_API_KEY is not set');
    const base = (env.OPENAI_BASE_URL?.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '');
    // The key and the blind prompts go only to OpenAI over https, or to a stub on this machine.
    const endpoint = seatEndpointProblem('openai', base);
    if (endpoint) throw new SetupFaultError(`--judge-provider openai: ${endpoint}`);
    return async (prompt, rubric, schema) => {
      const response = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        // A redirect would re-send the blind prompt to wherever it points: the call fails instead.
        redirect: 'error',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model: seat.model,
          messages: [{ role: 'user', content: prompt }],
          response_format: { type: 'json_schema', json_schema: { name: rubric.replace(/[^A-Za-z0-9_-]/g, '_'), strict: true, schema } },
          ...openaiSeatSettings(seat.model),
        }),
      });
      const body = (await response.json().catch(() => null)) as {
        model?: string;
        choices?: Array<{ message?: { content?: string } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
        error?: { message?: string; code?: string };
      } | null;
      if (!response.ok) {
        const code = body?.error?.code ?? null;
        if (response.status === 401 || response.status === 403 || code === 'insufficient_quota') {
          throw new SetupFaultError(`the judge provider refused the call (HTTP ${response.status}${code ? `, ${code}` : ''})`);
        }
        throw Object.assign(new Error(`the judge call failed (HTTP ${response.status})`), {
          usage: body?.usage,
        });
      }
      const content: unknown = body?.choices?.[0]?.message?.content;
      const named: unknown = body?.model;
      return {
        text: typeof content === 'string' ? content : '',
        model: typeof named === 'string' ? named : null,
        promptTokens: count(body?.usage?.prompt_tokens),
        completionTokens: count(body?.usage?.completion_tokens),
      };
    };
  }
  const key = env.ANTHROPIC_API_KEY?.trim();
  if (!key) throw new SetupFaultError('--judge-provider anthropic: ANTHROPIC_API_KEY is not set');
  const baseUrl = env.ANTHROPIC_BASE_URL?.trim() || undefined;
  if (baseUrl) {
    const endpoint = seatEndpointProblem('anthropic', baseUrl);
    if (endpoint) throw new SetupFaultError(`--judge-provider anthropic: ${endpoint}`);
  }
  return async (prompt) => {
    const { generateText } = await import('@framers/agentos');
    let result: Awaited<ReturnType<typeof generateText>>;
    try {
      result = await generateText({
        provider: 'anthropic',
        model: seat.model,
        prompt,
        apiKey: key,
        ...(baseUrl ? { baseUrl } : {}),
        // Thinking off in the model's own off shape, effort low, no temperature; no fallback to another provider.
        thinking: false,
        effort: 'low',
        maxAttempts: 1,
        fallbackProviders: [],
      } as Parameters<typeof generateText>[0]);
    } catch (error: unknown) {
      // A refused key, a forbidden organisation or an exhausted credit stops the seat, as on OpenAI: every later item
      // would meet it. The provider's status may sit on the error or on what it wraps.
      let status: number | undefined;
      let kind = '';
      const messages: string[] = [];
      for (let e: unknown = error, depth = 0; e && depth < 4; e = (e as { cause?: unknown }).cause, depth += 1) {
        const x = e as { httpStatus?: unknown; status?: unknown; anthropicErrorType?: unknown; message?: unknown };
        status ??= typeof x.httpStatus === 'number' ? x.httpStatus : typeof x.status === 'number' ? x.status : undefined;
        if (!kind && typeof x.anthropicErrorType === 'string') kind = x.anthropicErrorType;
        if (typeof x.message === 'string') messages.push(x.message);
      }
      const refused =
        status === 401 || status === 403 || kind === 'authentication_error' || kind === 'permission_error' ||
        messages.some((m) => /credit balance is too low|invalid x-api-key|authentication_error/i.test(m));
      if (refused) throw new SetupFaultError(`the judge provider refused the call (${status !== undefined ? `HTTP ${status}` : kind || 'refused'})`);
      throw error;
    }
    const usage = result.usage as { promptTokens?: unknown; completionTokens?: unknown } | undefined;
    // The model the provider reported, else the one the run resolved: a fallback to another model is a model change.
    const returned: unknown = result.responseModel ?? result.model ?? null;
    const text: unknown = result.text;
    return {
      text: typeof text === 'string' ? text : '',
      model: typeof returned === 'string' ? returned : null,
      promptTokens: count(usage?.promptTokens),
      completionTokens: count(usage?.completionTokens),
    };
  };
}

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

/** The cache's version: part of every key, so a change to what a cached answer means never reads an older one. */
export const JUDGE_CACHE_VERSION = 'persona-judge-cache/1';

/**
 * The cache file of an item's answer: by the provider, the endpoint ({@link seatEndpoint}), the model, the rubric, its
 * answer schema, the request settings the seat sends and the prompt's hash. A grade is reused only for the same call,
 * so a stub's grade never answers for the vendor.
 */
export function cacheFileOf(cacheDir: string, seat: JudgeSeat, rubric: RubricId, schema: AnswerSchema, prompt: string, endpoint = ''): string {
  const settings = seat.provider === 'openai' ? openaiSeatSettings(seat.model) : { thinking: false, effort: 'low' };
  const key = JSON.stringify({ v: JUDGE_CACHE_VERSION, provider: seat.provider, endpoint, model: seat.model, rubric, schema, settings, prompt: sha256(prompt) });
  return path.join(cacheDir, `${sha256(key)}.json`);
}

/** What `judgeItems` is given beside the items. */
export interface JudgeOptions {
  seat: JudgeSeat;
  /** The digest of the emitted set (`emittedSetSha256` over the two files read). */
  setSha256: string;
  call: SeatCall;
  schemas: Record<RubricId, AnswerSchema>;
  costTracker: CostTracker;
  cacheDir: string;
  /** The endpoint the seat sends to ({@link seatEndpoint}): part of the cache key. The CLI always gives it. */
  endpoint?: string;
  /** Stops before an item once the seat's booked cost this run reaches it, in USD. */
  spendStop?: number;
}

/** The ledger of an item's paid attempts that no cached grade holds yet: beside its cache file. */
const ledgerFileOf = (cacheFile: string): string => `${cacheFile.slice(0, -'.json'.length)}.attempts.json`;

/**
 * Whether a seat's provider holds its replies to the answer schema: OpenAI's strict `json_schema` response format does;
 * an Anthropic seat's request carries no schema, so its answers are read with {@link readNumericBooleans}.
 */
export const seatEnforcesSchema = (provider: JudgeSeat['provider']): boolean => provider === 'openai';

/** Whether both usage counts are whole numbers of 0 or more: only then is an attempt priced. */
const priceable = (promptTokens: number | null, completionTokens: number | null): boolean => promptTokens !== null && completionTokens !== null;

/**
 * Grades `items` on one seat. Each item: its cached answer when the cache holds one for this model and prompt; else a
 * call, and one more when the reply does not parse against the item's rubric schema, each attempt booked; the answer
 * is cached once it parses. A response naming another model, a refused key or an exhausted quota stops the seat,
 * every attempt so far booked. An item that ends with no grade keeps its paid attempts in a ledger beside its cache
 * file, and a later run that grades it carries them in its answer, so an answers file never loses a paid call.
 */
export async function judgeItems(items: readonly EmittedItem[], o: JudgeOptions): Promise<JudgeRun> {
  await fs.mkdir(o.cacheDir, { recursive: true });
  const run: JudgeRun = {
    version: PERSONA_ANSWERS_VERSION,
    seat: o.seat,
    setSha256: o.setSha256,
    answers: [],
    costs: { usd: 0, attempts: 0, calls: 0, cachedItems: 0 },
    stopped: null,
  };
  // This invocation's own tag in every attempt id: a resumed call never takes an earlier call's id.
  const runTag = randomUUID().slice(0, 8);
  for (const item of items) {
    const schema = o.schemas[item.rubric];
    if (!schema) throw new Error(`item ${item.id}: no answer schema for rubric ${item.rubric}`);
    const cacheFile = cacheFileOf(o.cacheDir, o.seat, item.rubric, schema, item.prompt, o.endpoint ?? '');
    const cached = await fs
      .readFile(cacheFile, 'utf8')
      .then((raw) => JSON.parse(raw) as { answer: Record<string, unknown>; returnedModel?: string | null; attempts?: JudgeAttempt[] })
      .catch(() => undefined);
    if (cached && answerProblem(cached.answer, schema) === null) {
      // The attempts that paid for the answer come with it, so a resumed run's answers still say what grading cost.
      run.answers.push({
        id: item.id,
        rubric: item.rubric,
        model: o.seat.model,
        answer: cached.answer,
        returnedModel: cached.returnedModel ?? null,
        ungraded: false,
        cached: true,
        attempts: cached.attempts ?? [],
      });
      run.costs.cachedItems += 1;
      continue;
    }
    if (o.spendStop !== undefined && run.costs.usd >= o.spendStop) {
      run.stopped = { reason: 'spend-stop', message: `the seat booked $${run.costs.usd.toFixed(4)}, at --spend-stop`, before: item.id };
      break;
    }
    // Paid attempts of earlier runs that ended with no grade for this item: they open its answer and cost nothing now.
    const ledgerFile = ledgerFileOf(cacheFile);
    const earlier = await fs
      .readFile(ledgerFile, 'utf8')
      .then((raw) => (JSON.parse(raw) as { attempts?: JudgeAttempt[] }).attempts ?? [])
      .catch(() => [] as JudgeAttempt[]);
    const answer: JudgeAnswer = { id: item.id, rubric: item.rubric, model: o.seat.model, answer: null, ungraded: true, cached: false, attempts: [...earlier] };
    const keepLedger = async (): Promise<void> => {
      if (answer.attempts.length === earlier.length) return;
      await fs.writeFile(ledgerFile, `${JSON.stringify({ v: JUDGE_CACHE_VERSION, attempts: answer.attempts })}\n`, 'utf8').catch(() => undefined);
    };
    const callKey = path.basename(cacheFile, '.json').slice(0, 16);
    run.answers.push(answer);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      run.costs.calls += 1;
      const id = `${callKey}:${item.id}:${runTag}:${attempt + 1}`;
      let reply: SeatReply;
      try {
        reply = await o.call(item.prompt, item.rubric, schema);
      } catch (error) {
        // A failed call's usage is read as a successful one's: priced only when both counts are whole numbers of 0
        // or more, and booked unpriced otherwise.
        const usage = (error as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } }).usage;
        const promptTokens = count(usage?.prompt_tokens);
        const completionTokens = count(usage?.completion_tokens);
        const usd = priceable(promptTokens, completionTokens)
          ? o.costTracker.record({ category: 'judge', model: o.seat.model, tokensIn: promptTokens!, tokensOut: completionTokens!, tag: `${item.id}:${attempt + 1}` })
          : 0;
        answer.attempts.push({ id, ok: false, parsed: false, promptTokens, completionTokens, usd, error: error instanceof Error ? error.message : String(error) });
        run.costs.attempts += 1;
        run.costs.usd += usd;
        if (error instanceof SetupFaultError) {
          run.stopped = { reason: 'setup-fault', message: error.message, before: item.id };
          await keepLedger();
          return run;
        }
        continue;
      }
      // What the provider sent, checked at the boundary: content that is not text is an answer that does not parse,
      // and a model that is not a string names no model.
      const text = typeof reply.text === 'string' ? reply.text : '';
      const returned = typeof reply.model === 'string' ? reply.model : null;
      const promptTokens = count(reply.promptTokens);
      const completionTokens = count(reply.completionTokens);
      const usd = priceable(promptTokens, completionTokens)
        ? o.costTracker.record({ category: 'judge', model: o.seat.model, tokensIn: promptTokens!, tokensOut: completionTokens!, tag: `${item.id}:${attempt + 1}` })
        : 0;
      const raw = parseAnswerText(text);
      const parsed = raw === undefined || seatEnforcesSchema(o.seat.provider) ? raw : readNumericBooleans(raw, schema);
      const problem = parsed === undefined ? 'the reply holds no JSON object' : answerProblem(parsed, schema);
      answer.attempts.push({ id, ok: true, parsed: problem === null, promptTokens, completionTokens, usd });
      run.costs.attempts += 1;
      run.costs.usd += usd;
      if (!sameJudgeModel(o.seat.model, returned, o.seat.provider)) {
        run.stopped = { reason: 'model', message: `the judge response names ${returned ?? 'no model'}; the seat is ${o.seat.model}`, before: item.id };
        await keepLedger();
        return run;
      }
      if (problem === null) {
        answer.answer = parsed as Record<string, unknown>;
        answer.returnedModel = returned;
        answer.ungraded = false;
        try {
          await fs.writeFile(
            cacheFile,
            `${JSON.stringify({ v: JUDGE_CACHE_VERSION, seat: o.seat, returnedModel: returned, rubric: item.rubric, answer: answer.answer, attempts: answer.attempts })}\n`,
            'utf8',
          );
        } catch (error) {
          // The grade is paid for and kept; a seat that cannot cache would pay for its later grades again on a resume.
          const why = (error as { code?: unknown }).code ?? (error instanceof Error ? error.message : String(error));
          run.stopped = { reason: 'cache', message: `the answer cache could not be written (${String(why)}); the grades so far are kept` };
          return run;
        }
        // The cached grade holds every attempt now, so the item's ledger goes.
        await fs.unlink(ledgerFile).catch(() => undefined);
        break;
      }
    }
    if (answer.ungraded) await keepLedger();
  }
  return run;
}
