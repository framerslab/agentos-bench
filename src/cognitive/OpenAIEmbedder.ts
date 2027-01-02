/**
 * @file OpenAIEmbedder.ts
 * @description `IEmbeddingManager` adapter that delegates to AgentOS's
 * first-class {@link embedText} helper.
 *
 * AgentOS already ships provider-agnostic embedding support in
 * `api/embedText` (OpenAI, Ollama, OpenRouter, Azure-compatible
 * endpoints). This file is a thin adapter that presents that helper
 * as the `IEmbeddingManager` interface `CognitiveMemoryManager` expects,
 * so the bench inherits AgentOS's multi-provider dispatch, env-var
 * handling, dimension overrides, and usage-ledger hooks automatically.
 *
 * The class name stays OpenAI-centric because that's the default path
 * bench runs actually take, but the constructor accepts any
 * `provider:model` string that `embedText` can resolve —
 * `ollama:nomic-embed-text`, `openrouter:…`, or just `text-embedding-3-small`.
 *
 * @module agentos-bench/cognitive/OpenAIEmbedder
 */

import { embedText } from '@framers/agentos/api';
import type {
  EmbeddingRequest,
  EmbeddingResponse,
  IEmbeddingManager,
} from '@framers/agentos/core/embeddings/IEmbeddingManager';
import type { EmbeddingModelConfig } from '@framers/agentos/core/config/EmbeddingManagerConfiguration';
import { setupFaultOf } from '../core/setupFault.js';

/**
 * Default embedding model. Includes the explicit `openai:` prefix so
 * AgentOS's provider resolver skips the env-var heuristic — handy when
 * both OPENAI_API_KEY and OLLAMA_HOST happen to be set.
 */
export const DEFAULT_OPENAI_EMBED_MODEL = 'openai:text-embedding-3-small';

/** Reported dimensions for commonly-used models (no API round-trip). */
const MODEL_DIMENSIONS: Record<string, number> = {
  'text-embedding-3-small': 1536,
  'text-embedding-3-large': 3072,
  'openai:text-embedding-3-small': 1536,
  'openai:text-embedding-3-large': 3072,
  'text-embedding-v4': 1024,
  'openai:text-embedding-v4': 1024,
  'dashscope:text-embedding-v4': 1024,
  'nomic-embed-text': 768,
  'ollama:nomic-embed-text': 768,
};

const DEFAULT_TEXT_EMBEDDING_V4_MAX_BATCH_SIZE = 10;

function resolveModelDimension(modelId: string, override?: number): number {
  if (typeof override === 'number') return override;
  const direct = MODEL_DIMENSIONS[modelId];
  if (typeof direct === 'number') return direct;
  const colonIdx = modelId.indexOf(':');
  if (colonIdx >= 0) {
    const bare = modelId.slice(colonIdx + 1);
    if (typeof MODEL_DIMENSIONS[bare] === 'number') return MODEL_DIMENSIONS[bare]!;
  }
  if (modelId.includes('text-embedding-v4')) return 1024;
  return 1536;
}

/**
 * Options for constructing an {@link OpenAIEmbedder}.
 */
export interface OpenAIEmbedderOptions {
  /**
   * Optional API key override. When omitted, AgentOS resolves the key
   * from the appropriate environment variable during provider
   * resolution (`OPENAI_API_KEY`, `OPENROUTER_API_KEY`, etc.).
   */
  apiKey?: string;
  /**
   * Model identifier. Accepts `provider:id`
   * (`openai:text-embedding-3-small`, `ollama:nomic-embed-text`) or a
   * plain model id that AgentOS's default-provider logic can resolve.
   */
  modelId?: string;
  /**
   * Optional dimension override for models that support it
   * (`text-embedding-3-*`). Ignored by fixed-dimension models.
   */
  dimensions?: number;
  /** Optional base URL override — useful for Azure or a local proxy. */
  baseUrl?: string;
  /** Maximum retry attempts on transient HTTP 429 TPM/RPM rate limits or 5xx/network hiccups (default: 16). */
  maxRetries?: number;
  /** Base backoff delay in milliseconds before exponential scaling and jitter (default: 400). */
  retryBaseDelayMs?: number;
  /**
   * Optional maximum texts per `embedText` request batch. Defaults to `10` when
   * `modelId` includes `'text-embedding-v4'` (respecting DashScope/CSIG batch caps),
   * or unchunked when omitted on other models.
   */
  maxBatchSize?: number;
}

const DEFAULT_EMBED_MAX_RETRIES = 16;
const DEFAULT_EMBED_RETRY_BASE_MS = 400;
const MAX_EMBED_RETRY_DELAY_MS = 20_000;

function parseRetryAfterHintMs(message: string): number {
  const msMatch = /\btry again in\s+(\d+(?:\.\d+)?)\s*ms\b/i.exec(message);
  if (msMatch) {
    return Math.ceil(Number(msMatch[1]));
  }
  const secMatch = /\btry again in\s+(\d+(?:\.\d+)?)\s*s(?:ec(?:ond)?s?)?\b/i.exec(message);
  if (secMatch) {
    return Math.ceil(Number(secMatch[1]) * 1000);
  }
  return 0;
}

function extractEmbedHttpStatus(err: unknown, message: string): number | null {
  if (typeof err === 'object' && err !== null) {
    const rawStatus = (err as { status?: unknown; statusCode?: unknown }).status ??
      (err as { statusCode?: unknown }).statusCode;
    if (typeof rawStatus === 'number' && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599) {
      return rawStatus;
    }
  }
  const prefixMatch = /Embedding request failed \((\d{3})\):/i.exec(message);
  if (prefixMatch) {
    return Number(prefixMatch[1]);
  }
  return null;
}

function extractEmbedErrorCode(err: unknown, message: string): string | null {
  if (typeof err === 'object' && err !== null) {
    const rawCode = (err as { code?: unknown }).code;
    if (typeof rawCode === 'string' && rawCode.trim()) {
      return rawCode.trim();
    }
  }
  const jsonCodeMatch = /"(?:code|type)"\s*:\s*"([^"]+)"/i.exec(message);
  return jsonCodeMatch ? jsonCodeMatch[1] : null;
}

function isTransientEmbeddingError(err: unknown): boolean {
  if (setupFaultOf(err) !== null) return false;
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const code = extractEmbedErrorCode(err, msg);
  if (
    (code !== null && /^(?:insufficient_quota|invalid_api_key|billing_hard_limit_reached)$/i.test(code)) ||
    /\bYou exceeded your current quota\b/i.test(msg) ||
    /\bIncorrect API key provided\b/i.test(msg)
  ) {
    return false;
  }
  const status = extractEmbedHttpStatus(err, msg);
  if (status !== null) {
    return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
  }
  if (code !== null && /^(?:rate_limit_exceeded|ECONNRESET|ETIMEDOUT|ENETUNREACH|EAI_AGAIN|UND_ERR_SOCKET)$/i.test(code)) {
    return true;
  }
  return (
    /\brate[ _-]?limit/i.test(msg) ||
    /\btokens per min\b/i.test(msg) ||
    /\b(?:ECONNRESET|ETIMEDOUT|ENETUNREACH|EAI_AGAIN|UND_ERR_SOCKET|fetch failed)\b/i.test(msg)
  );
}

/**
 * AgentOS-backed `IEmbeddingManager`. Every call funnels through
 * {@link embedText}, so the bench uses AgentOS's first-class embedding
 * path instead of duplicating HTTP client logic.
 */
export class OpenAIEmbedder implements IEmbeddingManager {
  readonly modelId: string;
  readonly maxBatchSize?: number;
  private readonly apiKey?: string;
  private readonly baseUrl?: string;
  private readonly dimensions?: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;

  constructor(opts: OpenAIEmbedderOptions = {}) {
    this.modelId = opts.modelId ?? DEFAULT_OPENAI_EMBED_MODEL;
    this.apiKey = opts.apiKey;
    this.baseUrl = opts.baseUrl;
    this.dimensions = opts.dimensions;
    this.maxRetries = opts.maxRetries ?? DEFAULT_EMBED_MAX_RETRIES;
    this.retryBaseDelayMs = opts.retryBaseDelayMs ?? DEFAULT_EMBED_RETRY_BASE_MS;
    if (opts.maxBatchSize !== undefined) {
      if (!Number.isInteger(opts.maxBatchSize) || opts.maxBatchSize < 1) {
        throw new Error(`OpenAIEmbedder: maxBatchSize must be a positive integer (got ${opts.maxBatchSize})`);
      }
      this.maxBatchSize = opts.maxBatchSize;
    } else if (this.modelId.includes('text-embedding-v4')) {
      this.maxBatchSize = DEFAULT_TEXT_EMBEDDING_V4_MAX_BATCH_SIZE;
    }
  }

  async initialize(): Promise<void> {
    /* no-op — stateless */
  }

  private async embedBatchWithRetry(batchTexts: string[]): Promise<Awaited<ReturnType<typeof embedText>>> {
    let attempt = 0;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      try {
        return await embedText({
          model: this.modelId,
          input: batchTexts,
          ...(this.dimensions ? { dimensions: this.dimensions } : {}),
          ...(this.apiKey ? { apiKey: this.apiKey } : {}),
          ...(this.baseUrl ? { baseUrl: this.baseUrl } : {}),
        });
      } catch (err) {
        if (attempt >= this.maxRetries || !isTransientEmbeddingError(err)) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err ?? '');
        const hintMs = parseRetryAfterHintMs(msg);
        const expMs = Math.round(this.retryBaseDelayMs * Math.pow(1.65, Math.min(attempt, 9)));
        const jitterMs = Math.floor(Math.random() * Math.max(25, Math.min(350, this.retryBaseDelayMs)));
        const cappedBackoffMs = Math.min(MAX_EMBED_RETRY_DELAY_MS, expMs + jitterMs);
        const waitMs = hintMs > 0 ? Math.max(hintMs + 150, cappedBackoffMs) : cappedBackoffMs;
        attempt += 1;
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
    }
  }

  async generateEmbeddings(request: EmbeddingRequest): Promise<EmbeddingResponse> {
    const texts = Array.isArray(request.texts) ? request.texts : [request.texts];
    if (texts.length === 0) {
      return {
        embeddings: [],
        modelId: this.modelId,
        providerId: providerIdFor(this.modelId),
        usage: { inputTokens: 0, totalTokens: 0 },
      };
    }

    const batchLimit =
      typeof this.maxBatchSize === 'number' && this.maxBatchSize > 0
        ? this.maxBatchSize
        : texts.length;

    if (texts.length <= batchLimit) {
      const result = await this.embedBatchWithRetry(texts);
      return {
        embeddings: result.embeddings,
        modelId: result.model,
        providerId: result.provider,
        usage: {
          inputTokens: result.usage.promptTokens,
          totalTokens: result.usage.totalTokens,
        },
      };
    }

    const allEmbeddings: number[][] = [];
    let inputTokens = 0;
    let totalTokens = 0;
    let resolvedModel = this.modelId;
    let resolvedProvider = providerIdFor(this.modelId);

    for (let offset = 0; offset < texts.length; offset += batchLimit) {
      const chunk = texts.slice(offset, offset + batchLimit);
      const chunkResult = await this.embedBatchWithRetry(chunk);
      allEmbeddings.push(...chunkResult.embeddings);
      inputTokens += chunkResult.usage.promptTokens;
      totalTokens += chunkResult.usage.totalTokens;
      resolvedModel = chunkResult.model;
      resolvedProvider = chunkResult.provider;
    }

    return {
      embeddings: allEmbeddings,
      modelId: resolvedModel,
      providerId: resolvedProvider,
      usage: {
        inputTokens,
        totalTokens,
      },
    };
  }

  async getEmbeddingModelInfo(_modelId?: string): Promise<EmbeddingModelConfig | undefined> {
    const dim = resolveModelDimension(this.modelId, this.dimensions);
    return {
      id: this.modelId,
      provider: providerIdFor(this.modelId),
      dimension: dim,
      maxTokens: 8192,
    } as unknown as EmbeddingModelConfig;
  }

  async getEmbeddingDimension(_modelId?: string): Promise<number> {
    return resolveModelDimension(this.modelId, this.dimensions);
  }

  async checkHealth(): Promise<{ isHealthy: boolean; details?: unknown }> {
    return {
      isHealthy: true,
      details: {
        provider: providerIdFor(this.modelId),
        model: this.modelId,
        dimensions: resolveModelDimension(this.modelId, this.dimensions),
      },
    };
  }

  async shutdown(): Promise<void> {
    /* no-op — stateless */
  }
}

/**
 * Construct an embedder using AgentOS's standard env-var resolution.
 * Throws early for OpenAI models when `OPENAI_API_KEY` is unset so
 * callers fail fast instead of hitting a cryptic 401 mid-run; for other
 * providers the check is skipped (Ollama, OpenRouter, etc. use their
 * own env vars resolved inside `embedText`).
 */
export function createOpenAIEmbedderFromEnv(
  modelId: string = DEFAULT_OPENAI_EMBED_MODEL,
): OpenAIEmbedder {
  if (providerIdFor(modelId) === 'openai' && !process.env.OPENAI_API_KEY) {
    throw new Error(
      `createOpenAIEmbedderFromEnv: OPENAI_API_KEY is not set.`,
    );
  }
  return new OpenAIEmbedder({ modelId });
}

function providerIdFor(modelId: string): string {
  const idx = modelId.indexOf(':');
  return idx > 0 ? modelId.slice(0, idx) : 'openai';
}
