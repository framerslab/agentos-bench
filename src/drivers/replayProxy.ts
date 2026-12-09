/**
 * @file replayProxy.ts
 * @description A local OpenAI-compatible endpoint for the GMI driver. Each case holds a script under
 * its own bearer key: while the case files its haystack, a chat request is answered with the scripted
 * assistant text and nothing leaves the process; once the script is set to forward, the request goes
 * to the real provider under the real key.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface ReplayScript {
  /** The text that answers the next chat request(s) until the next call. */
  reply(text: string): void;
  /** From now on every chat request of this script goes upstream. */
  forward(): void;
  /**
   * `replayed`: requests answered with a scripted text, one per `reply()`; `extra`: further requests made before the
   * next `reply()` (a component of the turn that calls the model again); `forwarded`: chat requests sent upstream;
   * `modelReads`: `GET /models` reads, which go upstream in either mode and carry nothing of a case.
   */
  counts(): { replayed: number; extra: number; forwarded: number; modelReads: number };
  /**
   * The `model` each answered forwarded chat request's response named (2xx only), in order: the snapshot that
   * answered, as the provider gave it, or null for an answer that named none.
   */
  models(): Array<string | null>;
  /**
   * The forwarded requests the provider refused in a way every later request would meet too: a 401 or 403, or
   * `insufficient_quota` (an organisation out of quota or credit). Status and error code only, never a body.
   */
  refusals(): Array<{ status: number; code: string | null }>;
  /**
   * With `keep`: each forwarded chat request's body as sent, parsed, and the model its response named, in order.
   * Empty otherwise. A kept body holds what the model saw: the memory block and the question.
   */
  kept(): Array<{ request: unknown; model: string | null }>;
  /**
   * Each forwarded chat request, in order: its body as sent, whether the provider answered it (2xx), and the text of
   * the reply. Kept whether or not `keep` was asked for and never written to the case's metadata: the
   * delivered-evidence record reads the request whose reply is the answer.
   */
  forwardedExchanges(): ForwardedExchange[];
  /** Releases the key. */
  done(): void;
}

/** The tokens a forwarded response says it used: its `usage`, from a JSON answer or an event stream's chunks. */
export interface ExchangeUsage {
  promptTokens: number;
  completionTokens: number;
}

/** One forwarded chat request and what came back. */
export interface ForwardedExchange {
  /** The request's body as sent (after the script's `rewrite`, when it has one). */
  body: string;
  /** Whether the provider answered it (a 2xx status). */
  ok: boolean;
  /** The provider's HTTP status; 0 when the request or its response was cut off before a status or a whole body. */
  status: number;
  /** Set when the connection failed or the response body was cut off: what the proxy's fetch reported. */
  transportError?: string;
  /**
   * What the response says it used, read from its `usage` (a stream's last chunk that carries one); null when it
   * carries none (a refused request, or a stream sent without usage). An attempt the agent retried after a failure is
   * recorded too, so a caller can book every attempt the provider answered, not only the one whose reply was the turn's.
   */
  usage: ExchangeUsage | null;
  /** The reply's text ({@link responseText}); null for a refused request or a reply with no text. */
  reply: string | null;
  /** A tool step can carry both calls and a text preamble. */
  calledTools?: true;
}

export interface ReplayProxy {
  /** Base URL, ending in `/v1`. */
  url: string;
  /**
   * A case's script under `key`; `keep` keeps each forwarded request's body (`kept()`). `rewrite` gives the body each
   * forwarded chat request is sent with (`--memory-framing strip-datamark`); every record of the request is of the
   * body as sent. A rewrite that throws sends nothing: the agent's call fails with its message (HTTP 502).
   */
  script(key: string, options?: { keep?: boolean; rewrite?: (body: string) => string }): ReplayScript;
  close(): Promise<void>;
}

interface State {
  mode: 'replay' | 'forward';
  text: string;
  sinceReply: number;
  replayed: number;
  extra: number;
  forwarded: number;
  modelReads: number;
  models: Array<string | null>;
  refusals: Array<{ status: number; code: string | null }>;
  keep: boolean;
  rewrite?: (body: string) => string;
  kept: Array<{ request: unknown; model: string | null }>;
  exchanges: ForwardedExchange[];
}

/** The error code of a provider's error body (`{ error: { code } }`), or null. */
function errorCode(body: Buffer): string | null {
  try {
    const code = (JSON.parse(body.toString('utf8')) as { error?: { code?: unknown } } | null)?.error?.code;
    return typeof code === 'string' ? code : null;
  } catch {
    return null;
  }
}

/** Records a forwarded response the provider refused for the key or the organisation, not for the request. */
function noteRefusal(state: State, status: number, body: Buffer): void {
  if (status < 400) return;
  const code = errorCode(body);
  if (status === 401 || status === 403 || code === 'insufficient_quota') state.refusals.push({ status, code });
}

/**
 * The `model` a chat completion names: the JSON body's, or the first an event stream's chunks carry. Null when it
 * names none or does not parse.
 */
export function responseModel(body: Buffer, contentType: string | null): string | null {
  const text = body.toString('utf8');
  const named = (value: unknown): string | null => {
    const model = (value as { model?: unknown } | null)?.model;
    return typeof model === 'string' && model ? model : null;
  };
  if ((contentType ?? '').includes('text/event-stream')) {
    for (const line of text.split('\n')) {
      const data = /^data:\s*(.+)$/.exec(line.trim())?.[1];
      if (!data || data === '[DONE]') continue;
      try {
        const model = named(JSON.parse(data));
        if (model) return model;
      } catch {
        // A chunk that is not JSON names no model.
      }
    }
    return null;
  }
  try {
    return named(JSON.parse(text));
  } catch {
    return null;
  }
}

/**
 * The text a chat completion's reply carries: the JSON body's first message's, or an event stream's deltas joined.
 * Null when it carries none (a tool call alone) or does not parse.
 */
function responseChoice(body: Buffer, contentType: string | null): Pick<ForwardedExchange, 'reply' | 'calledTools'> {
  const text = body.toString('utf8');
  const streaming = (contentType ?? '').includes('text/event-stream');
  const payloads = streaming ? text.split('\n').map((line) => /^data:\s*(.+)$/.exec(line.trim())?.[1]) : [text];
  let reply: string | null = null;
  let calledTools = false;
  for (const payload of payloads) {
    if (!payload || payload === '[DONE]') continue;
    try {
      const choice = JSON.parse(payload)?.choices?.[0];
      const message = streaming ? choice?.delta : choice?.message;
      if (typeof message?.content === 'string') reply = (reply ?? '') + message.content;
      if (choice?.finish_reason === 'tool_calls' || message?.tool_calls?.length) calledTools = true;
    } catch {
      // Incomplete events provide no completion data.
    }
  }
  return { reply, ...(calledTools ? { calledTools: true } : {}) };
}

/** The `usage` a chat completion reports, from a JSON body or the last event-stream chunk that carries one; else null. */
export function responseUsage(body: Buffer, contentType: string | null): ExchangeUsage | null {
  const text = body.toString('utf8');
  const streaming = (contentType ?? '').includes('text/event-stream');
  const payloads = streaming ? text.split('\n').map((line) => /^data:\s*(.+)$/.exec(line.trim())?.[1]) : [text];
  let usage: ExchangeUsage | null = null;
  for (const payload of payloads) {
    if (!payload || payload === '[DONE]') continue;
    try {
      const reported = (JSON.parse(payload) as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } } | null)?.usage;
      // Counts are whole numbers of 0 or more; a usage that reports anything else is no usage, so the attempt is unpriced.
      const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
      if (reported) {
        const prompt: unknown = reported.prompt_tokens;
        const completion: unknown = reported.completion_tokens ?? 0;
        usage = count(prompt) && count(completion) ? { promptTokens: prompt, completionTokens: completion } : null;
      }
    } catch {
      // A payload that is not JSON reports no usage.
    }
  }
  return usage;
}

export function responseText(body: Buffer, contentType: string | null): string | null {
  return responseChoice(body, contentType).reply;
}

export async function startReplayProxy(o: { upstreamBaseUrl: string; upstreamApiKey: string }): Promise<ReplayProxy> {
  const scripts = new Map<string, State>();
  const json = (res: http.ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (d: Buffer) => {
      chunks.push(d);
    });
    req.on('end', () => {
      void (async () => {
        const raw = Buffer.concat(chunks);
        const key = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
        const state = scripts.get(key);
        const route = (req.url ?? '').split('?')[0]!;
        if (!state) return json(res, 401, { error: { message: 'replay proxy: unknown key' } });
        // The provider lists the models when it starts (and may read one model's entry): those reads carry nothing of
        // a case and go upstream in either mode, so the agent sees the provider's own list.
        const models = /\/models(?:\/[^/]+)?$/.exec(route);
        if (req.method === 'GET' && models) {
          state.modelReads += 1;
          const upstream = await fetch(`${o.upstreamBaseUrl}${models[0]}`, {
            method: 'GET',
            redirect: 'error',
            headers: { authorization: `Bearer ${o.upstreamApiKey}` },
          });
          const listed = Buffer.from(await upstream.arrayBuffer());
          noteRefusal(state, upstream.status, listed);
          res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' });
          res.end(listed);
          return;
        }
        if (req.method !== 'POST' || !route.endsWith('/chat/completions')) {
          return json(res, 404, { error: { message: `replay proxy: no route ${req.method} ${route}` } });
        }
        if (state.mode === 'forward') {
          // Rewritten before anything is counted or sent: a rewrite that refuses the request sends nothing.
          const sent = state.rewrite ? state.rewrite(raw.toString('utf8')) : raw.toString('utf8');
          state.forwarded += 1;
          // A request the provider took is an attempt even when its connection drops or its body is cut off: it is
          // recorded (status 0, or the status that came, and no usage) before the agent sees the proxy's error.
          let upstream: Response;
          let forwardedBody: Buffer;
          let status = 0;
          try {
            upstream = await fetch(`${o.upstreamBaseUrl}/chat/completions`, {
              method: 'POST',
              redirect: 'error',
              headers: { 'content-type': 'application/json', authorization: `Bearer ${o.upstreamApiKey}` },
              body: sent,
            });
            status = upstream.status;
            forwardedBody = Buffer.from(await upstream.arrayBuffer());
          } catch (error: unknown) {
            const cause = error instanceof Error ? error.message : String(error);
            state.exchanges.push({ body: sent, ok: false, status, usage: null, reply: null, transportError: cause });
            if (state.keep) {
              let request: unknown;
              try {
                request = JSON.parse(sent);
              } catch {
                request = sent;
              }
              state.kept.push({ request, model: null });
            }
            throw error;
          }
          const contentType = upstream.headers.get('content-type');
          const model = responseModel(forwardedBody, contentType);
          // Only an answered request names the snapshot that answered: a failed one the agent retries is not checked.
          if (upstream.ok) state.models.push(model);
          state.exchanges.push({
            body: sent,
            ok: upstream.ok,
            status: upstream.status,
            usage: responseUsage(forwardedBody, contentType),
            ...(upstream.ok ? responseChoice(forwardedBody, contentType) : { reply: null }),
          });
          if (state.keep) {
            let request: unknown;
            try {
              request = JSON.parse(sent);
            } catch {
              request = sent;
            }
            state.kept.push({ request, model });
          }
          noteRefusal(state, upstream.status, forwardedBody);
          res.writeHead(upstream.status, { 'content-type': contentType ?? 'application/json' });
          res.end(forwardedBody);
          return;
        }
        state.sinceReply += 1;
        if (state.sinceReply === 1) state.replayed += 1;
        else state.extra += 1;
        const body = JSON.parse(raw.toString('utf8')) as { model?: string; stream?: boolean };
        const base = { id: `replay-${state.replayed}-${state.extra}`, created: 0, model: body.model ?? 'replay' };
        const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
        if (!body.stream) {
          return json(res, 200, {
            ...base,
            object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: state.text }, finish_reason: 'stop' }],
            usage,
          });
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: state.text }, finish_reason: null }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage })}\n\n`,
        );
        res.end('data: [DONE]\n\n');
      })().catch((error: unknown) => {
        if (res.headersSent) {
          res.destroy(error instanceof Error ? error : undefined);
          return;
        }
        json(res, 502, { error: { message: `replay proxy: ${error instanceof Error ? error.message : String(error)}` } });
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  server.unref(); // a finished run exits without a teardown hook (IBenchmark has none)
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    script(key, options = {}) {
      if (scripts.has(key)) throw new Error(`replay proxy: key ${key} is already scripted`);
      const state: State = {
        mode: 'replay', text: 'Noted.', sinceReply: 0, replayed: 0, extra: 0, forwarded: 0, modelReads: 0,
        models: [], refusals: [], keep: Boolean(options.keep), kept: [], exchanges: [],
        ...(options.rewrite ? { rewrite: options.rewrite } : {}),
      };
      scripts.set(key, state);
      return {
        reply: (text) => {
          state.text = text;
          state.sinceReply = 0;
        },
        forward: () => {
          state.mode = 'forward';
        },
        counts: () => ({ replayed: state.replayed, extra: state.extra, forwarded: state.forwarded, modelReads: state.modelReads }),
        models: () => [...state.models],
        refusals: () => state.refusals.map((r) => ({ ...r })),
        kept: () => [...state.kept],
        forwardedExchanges: () => state.exchanges.map((e) => ({ ...e })),
        done: () => {
          scripts.delete(key);
        },
      };
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
