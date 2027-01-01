/**
 * @file createReader.ts
 * @description Factory returning an {@link IReader} for a given
 * {@link ReaderModel}. Uses a lightweight HTTP implementation rather
 * than pulling the vendor SDKs, so `@framers/agentos-bench` stays
 * install-free unless the caller actually runs an external benchmark.
 *
 * Provider routing is by model-id prefix:
 *
 *   - `gpt-*`     → OpenAI (chat completions)
 *   - `claude-*`  → Anthropic (messages API)
 *   - `gemini-*`  → Google AI Studio (generateContent)
 *
 * Env vars expected at runtime:
 *   - `OPENAI_API_KEY`     for `gpt-*` models
 *   - `ANTHROPIC_API_KEY`  for `claude-*` models
 *   - `GEMINI_API_KEY`     for `gemini-*` models
 *
 * The bench is provider-agnostic at every LLM role (reader, classifier,
 * observer, reflector, judge). Single-provider OpenAI remains the
 * recommended baseline for reproducibility; cross-provider configurations
 * (e.g. `gemini-2.5-flash` observer to reproduce Mastra's published
 * stack) are supported by the same factory contract.
 *
 * If a key is missing, the factory throws with a clear message. Unit
 * tests should inject a {@link MockReader} directly instead of calling
 * this factory.
 *
 * @module agentos-bench/readers/createReader
 */

import type { ReaderModel } from '../core/IBenchmark.js';
import { checkReturnedSnapshot, pinnedSnapshot, unreportedModel } from '../core/snapshots.js';
import { ProviderHttpError, setupFaultOf } from '../core/setupFault.js';
import type { IReader, ReaderRequest, ReaderResponse } from './IReader.js';

/**
 * Per-request HTTP timeout in milliseconds for the bench's bare-fetch
 * reader adapters. A hung TCP socket / unresponsive provider would
 * otherwise deadlock long-running ingest pipelines indefinitely —
 * Stage E was repeatedly observed hanging at 0% CPU for hours with
 * established-but-idle sockets to OpenAI before this default landed.
 *
 * Override per-call via {@link ReaderRequest.timeoutMs} (not yet wired)
 * or globally by setting `AGENTOS_BENCH_READER_TIMEOUT_MS` in the env.
 * Defaults to 120 s so single slow gpt-4o calls (long contexts +
 * reasoning) still complete; misbehaving connections fail fast.
 */
const DEFAULT_READER_TIMEOUT_MS = (() => {
  const fromEnv = Number(process.env.AGENTOS_BENCH_READER_TIMEOUT_MS);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : 120_000;
})();

/**
 * Wrap a fetch with an AbortController-backed timeout. On timeout,
 * throws a clear error pointing at the URL + elapsed budget so the
 * bench can attribute the failure to the right provider in case
 * logs.
 */
async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number = DEFAULT_READER_TIMEOUT_MS
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`agentos-bench reader: request to ${url} timed out after ${timeoutMs}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Construct a reader for `model`. Chooses between OpenAI, Anthropic,
 * and Google AI Studio based on the model-id prefix. Throws with a
 * specific error message when the matching API key is not set.
 */
export function createReader(model: ReaderModel): IReader {
  if (model.startsWith('gpt-')) {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      throw new Error(`agentos-bench: OPENAI_API_KEY not set, required for reader '${model}'.`);
    }
    return new OpenAIHttpReader(model, apiKey);
  }
  if (model.startsWith('claude-')) {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      throw new Error(`agentos-bench: ANTHROPIC_API_KEY not set, required for reader '${model}'.`);
    }
    return new AnthropicHttpReader(model, apiKey);
  }
  if (model.startsWith('gemini-')) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error(`agentos-bench: GEMINI_API_KEY not set, required for reader '${model}'.`);
    }
    return new GeminiHttpReader(model, apiKey);
  }
  throw new Error(`agentos-bench: no reader configured for model '${model}'.`);
}

// ---------------------------------------------------------------------------
// OpenAI (Chat Completions API)
// ---------------------------------------------------------------------------

/**
 * Lowest reasoning effort each family accepts on Chat Completions.
 * `gpt-6-luna` takes `none`, which bills no reasoning tokens. The other GPT-6
 * models refuse `none` and `minimal`, so `low` is their floor. The GPT-5
 * family keeps `minimal`.
 */
function reasoningEffortFor(model: string): 'none' | 'low' | 'minimal' {
  if (/^gpt-6-luna/.test(model)) return 'none';
  if (/^gpt-6/.test(model)) return 'low';
  return 'minimal';
}

/** Where {@link OpenAIHttpReader} sends unless its caller names another base URL. */
const OPENAI_API_BASE_URL = 'https://api.openai.com/v1';

/** Options of an {@link OpenAIHttpReader} beyond its model and key. */
export interface OpenAIHttpReaderOptions {
  /**
   * The API's base URL, ending in `/v1`. Default `https://api.openai.com/v1`. Named only by code that builds the
   * reader itself (a test's stub); {@link createReader} never reads it from the environment.
   */
  baseUrl?: string;
  /**
   * The snapshot every response must name. Default: the model, when it is a dated snapshot
   * (`gpt-4o-2024-08-06`); none for an alias.
   */
  pinnedSnapshot?: string;
  /**
   * Maximum retries on transient HTTP 429 (`rate_limit_exceeded`, excluding `insufficient_quota` setup faults) or
   * 500/502/503/504 errors. Defaults to `0` when a custom `baseUrl` stub is provided and `6` against live OpenAI.
   */
  maxRetries?: number;
}

/**
 * Minimal OpenAI chat-completions client. Uses global `fetch`
 * (Node 18+). Non-streaming; benchmarks don't need token streaming.
 *
 * The model a response names is the one recorded (`unreported:<requested id>`
 * when it names none), never the requested id in its place. A reader of a dated snapshot
 * refuses a response that names none or another one with a
 * {@link SetupFaultError}: the run stops before that answer is graded.
 */
export class OpenAIHttpReader implements IReader {
  readonly model: string;
  readonly baseUrl: string;
  private readonly pinned: string | undefined;
  private readonly maxRetries: number;

  constructor(
    model: string,
    private readonly apiKey: string,
    options: OpenAIHttpReaderOptions = {}
  ) {
    this.model = model;
    this.baseUrl = (options.baseUrl ?? OPENAI_API_BASE_URL).replace(/\/+$/, '');
    this.pinned = pinnedSnapshot(model, options.pinnedSnapshot);
    this.maxRetries = options.maxRetries ?? (options.baseUrl ? 0 : 6);
  }

  async invoke(req: ReaderRequest): Promise<ReaderResponse> {
    const start = Date.now();
    const messages: Array<{ role: string; content: string }> = [];
    if (req.system) messages.push({ role: 'system', content: req.system });
    messages.push({ role: 'user', content: req.user });

    // The GPT-5 and GPT-6 families reject `max_tokens`: they require
    // `max_completion_tokens` and refuse non-default temperatures. The older
    // chat-completions path keeps using `max_tokens` for GPT-4o and GPT-4.1.
    const isReasoningFamily = /^gpt-[56]/.test(this.model);
    const requestBody: Record<string, unknown> = {
      model: this.model,
      messages,
    };
    if (isReasoningFamily) {
      // These models use `max_completion_tokens` AND consume some of that
      // budget on internal reasoning tokens before producing visible
      // output. A 256-token budget often gets fully spent on reasoning,
      // leaving empty `message.content`. Scale up so there's room for
      // both, and ask for the lowest reasoning the model accepts.
      // gpt-6-luna at effort none spends nothing on reasoning, so it keeps
      // the caller's cap (a 16-token classifier call stays at 16).
      const effort = reasoningEffortFor(this.model);
      requestBody.max_completion_tokens =
        effort === 'none' ? req.maxTokens ?? 512 : Math.max(req.maxTokens ?? 512, 2048);
      requestBody.reasoning_effort = effort;
      // They accept only temperature=1 (the default). Omit to avoid 400.
    } else {
      // GPT-4-class models (gpt-4o, gpt-4o-mini, etc.) cap completion
      // tokens at 16384 — the API rejects requests with max_tokens
      // exceeding that ceiling. Clamp defensively at 16000 so callers
      // who pass the OM_DEFAULTS observer/reflector budget (100_000,
      // sized for Gemini) don't hit silent API failures.
      const GPT4O_MAX_COMPLETION_TOKENS = 16000;
      requestBody.max_tokens = Math.min(req.maxTokens ?? 512, GPT4O_MAX_COMPLETION_TOKENS);
      requestBody.temperature = req.temperature ?? 0;
    }

    let resp: Response;
    let attempt = 0;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      try {
        resp = await fetchWithTimeout(`${this.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify(requestBody),
        });
      } catch (netErr) {
        if (attempt >= this.maxRetries) throw netErr;
        const waitMs = Math.min(15_000, 500 * Math.pow(1.8, attempt) + Math.floor(Math.random() * 250));
        attempt += 1;
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        continue;
      }

      if (resp.ok) break;
      const httpErr = await ProviderHttpError.of('OpenAI', resp);
      const isRetryableHttp =
        setupFaultOf(httpErr) === null &&
        (httpErr.status === 429 ||
          httpErr.status === 500 ||
          httpErr.status === 502 ||
          httpErr.status === 503 ||
          httpErr.status === 504);
      if (attempt >= this.maxRetries || !isRetryableHttp) {
        throw httpErr;
      }
      const retryAfterRaw = resp.headers.get('retry-after')?.trim() ?? '';
      let headerMs = 0;
      if (retryAfterRaw) {
        const retryAfterSec = Number(retryAfterRaw);
        if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
          headerMs = Math.ceil(retryAfterSec * 1000);
        } else {
          const retryAtMs = Date.parse(retryAfterRaw);
          if (Number.isFinite(retryAtMs)) {
            headerMs = Math.max(0, Math.ceil(retryAtMs - Date.now()));
          }
        }
      }
      const jitterMs = Math.floor(Math.random() * 300);
      const cappedBackoffMs = Math.min(15_000, Math.round(500 * Math.pow(1.8, attempt)) + jitterMs);
      const waitMs = headerMs > 0 ? Math.max(headerMs + jitterMs, cappedBackoffMs) : cappedBackoffMs;
      attempt += 1;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }

    const responseBody = (await resp.json()) as {
      choices: Array<{ message: { content: string | null } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
      model?: string;
    };

    const returned = typeof responseBody.model === 'string' && responseBody.model ? responseBody.model : undefined;
    checkReturnedSnapshot(this.pinned, returned, 'OpenAI');

    return {
      text: (responseBody.choices[0]?.message.content ?? '').trimEnd(),
      tokensIn: responseBody.usage?.prompt_tokens ?? 0,
      tokensOut: responseBody.usage?.completion_tokens ?? 0,
      model: returned ?? unreportedModel(this.model),
      latencyMs: Date.now() - start,
    };
  }
}

// ---------------------------------------------------------------------------
// Anthropic (Messages API)
// ---------------------------------------------------------------------------

/**
 * Minimal Anthropic messages client. Uses the public REST surface so we
 * don't pull in the full SDK; benchmarks only need a single endpoint.
 */
export class AnthropicHttpReader implements IReader {
  readonly model: string;

  constructor(
    model: string,
    private readonly apiKey: string
  ) {
    this.model = model;
  }

  async invoke(req: ReaderRequest): Promise<ReaderResponse> {
    const start = Date.now();

    const resp = await fetchWithTimeout('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': this.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: req.maxTokens ?? 512,
        ...(/^claude-(?:haiku|sonnet|opus)-5-5(?:$|-)/.test(this.model)
          ? { output_config: { effort: 'low' } }
          : { temperature: req.temperature ?? 0 }),
        system: req.system,
        messages: [{ role: 'user', content: req.user }],
      }),
    });

    if (!resp.ok) {
      throw await ProviderHttpError.of('Anthropic', resp);
    }

    const body = (await resp.json()) as {
      content: Array<{ type: string; text?: string }>;
      stop_reason?: string;
      usage?: { input_tokens?: number; output_tokens?: number };
      model?: string;
    };

    if (body.stop_reason === 'refusal') {
      throw new Error(`Anthropic refused the request for reader '${this.model}'.`);
    }

    const text = body.content
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text!)
      .join('')
      .trimEnd();

    return {
      text,
      tokensIn: body.usage?.input_tokens ?? 0,
      tokensOut: body.usage?.output_tokens ?? 0,
      model: body.model ?? this.model,
      latencyMs: Date.now() - start,
    };
  }
}

// ---------------------------------------------------------------------------
// Google AI Studio (generateContent API)
// ---------------------------------------------------------------------------

/**
 * Minimal Google AI Studio client for the Gemini family. Targets the
 * `v1beta/models/{model}:generateContent` REST endpoint so we don't pull
 * in `@google/generative-ai`. The Gemini request body diverges from the
 * OpenAI / Anthropic shape:
 *
 *   - User content goes in `contents[].parts[].text` with `role: "user"`
 *   - System prompt goes in `systemInstruction.parts[].text`
 *   - Generation params live under `generationConfig`
 *
 * Token accounting is reported via `usageMetadata.{promptTokenCount,
 * candidatesTokenCount}` which map cleanly onto our existing
 * `tokensIn`/`tokensOut` accounting.
 */
export class GeminiHttpReader implements IReader {
  readonly model: string;

  constructor(
    model: string,
    private readonly apiKey: string
  ) {
    this.model = model;
  }

  async invoke(req: ReaderRequest): Promise<ReaderResponse> {
    const start = Date.now();

    const body: Record<string, unknown> = {
      contents: [
        {
          role: 'user',
          parts: [{ text: req.user }],
        },
      ],
      generationConfig: {
        temperature: req.temperature ?? 0,
        maxOutputTokens: req.maxTokens ?? 512,
      },
    };

    if (req.system) {
      body.systemInstruction = {
        parts: [{ text: req.system }],
      };
    }

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      this.model
    )}:generateContent?key=${encodeURIComponent(this.apiKey)}`;

    const resp = await fetchWithTimeout(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (!resp.ok) {
      throw await ProviderHttpError.of('Gemini', resp);
    }

    const responseBody = (await resp.json()) as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string }> };
        finishReason?: string;
      }>;
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        totalTokenCount?: number;
      };
      modelVersion?: string;
    };

    const text = (responseBody.candidates?.[0]?.content?.parts ?? [])
      .map((p) => p.text ?? '')
      .join('')
      .trimEnd();

    return {
      text,
      tokensIn: responseBody.usageMetadata?.promptTokenCount ?? 0,
      tokensOut: responseBody.usageMetadata?.candidatesTokenCount ?? 0,
      model: responseBody.modelVersion ?? this.model,
      latencyMs: Date.now() - start,
    };
  }
}
