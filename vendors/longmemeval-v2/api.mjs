import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { resolvePrice } from '../_shared/harness.mjs';

export const fake = process.env.LME_FAKE === '1';
export const dimensions = 256;
export const embeddingModel = 'text-embedding-3-small';
export const notesModel = 'gpt-6-luna';

export function requireValue(ok, message) {
  if (!ok) throw new Error(message);
}

export function chat(model, instruction, content, limit) {
  return {
    model, max_completion_tokens: limit,
    ...(model.startsWith('gpt-6-luna') ? { reasoning_effort: 'none' } : {}),
    messages: [{ role: 'system', content: instruction }, { role: 'user', content }],
  };
}

export function completion(result, { note = false } = {}) {
  const choice = result.choices?.[0];
  const value = choice?.message?.content;
  const finished = choice?.finish_reason === 'stop' || (note && choice?.finish_reason === 'length');
  requireValue(finished && typeof value === 'string' && value.trim(),
    'Empty or incomplete model response (' + choice?.finish_reason + ')');
  return value.trim();
}

// What a token costs beside the standard rate: https://developers.openai.com/api/docs/pricing
const rates = { batch: 0.5, standard: 1, fast: 2 };

function cost(model, input, output, rate) {
  const price = resolvePrice(model);
  requireValue(price?.promptPer1k > 0 && price.completionPer1k >= 0,
    'No price in vendors/_shared/harness.mjs for ' + model);
  // Round reservations and charges up to whole billionths of a dollar.
  return Math.ceil((input * price.promptPer1k + output * price.completionPer1k) * 1000000 * rates[rate]);
}

// A job collected after a restart was already reserved by its submitting run.
export class Usage {
  spent = 0;
  input = 0;
  output = 0;

  record(body, usage, rate) {
    const input = usage?.prompt_tokens;
    const output = body.input ? 0 : usage?.completion_tokens;
    requireValue(Number.isSafeInteger(input) && input > 0 && Number.isSafeInteger(output) && output >= (body.input ? 0 : 1),
      'Missing model usage for ' + body.model);
    this.input += input;
    this.output += output;
    this.spent += cost(body.model, input, output, rate);
  }

  report() {
    console.log(JSON.stringify({ input_tokens: this.input, output_tokens: this.output,
      usd: this.spent / 1e9, outstanding_usd_bound: (this.reserved ?? 0) / 1e9, previous_usd: (this.prior ?? 0) / 1e9 }));
  }
}

// The builder, query server, reader and judge take turns owning the same file.
// A reservation survives an uncertain response, including on a retry.
export class Budget extends Usage {
  reserved = 0;

  constructor(maxUsd, file = process.env.LME_SPEND_FILE) {
    super();
    this.limit = Math.floor(maxUsd * 1e9);
    requireValue(Number.isSafeInteger(this.limit) && this.limit >= 0, 'Supply a nonnegative --max-usd');
    this.file = file;
    this.prior = file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : 0;
    requireValue(Number.isSafeInteger(this.prior) && this.prior >= 0 && this.prior <= this.limit,
      'Invalid or exhausted run allowance');
  }

  persist() {
    if (!this.file) return;
    const total = this.prior + this.spent + this.reserved;
    writeFileSync(this.file + '.tmp', String(total));
    renameSync(this.file + '.tmp', this.file);
  }

  reserve(body, batch = false) {
    const rate = batch ? 'batch' : body.service_tier ?? 'standard';
    requireValue(!this.stopped, 'Stopped after another worker failed');
    requireValue(this.limit > 0, 'A paid request requires --max-usd above zero');
    // Count serialized bytes, including any image data, plus framing and maximum output.
    const upper = cost(body.model, Buffer.byteLength(JSON.stringify(body)) + 128,
      body.max_completion_tokens ?? 0, rate);
    requireValue(this.prior + this.spent + this.reserved + upper <= this.limit,
      'Run budget exhausted before ' + body.model + '. Resume with the cached index.');
    this.reserved += upper;
    this.persist();
    // The provider can answer a fast request at the standard speed, and then charges that.
    const settle = (usage, tier) => {
      this.record(body, usage, rate === 'fast' && tier === 'default' ? 'standard' : rate);
      this.reserved -= upper;
      this.persist();
      requireValue(this.prior + this.spent + this.reserved <= this.limit, 'Reported usage exceeded run allowance');
    };
    // Only a confirmed refusal can give the allowance back.
    settle.release = () => {
      this.reserved -= upper;
      this.persist();
    };
    return settle;
  }
}

// Seconds until the provider's token window has room again, as its headers say.
function resetSeconds(headers) {
  const after = headers.get('retry-after');
  if (after !== null) {
    const seconds = Number(after);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds;
    const date = Date.parse(after);
    if (Number.isFinite(date)) return Math.max(0, (date - Date.now()) / 1000);
  }
  let seconds = 0;
  for (const [, value, unit] of (headers.get('x-ratelimit-reset-tokens') ?? '').matchAll(/([\d.]+)(ms|s|m|h)/g)) {
    seconds += value * { ms: 0.001, s: 1, m: 60, h: 3600 }[unit];
  }
  return seconds > 0 ? seconds : undefined;
}

export async function request(path, body, budget, { raw = false, retry = true, signal } = {}) {
  const key = process.env.OPENAI_API_KEY;
  requireValue(!fake && key, 'OPENAI_API_KEY is required');
  const form = body instanceof FormData;
  if (path === 'embeddings' || path === 'chat/completions') {
    requireValue(budget, 'Paid requests require a run allowance');
  }
  const query = budget?.querySignal;
  if (query) signal = signal ? AbortSignal.any([signal, query]) : query;
  const { attempts = 10, waitSeconds = 65 } = budget?.rateLimits ?? {};
  let ceiling = retry ? 10 : 1;
  // Now and then a call stalls for a minute, while the next one is answered at once. So a query gives
  // up early and waits longer each time. In 450 development queries with one reading, the slowest
  // took 7.7 seconds as a whole.
  const patience = query ? (path === 'embeddings' ? [4_000, 10_000] : [10_000, 20_000]) : [];
  for (let attempt = 1; attempt <= ceiling; attempt++) {
    signal?.throwIfAborted();
    const settle = budget?.reserve(body);
    const limit = patience[attempt - 1] ?? (query ? 45_000 : 120_000);
    let stalled = false;
    let response;
    let data;
    try {
      response = await fetch('https://api.openai.com/v1/' + path, {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + key, ...(form ? {} : { 'Content-Type': 'application/json' }) },
        body: form ? body : JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(limit)]) : AbortSignal.timeout(limit),
      });
      // A connection can also end halfway through the reply.
      if (response.ok) data = raw ? await response.text() : await response.json();
    } catch (error) {
      signal?.throwIfAborted();
      if (attempt >= Math.min(5, ceiling)) throw Object.assign(new Error(path + ' failed: ' + (error.name === 'SyntaxError' ? 'the reply was no JSON' : error.cause?.code ?? error.name)), { outage: true });
      response = undefined;
      stalled = error.name === 'TimeoutError';
    }
    if (response?.ok) {
      if (!raw) settle?.(data.usage, data.service_tier);
      return data;
    }
    const status = response?.status;
    if (status >= 400 && status < 500 && status !== 408) settle?.release();
    const limited = status === 429;
    if (limited) ceiling = Math.min(ceiling, attempts);
    if (response && (attempt >= (limited ? ceiling : Math.min(5, ceiling)) ||
        (status < 500 && !limited && status !== 408))) {
      // The provider's own message can quote the request, so only its code and parameter are printed.
      const { code, type, param } = (await response.json().catch(() => ({}))).error ?? {};
      throw Object.assign(new Error(path + ' failed with HTTP ' + status + ' ' + [code ?? type, param].filter(Boolean).join(' ') +
        ' (request ' + response.headers.get('x-request-id') + ')'), { status, param, outage: status >= 500 || limited || status === 408 });
    }
    console.error('Retrying', path, status ?? 'transport error', attempt);
    const backoff = 2 ** (attempt - 1);
    const wait = limited ? Math.min(waitSeconds, (resetSeconds(response.headers) ?? backoff) + Math.random())
      : backoff;
    if (!stalled) await sleep(1000 * wait, undefined, { signal });
  }
  throw new Error(path + ' exceeded the request attempt limit');
}

// Equal dense scores leave the first hit to BM25 and rank fusion in the server spec.
function fakeVector() {
  const vector = new Float32Array(dimensions);
  vector[0] = 1;
  return vector;
}

// The key is shared with live products. Each job stays well under the account's tokens a minute.
const sent = [];
async function pace(tokens, signal) {
  const limit = Number(process.env.LME_EMBED_TPM ?? 1_500_000);
  for (;;) {
    const now = Date.now();
    while (sent.length && now - sent[0].at > 60_000) sent.shift();
    if (!sent.length || sent.reduce((sum, row) => sum + row.tokens, 0) + tokens <= limit) break;
    await sleep(sent[0].at + 60_050 - now, undefined, { signal });
  }
  sent.push({ at: Date.now(), tokens });
}

export async function embed(input, budget, tokenCount) {
  requireValue(input.length && input.every(s => s.trim()), 'Empty embedding input');
  if (fake) return input.map(fakeVector);
  const tokens = tokenCount ?? Math.ceil(input.reduce((sum, text) => sum + Buffer.byteLength(text), 0) / 2);
  await pace(tokens, budget.querySignal);
  const { data } = await request('embeddings', { model: embeddingModel, input, dimensions }, budget);
  requireValue(data?.length === input.length, 'Incomplete embedding response');
  return data.sort((a, b) => a.index - b.index).map(({ index, embedding }, i) => {
    requireValue(index === i && embedding?.length === dimensions && embedding.every(Number.isFinite)
      && embedding.some(v => v !== 0), 'Invalid embedding at position ' + i);
    return Float32Array.from(embedding);
  });
}
