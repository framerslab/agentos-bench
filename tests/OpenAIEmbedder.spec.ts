/**
 * @file OpenAIEmbedder.spec.ts
 * @description Unit tests for OpenAIEmbedder — the thin adapter that
 * presents AgentOS's first-class {@link embedText} as an
 * `IEmbeddingManager`. Mocks `embedText` so no real API call goes out
 * in CI.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Mocks must be registered before the module under test is imported.
vi.mock('@framers/agentos/api', () => ({
  embedText: vi.fn(),
}));

import { embedText } from '@framers/agentos/api';
import {
  DEFAULT_OPENAI_EMBED_MODEL,
  OpenAIEmbedder,
  createOpenAIEmbedderFromEnv,
} from '../src/cognitive/OpenAIEmbedder.js';

const mockEmbedText = embedText as unknown as ReturnType<typeof vi.fn>;

describe('OpenAIEmbedder', () => {
  let originalKey: string | undefined;

  beforeEach(() => {
    originalKey = process.env.OPENAI_API_KEY;
    mockEmbedText.mockReset();
  });

  afterEach(() => {
    if (originalKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalKey;
  });

  it('defaults to openai:text-embedding-3-small (1536 dimensions)', async () => {
    const e = new OpenAIEmbedder();
    expect(e.modelId).toBe(DEFAULT_OPENAI_EMBED_MODEL);
    expect(await e.getEmbeddingDimension()).toBe(1536);
  });

  it('returns empty embeddings for empty input without calling embedText', async () => {
    const e = new OpenAIEmbedder();
    const resp = await e.generateEmbeddings({ texts: [] });
    expect(resp.embeddings).toEqual([]);
    expect(mockEmbedText).not.toHaveBeenCalled();
  });

  it('delegates to embedText with the configured model and forwards the response', async () => {
    mockEmbedText.mockResolvedValueOnce({
      embeddings: [
        [1, 0, 0],
        [0, 1, 0],
      ],
      model: 'text-embedding-3-small',
      provider: 'openai',
      usage: { promptTokens: 10, totalTokens: 10 },
    });

    const e = new OpenAIEmbedder();
    const resp = await e.generateEmbeddings({ texts: ['hello', 'world'] });

    expect(resp.embeddings).toHaveLength(2);
    expect(resp.providerId).toBe('openai');
    expect(resp.usage.totalTokens).toBe(10);

    expect(mockEmbedText).toHaveBeenCalledTimes(1);
    const call = mockEmbedText.mock.calls[0]![0];
    expect(call.model).toBe(DEFAULT_OPENAI_EMBED_MODEL);
    expect(call.input).toEqual(['hello', 'world']);
  });

  it('passes apiKey / baseUrl / dimensions through to embedText when provided', async () => {
    mockEmbedText.mockResolvedValueOnce({
      embeddings: [[0]],
      model: 'text-embedding-3-small',
      provider: 'openai',
      usage: { promptTokens: 1, totalTokens: 1 },
    });
    const e = new OpenAIEmbedder({
      apiKey: 'sk-override',
      baseUrl: 'https://example-proxy.local',
      dimensions: 256,
      modelId: 'openai:text-embedding-3-small',
    });
    await e.generateEmbeddings({ texts: ['x'] });
    const call = mockEmbedText.mock.calls[0]![0];
    expect(call.apiKey).toBe('sk-override');
    expect(call.baseUrl).toBe('https://example-proxy.local');
    expect(call.dimensions).toBe(256);
  });

  it('accepts ollama / openrouter model strings without requiring OPENAI_API_KEY', () => {
    const ollama = new OpenAIEmbedder({ modelId: 'ollama:nomic-embed-text' });
    expect(ollama).toBeInstanceOf(OpenAIEmbedder);
    const router = new OpenAIEmbedder({ modelId: 'openrouter:custom' });
    expect(router).toBeInstanceOf(OpenAIEmbedder);
  });

  it('surfaces embedText errors to the caller', async () => {
    mockEmbedText.mockRejectedValueOnce(new Error('401 Unauthorized'));
    const e = new OpenAIEmbedder();
    await expect(() => e.generateEmbeddings({ texts: ['x'] })).rejects.toThrow(
      /401 Unauthorized/,
    );
    expect(mockEmbedText).toHaveBeenCalledTimes(1);
  });

  it('retries transient 429 TPM rate limits with retry-after hint and never retries insufficient_quota', async () => {
    mockEmbedText
      .mockRejectedValueOnce(
        new Error(
          'Embedding request failed (429): {"error":{"message":"Rate limit reached for text-embedding-3-small on tokens per min (TPM). Please try again in 5ms.","code":"rate_limit_exceeded"}}',
        ),
      )
      .mockResolvedValueOnce({
        embeddings: [[0.5, 0.5]],
        model: 'text-embedding-3-small',
        provider: 'openai',
        usage: { promptTokens: 4, totalTokens: 4 },
      });

    const e = new OpenAIEmbedder({ maxRetries: 3, retryBaseDelayMs: 5 });
    const ok = await e.generateEmbeddings({ texts: ['rate-limited chunk'] });
    expect(ok.embeddings).toEqual([[0.5, 0.5]]);
    expect(mockEmbedText).toHaveBeenCalledTimes(2);

    mockEmbedText.mockReset();
    mockEmbedText.mockRejectedValueOnce(
      new Error(
        'Embedding request failed (429): {"error":{"message":"You exceeded your current quota, please check your plan and billing details.","code":"insufficient_quota"}}',
      ),
    );
    await expect(() => e.generateEmbeddings({ texts: ['quota-exhausted'] })).rejects.toThrow(
      /insufficient_quota/,
    );
    expect(mockEmbedText).toHaveBeenCalledTimes(1);
  });

  it('createOpenAIEmbedderFromEnv throws when OPENAI_API_KEY is missing for openai models', () => {
    delete process.env.OPENAI_API_KEY;
    expect(() => createOpenAIEmbedderFromEnv()).toThrow(/OPENAI_API_KEY is not set/);
  });

  it('createOpenAIEmbedderFromEnv skips the env check for non-openai providers', () => {
    delete process.env.OPENAI_API_KEY;
    // Ollama doesn't need OPENAI_API_KEY — factory must not throw.
    const e = createOpenAIEmbedderFromEnv('ollama:nomic-embed-text');
    expect(e).toBeInstanceOf(OpenAIEmbedder);
  });

  it('createOpenAIEmbedderFromEnv honours OPENAI_API_KEY and returns an embedder', () => {
    process.env.OPENAI_API_KEY = 'sk-from-env';
    const e = createOpenAIEmbedderFromEnv();
    expect(e).toBeInstanceOf(OpenAIEmbedder);
    expect(e.modelId).toBe(DEFAULT_OPENAI_EMBED_MODEL);
  });

  it('maps text-embedding-v4 to 1024 dimensions and chunks batches to maxBatchSize=10 by default', async () => {
    const e = new OpenAIEmbedder({ modelId: 'openai:text-embedding-v4' });
    expect(await e.getEmbeddingDimension()).toBe(1024);
    expect(e.maxBatchSize).toBe(10);

    const inputs = Array.from({ length: 23 }, (_, i) => `item-${i}`);
    mockEmbedText.mockImplementation(async ({ input }: { input: string[] }) => ({
      embeddings: input.map((_, idx) => [input.length, idx]),
      model: 'text-embedding-v4',
      provider: 'openai',
      usage: { promptTokens: input.length * 2, totalTokens: input.length * 2 },
    }));

    const resp = await e.generateEmbeddings({ texts: inputs });
    expect(mockEmbedText).toHaveBeenCalledTimes(3);
    expect(mockEmbedText.mock.calls.map((c) => (c[0].input as string[]).length)).toEqual([10, 10, 3]);
    expect(resp.embeddings).toHaveLength(23);
    expect(resp.usage).toEqual({ inputTokens: 46, totalTokens: 46 });

    // Failing input: non-positive maxBatchSize throws
    expect(() => new OpenAIEmbedder({ maxBatchSize: 0 })).toThrow(/positive integer/i);
  });
});
