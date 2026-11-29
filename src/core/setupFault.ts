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

/** OpenAI's words for an organisation out of quota or credit. */
const QUOTA_TEXT = /insufficient_quota|exceeded your current quota|credit balance is too low/i;
/** An HTTP 401 or 403 as the bench's own clients and the provider's errors write it, or OpenAI's key error. */
const AUTH_TEXT = /\b(?:API error|status(?: code)?|HTTP)\s*:?\s*40[13]\b|\binvalid_api_key\b|Incorrect API key provided/i;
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
 * and the like, a few levels deep): an HTTP status of 401 or 403, a code of `invalid_api_key` or
 * `insufficient_quota`, or the text OpenAI and the bench's clients write for them.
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
  if (QUOTA_TEXT.test(text)) return quotaFault(error);
  const auth = AUTH_TEXT.exec(text);
  if (auth) return authFault(/403/.test(auth[0]) ? 403 : 401, error);
  return null;
}

function quotaFault(cause: unknown): SetupFaultError {
  return new SetupFaultError('the provider reports the organisation out of quota or credit (insufficient_quota)', { cause });
}

function authFault(status: number, cause: unknown): SetupFaultError {
  return new SetupFaultError(`the provider refused the key (HTTP ${status})`, { cause });
}
