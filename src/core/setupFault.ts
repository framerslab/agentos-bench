/**
 * @file setupFault.ts
 * @description Faults of a run's setup rather than of one case: the provider refused the key (401, 403), the
 * organisation is out of quota or credit, or a response named a model snapshot other than the one the run pinned.
 * Every later case would meet the same fault, and scoring it as a wrong answer would put a setup problem into a
 * table as a memory miss, so the runner stops the run at the first one and saves nothing.
 *
 * @module agentos-bench/core/setupFault
 */

/** A fault of the run's setup. Its message is fixed text and a model id: never a question, an answer or a key. */
export class SetupFaultError extends Error {
  readonly setupFault = true;

  constructor(message: string, options?: { cause?: unknown }) {
    super(`setup fault: ${message}`);
    this.name = 'SetupFaultError';
    // The error it was read from, kept for a debugger; the message never repeats it.
    if (options && 'cause' in options) Object.defineProperty(this, 'cause', { value: options.cause, enumerable: false });
  }
}

/** OpenAI's own words for an organisation out of quota, and for a key it does not accept. */
const QUOTA_TEXT = /^You exceeded your current quota\b/;
const AUTH_TEXT = /^Incorrect API key provided\b/;
/**
 * AgentOS's wrap of a provider's error in a GMI turn, which keeps the provider's message and drops its status and
 * code (`GMI.js`, 0.21.5): `LLM provider error after <n> hop(s): <the provider's message>`. Text is read only here,
 * and only from the start of the provider's message, so words a response body echoes never make a setup fault.
 */
const AGENTOS_PROVIDER_WRAP = /LLM provider error(?: after \d+ hop\(s\))?: (.*)$/s;

/**
 * An HTTP error a bench reader got from its provider: the status and the provider's error code, so a setup fault is
 * read from them and not from the body's words. The message keeps the body, as the readers always wrote it.
 */
export class ProviderHttpError extends Error {
  constructor(
    readonly provider: string,
    readonly status: number,
    readonly code: string | undefined,
    body: string,
  ) {
    super(`${provider} API error ${status}: ${body}`);
    this.name = 'ProviderHttpError';
  }

  /** The error for a provider's non-2xx response; its code read from `{ error: { code | type } }` when present. */
  static async of(provider: string, resp: Response): Promise<ProviderHttpError> {
    const body = await resp.text();
    let code: string | undefined;
    try {
      const error = (JSON.parse(body) as { error?: { code?: unknown; type?: unknown } } | null)?.error;
      code = typeof error?.code === 'string' ? error.code : typeof error?.type === 'string' ? error.type : undefined;
    } catch {
      code = undefined;
    }
    return new ProviderHttpError(provider, resp.status, code, body);
  }
}
/** The fields an error object nests another error or a response body under. */
const NESTED = ['cause', 'error', 'details', 'originalError', 'response', 'body'] as const;

interface ErrorLike {
  status?: unknown;
  statusCode?: unknown;
  httpStatus?: unknown;
  code?: unknown;
  errorCode?: unknown;
  type?: unknown;
  message?: unknown;
}

/**
 * The setup fault `error` is or carries, or null. Reads the error, then what it nests (`cause`, `error`, `details`
 * and the like, a few levels deep): an HTTP status of 401 or 403, or a code of `invalid_api_key` or
 * `insufficient_quota`. Free text is read only inside AgentOS's wrap of a provider's own message, and never from a
 * bench reader's `ProviderHttpError`, which says what it is by its status and code.
 */
export function setupFaultOf(error: unknown): SetupFaultError | null {
  const seen = new Set<unknown>();
  const queue: Array<{ value: unknown; depth: number }> = [{ value: error, depth: 0 }];
  while (queue.length > 0) {
    const { value, depth } = queue.shift()!;
    if (value === null || value === undefined || seen.has(value) || depth > 4) continue;
    seen.add(value);
    if (value instanceof SetupFaultError) return value;
    if (typeof value === 'string') {
      const fault = faultOfText(value, error);
      if (fault) return fault;
      continue;
    }
    if (typeof value !== 'object') continue;
    const e = value as ErrorLike & Record<string, unknown>;
    const statuses = [e.status, e.statusCode, e.httpStatus].filter((s): s is number => typeof s === 'number');
    const codes = [e.code, e.errorCode, e.type].filter((c): c is string => typeof c === 'string');
    if (codes.includes('insufficient_quota')) return quotaFault(error);
    if (statuses.some((s) => s === 401 || s === 403)) return authFault(statuses.find((s) => s === 401 || s === 403)!, error);
    if (codes.includes('invalid_api_key')) return authFault(401, error);
    // A bench reader's provider error says what it is by its status and code: its body's words are never read, so a
    // 400 whose body echoes AgentOS's wrap of a quota or key message is no setup fault.
    if (value instanceof ProviderHttpError) continue;
    if (typeof e.message === 'string') {
      const fault = faultOfText(e.message, error);
      if (fault) return fault;
    }
    for (const key of NESTED) {
      if (key in e) queue.push({ value: e[key], depth: depth + 1 });
    }
  }
  return null;
}

function faultOfText(text: string, error: unknown): SetupFaultError | null {
  const provider = AGENTOS_PROVIDER_WRAP.exec(text)?.[1]?.trim();
  if (provider === undefined) return null;
  if (QUOTA_TEXT.test(provider)) return quotaFault(error);
  if (AUTH_TEXT.test(provider)) return authFault(401, error);
  return null;
}

function quotaFault(cause: unknown): SetupFaultError {
  return new SetupFaultError('the provider reports the organisation out of quota or credit (insufficient_quota)', { cause });
}

function authFault(status: number, cause: unknown): SetupFaultError {
  return new SetupFaultError(`the provider refused the key (HTTP ${status})`, { cause });
}
