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
 *
 * A reply that does not parse against the schema is sent once more; both attempts are booked, and an item whose second
 * reply does not parse is counted `ungraded`. Every attempt is booked to the seat's spend, a failed one too. Answers
 * are cached by model and prompt hash, so a resumed run, and a later run that grades the same item, pays nothing
 * twice. A response that names another model stops the seat.
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { CostTracker } from '../../core/CostTracker.js';
import { SetupFaultError } from '../../core/setupFault.js';
import { isDatedSnapshot } from '../../core/snapshots.js';
import { answerProblem, type AnswerSchema, type EmittedItem, type RubricId } from './judging.js';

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
  ungraded: boolean;
  /** Taken from the cache: no call was made this run. */
  cached: boolean;
  attempts: JudgeAttempt[];
}

/** What a seat's run wrote. */
export interface JudgeRun {
  version: typeof PERSONA_ANSWERS_VERSION;
  seat: JudgeSeat;
  answers: JudgeAnswer[];
  costs: { usd: number; attempts: number; calls: number; cachedItems: number };
  stopped: null | { reason: 'spend-stop' | 'model' | 'setup-fault'; message: string; before?: string };
}

/** Sends one prompt to a seat under a schema. Injected in tests; {@link seatCaller} builds the real one. */
export type SeatCall = (prompt: string, rubric: RubricId, schema: AnswerSchema) => Promise<SeatReply>;

/** The settings an OpenAI seat sends with a model: temperature 0 on gpt-4o, reasoning effort low otherwise. */
export function openaiSeatSettings(model: string): { temperature: 0 } | { reasoning_effort: 'low' } {
  return /^gpt-4o(-|$)/.test(model) ? { temperature: 0 } : { reasoning_effort: 'low' };
}

/** Whether a response's model is the seat's: the same id, or a dated snapshot of an undated one. */
export function sameJudgeModel(requested: string, returned: string | null): boolean {
  if (returned === null) return false;
  if (returned === requested) return true;
  return !isDatedSnapshot(requested) && returned.startsWith(`${requested}-`) && isDatedSnapshot(returned);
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
    return async (prompt, rubric, schema) => {
      const response = await fetch(`${base}/chat/completions`, {
        method: 'POST',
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
      return {
        text: body?.choices?.[0]?.message?.content ?? '',
        model: body?.model ?? null,
        promptTokens: body?.usage?.prompt_tokens ?? null,
        completionTokens: body?.usage?.completion_tokens ?? null,
      };
    };
  }
  const key = env.ANTHROPIC_API_KEY?.trim();
  if (!key) throw new SetupFaultError('--judge-provider anthropic: ANTHROPIC_API_KEY is not set');
  const baseUrl = env.ANTHROPIC_BASE_URL?.trim() || undefined;
  return async (prompt) => {
    const { generateText } = await import('@framers/agentos');
    const result = await generateText({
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
    const usage = result.usage as { promptTokens?: number; completionTokens?: number } | undefined;
    // The model the provider reported, else the one the run resolved: a fallback to another model is a model change.
    const returned = result.responseModel ?? result.model ?? null;
    return { text: result.text ?? '', model: returned, promptTokens: usage?.promptTokens ?? null, completionTokens: usage?.completionTokens ?? null };
  };
}

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

/** The cache file of an item's answer on a model: by the model and the prompt's hash. */
export function cacheFileOf(cacheDir: string, model: string, prompt: string): string {
  return path.join(cacheDir, `${sha256(`${model}\n${sha256(prompt)}`)}.json`);
}

/** What `judgeItems` is given beside the items. */
export interface JudgeOptions {
  seat: JudgeSeat;
  call: SeatCall;
  schemas: Record<RubricId, AnswerSchema>;
  costTracker: CostTracker;
  cacheDir: string;
  /** Stops before an item once the seat's booked cost this run reaches it, in USD. */
  spendStop?: number;
}

/**
 * Grades `items` on one seat. Each item: its cached answer when the cache holds one for this model and prompt; else a
 * call, and one more when the reply does not parse against the item's rubric schema, each attempt booked; the answer
 * is cached once it parses. A response naming another model, a refused key or an exhausted quota stops the seat,
 * every attempt so far booked.
 */
export async function judgeItems(items: readonly EmittedItem[], o: JudgeOptions): Promise<JudgeRun> {
  await fs.mkdir(o.cacheDir, { recursive: true });
  const run: JudgeRun = {
    version: PERSONA_ANSWERS_VERSION,
    seat: o.seat,
    answers: [],
    costs: { usd: 0, attempts: 0, calls: 0, cachedItems: 0 },
    stopped: null,
  };
  for (const item of items) {
    const schema = o.schemas[item.rubric];
    if (!schema) throw new Error(`item ${item.id}: no answer schema for rubric ${item.rubric}`);
    const cacheFile = cacheFileOf(o.cacheDir, o.seat.model, item.prompt);
    const cached = await fs
      .readFile(cacheFile, 'utf8')
      .then((raw) => JSON.parse(raw) as { answer: Record<string, unknown> })
      .catch(() => undefined);
    if (cached && answerProblem(cached.answer, schema) === null) {
      run.answers.push({ id: item.id, rubric: item.rubric, model: o.seat.model, answer: cached.answer, ungraded: false, cached: true, attempts: [] });
      run.costs.cachedItems += 1;
      continue;
    }
    if (o.spendStop !== undefined && run.costs.usd >= o.spendStop) {
      run.stopped = { reason: 'spend-stop', message: `the seat booked $${run.costs.usd.toFixed(4)}, at --spend-stop`, before: item.id };
      break;
    }
    const answer: JudgeAnswer = { id: item.id, rubric: item.rubric, model: o.seat.model, answer: null, ungraded: true, cached: false, attempts: [] };
    run.answers.push(answer);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      run.costs.calls += 1;
      let reply: SeatReply;
      try {
        reply = await o.call(item.prompt, item.rubric, schema);
      } catch (error) {
        const usage = (error as { usage?: { prompt_tokens?: number; completion_tokens?: number } }).usage;
        const usd =
          usage?.prompt_tokens !== undefined
            ? o.costTracker.record({ category: 'judge', model: o.seat.model, tokensIn: usage.prompt_tokens, tokensOut: usage.completion_tokens ?? 0, tag: `${item.id}:${attempt + 1}` })
            : 0;
        answer.attempts.push({ ok: false, parsed: false, promptTokens: usage?.prompt_tokens ?? null, completionTokens: usage?.completion_tokens ?? null, usd, error: error instanceof Error ? error.message : String(error) });
        run.costs.attempts += 1;
        run.costs.usd += usd;
        if (error instanceof SetupFaultError) {
          run.stopped = { reason: 'setup-fault', message: error.message, before: item.id };
          return run;
        }
        continue;
      }
      const usd =
        reply.promptTokens !== null
          ? o.costTracker.record({ category: 'judge', model: o.seat.model, tokensIn: reply.promptTokens, tokensOut: reply.completionTokens ?? 0, tag: `${item.id}:${attempt + 1}` })
          : 0;
      const parsed = parseAnswerText(reply.text);
      const problem = parsed === undefined ? 'the reply holds no JSON object' : answerProblem(parsed, schema);
      answer.attempts.push({ ok: true, parsed: problem === null, promptTokens: reply.promptTokens, completionTokens: reply.completionTokens, usd });
      run.costs.attempts += 1;
      run.costs.usd += usd;
      if (!sameJudgeModel(o.seat.model, reply.model)) {
        run.stopped = { reason: 'model', message: `the judge response names ${reply.model ?? 'no model'}; the seat is ${o.seat.model}`, before: item.id };
        return run;
      }
      if (problem === null) {
        answer.answer = parsed as Record<string, unknown>;
        answer.ungraded = false;
        await fs.writeFile(cacheFile, `${JSON.stringify({ model: o.seat.model, rubric: item.rubric, answer: answer.answer })}\n`, 'utf8');
        break;
      }
    }
  }
  return run;
}
