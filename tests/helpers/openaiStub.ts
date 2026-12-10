/**
 * @file openaiStub.ts
 * @description A local stand-in for OpenAI's API, for tests that drive real
 * clients without a network: `/embeddings` answers a word-hash vector and
 * `/chat/completions` answers through `onChat`, as JSON or as a server-sent
 * event stream, whichever the request asks for, and `GET /models` lists a
 * few models, as the OpenAI provider reads it when it starts.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface StubChat {
  authorization: string;
  body: { model: string; stream?: boolean; messages: Array<{ role: string; content: unknown }>; tools?: unknown[] };
  /** The request's body as it arrived, byte for byte. */
  raw: string;
}

/**
 * How the stub answers a chat or embeddings request beyond its default text/word-hash behavior: the `model` its
 * response names (unset: the requested id, as OpenAI echoes a snapshot; `null`: no `model` field at all), an HTTP
 * error status with OpenAI's error body, and an optional `embed` override for deterministic vector geometry in tests.
 */
export interface StubChatOptions {
  model?: (chat: StubChat) => string | null | undefined;
  error?: (chat: StubChat) => { status: number; code: string; message: string } | undefined;
  embed?: (text: string) => number[];
}

export interface OpenAiStub {
  /** Base URL, ending in `/v1`. */
  url: string;
  /** Every chat request the stub received, in order. */
  chat: StubChat[];
  embeddingCalls: number;
  /** `GET /models` and `GET /models/<id>` requests. */
  modelListCalls: number;
  close(): Promise<void>;
}

/** The models `GET /models` lists: the aliases and the dated snapshots a pinned run asks for. */
const MODELS = ['gpt-4o-mini', 'gpt-4o-mini-2024-07-18', 'gpt-4o', 'gpt-4o-2024-08-06', 'text-embedding-3-small'];

/** text-embedding-3-small's vector size. */
const DIMENSION = 1536;

/** A bag-of-words vector: texts that share words point the same way. */
function embed(text: string): number[] {
  const v = new Array<number>(DIMENSION).fill(0);
  for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    let h = 2166136261;
    for (let i = 0; i < word.length; i += 1) h = Math.imul(h ^ word.charCodeAt(i), 16777619);
    v[(h >>> 0) % DIMENSION] += 1;
  }
  const norm = Math.hypot(...v) || 1;
  return v.map((x) => x / norm);
}

export async function startOpenAiStub(
  onChat: (chat: StubChat) => string | { text?: string; calls: Array<{ name: string; args: Record<string, unknown> }> },
  options: StubChatOptions = {},
): Promise<OpenAiStub> {
  const chat: StubChat[] = [];
  const stub = { chat, embeddingCalls: 0, modelListCalls: 0 } as unknown as OpenAiStub;
  const server = http.createServer((req, res) => {
    // Collected as bytes and decoded once, so a character split across two chunks arrives whole.
    const chunks: Buffer[] = [];
    req.on('data', (d: Buffer) => {
      chunks.push(d);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : {};
      const route = (req.url ?? '').split('?')[0]!;
      // The OpenAI provider lists the models when it starts.
      const model = /\/models(?:\/([^/]+))?$/.exec(route);
      if (req.method === 'GET' && model) {
        stub.modelListCalls += 1;
        const entry = (id: string) => ({ id, object: 'model', created: 0, owned_by: 'stub' });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(model[1] ? entry(model[1]) : { object: 'list', data: MODELS.map(entry) }));
        return;
      }
      if (route.endsWith('/embeddings')) {
        stub.embeddingCalls += 1;
        const inputs: string[] = Array.isArray(body.input) ? body.input : [body.input];
        let data: Array<{ object: 'embedding'; index: number; embedding: number[] }>;
        try {
          data = inputs.map((t, index) => ({ object: 'embedding', index, embedding: (options.embed ?? embed)(String(t)) }));
        } catch (error: unknown) {
          let message = 'embed error';
          if (error instanceof Error) {
            message = error.message;
          } else {
            try {
              message = String(error);
            } catch {
              message = 'embed error';
            }
          }
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message, type: 'stub_error', code: 'embed_error' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            object: 'list',
            model: body.model,
            data,
            usage: { prompt_tokens: 1, total_tokens: 1 },
          }),
        );
        return;
      }
      if (route.endsWith('/chat/completions')) {
        const seen: StubChat = { authorization: String(req.headers.authorization ?? ''), body, raw };
        chat.push(seen);
        const failure = options.error?.(seen);
        if (failure) {
          res.writeHead(failure.status, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: failure.message, type: 'invalid_request_error', code: failure.code } }));
          return;
        }
        const reply = onChat(seen);
        const text = typeof reply === 'string' ? reply : reply.text ?? null;
        const calls = typeof reply === 'string' ? [] : reply.calls.map((call, index) => ({
          id: `call-${chat.length}-${index}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) },
        }));
        const finish = calls.length ? 'tool_calls' : 'stop';
        const named = options.model ? options.model(seen) : undefined;
        const model = named === undefined ? body.model : named;
        const base = { id: `stub-${chat.length}`, created: 0, ...(model === null ? {} : { model }) };
        const usage = { prompt_tokens: 40, completion_tokens: 5, total_tokens: 45 };
        if (body.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(
            `data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`,
          );
          for (const [index, call] of calls.entries()) {
            const args = call.function.arguments;
            const mid = Math.ceil(args.length / 2);
            for (const delta of [
              { ...call, index, function: { name: call.function.name, arguments: args.slice(0, mid) } },
              { index, function: { arguments: args.slice(mid) } },
            ]) {
              const chunk = { ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { tool_calls: [delta] }, finish_reason: null }] };
              res.write(`data: ${JSON.stringify(chunk)}\n\n`);
            }
          }
          res.write(
            `data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: finish }], usage })}\n\n`,
          );
          res.end('data: [DONE]\n\n');
        } else {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              ...base,
              object: 'chat.completion',
              choices: [{ index: 0, message: { role: 'assistant', content: text, ...(calls.length ? { tool_calls: calls } : {}) }, finish_reason: finish }],
              usage,
            }),
          );
        }
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `stub: no route ${route}` } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  stub.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  stub.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return stub;
}
