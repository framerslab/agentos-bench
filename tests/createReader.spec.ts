/**
 * @file createReader.spec.ts
 * @description Factory routing contract for the bench's HTTP readers.
 *
 * Covers the three provider branches:
 *   - `gpt-*`     → OpenAIHttpReader (requires OPENAI_API_KEY)
 *   - `claude-*`  → AnthropicHttpReader (requires ANTHROPIC_API_KEY)
 *   - `gemini-*`  → GeminiHttpReader (requires GEMINI_API_KEY)
 *
 * Pure routing contract, no real API calls. End-to-end network behavior
 * is exercised by the bench runner under live API keys; this spec only
 * pins the prefix→class mapping and the missing-key error messages so a
 * future refactor that breaks routing fails CI immediately rather than
 * silently dispatching every reader to the OpenAI client.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AnthropicHttpReader,
  GeminiHttpReader,
  OpenAIHttpReader,
  createReader,
} from '../src/readers/createReader.js';

const ENV_KEYS = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY'] as const;

describe('createReader factory routing', () => {
  const original: Record<(typeof ENV_KEYS)[number], string | undefined> = {
    OPENAI_API_KEY: undefined,
    ANTHROPIC_API_KEY: undefined,
    GEMINI_API_KEY: undefined,
  };

  beforeEach(() => {
    for (const k of ENV_KEYS) {
      original[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const k of ENV_KEYS) {
      if (original[k] === undefined) delete process.env[k];
      else process.env[k] = original[k];
    }
  });

  it('routes gpt-* models to OpenAIHttpReader', () => {
    process.env.OPENAI_API_KEY = 'test-openai';
    const reader = createReader('gpt-4o');
    expect(reader).toBeInstanceOf(OpenAIHttpReader);
    expect(reader.model).toBe('gpt-4o');
  });

  it('routes claude-* models to AnthropicHttpReader', () => {
    process.env.ANTHROPIC_API_KEY = 'test-anthropic';
    const reader = createReader('claude-sonnet-5-5');
    expect(reader).toBeInstanceOf(AnthropicHttpReader);
    expect(reader.model).toBe('claude-sonnet-5-5');
  });

  it('sends a Claude 5.5 request with low effort and no sampling', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-anthropic';
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      model: 'claude-sonnet-5-5',
      content: [{ type: 'text', text: 'answer' }],
      stop_reason: 'end_turn',
    })));
    vi.stubGlobal('fetch', fetchMock);

    const reader = createReader('claude-sonnet-5-5');
    await expect(reader.invoke({ user: 'question', temperature: 0.7, maxTokens: 512 }))
      .resolves.toMatchObject({ text: 'answer', model: 'claude-sonnet-5-5' });
    const [url, request] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    const body = JSON.parse(request.body);
    expect(body).toMatchObject({
      model: 'claude-sonnet-5-5',
      output_config: { effort: 'low' },
      max_tokens: 512,
    });
    expect(body).not.toHaveProperty('temperature');
  });

  it('rejects Claude refusals before returning any content', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-anthropic';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      content: [{ type: 'text', text: 'refusal' }],
      stop_reason: 'refusal',
    }))));
    await expect(createReader('claude-opus-5-5').invoke({ user: 'question' }))
      .rejects.toThrow(/refused/);
  });

  it('routes gemini-* models to GeminiHttpReader', () => {
    process.env.GEMINI_API_KEY = 'test-gemini';
    const reader = createReader('gemini-3.8-flash');
    expect(reader).toBeInstanceOf(GeminiHttpReader);
    expect(reader.model).toBe('gemini-3.8-flash');
  });

  it('throws with a clear message when OPENAI_API_KEY is missing for gpt-*', () => {
    expect(() => createReader('gpt-6-luna')).toThrowError(/OPENAI_API_KEY/);
  });

  it('throws with a clear message when ANTHROPIC_API_KEY is missing for claude-*', () => {
    expect(() => createReader('claude-opus-5-5')).toThrowError(/ANTHROPIC_API_KEY/);
  });

  it('throws with a clear message when GEMINI_API_KEY is missing for gemini-*', () => {
    expect(() => createReader('gemini-2.5-pro')).toThrowError(/GEMINI_API_KEY/);
  });

  it('routes all four supported gemini variants to GeminiHttpReader', () => {
    process.env.GEMINI_API_KEY = 'test-gemini';
    const variants = [
      'gemini-3.8-flash',
      'gemini-2.5-pro',
      'gemini-1.5-flash',
      'gemini-1.5-pro',
    ] as const;
    for (const m of variants) {
      const reader = createReader(m);
      expect(reader).toBeInstanceOf(GeminiHttpReader);
      expect(reader.model).toBe(m);
    }
  });
});

describe('OpenAIHttpReader request fields', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function sentBody(model: string): Promise<Record<string, unknown>> {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => ({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: 'ok' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
        model,
      }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    await new OpenAIHttpReader(model, 'test-key').invoke({
      user: 'question',
      maxTokens: 16,
      temperature: 0,
    });
    return JSON.parse(String(fetchMock.mock.calls[0]![1].body)) as Record<string, unknown>;
  }

  it('calls gpt-6-luna at effort none with the caller\'s cap and no temperature', async () => {
    const body = await sentBody('gpt-6-luna');
    expect(body.reasoning_effort).toBe('none');
    expect(body.max_completion_tokens).toBe(16);
    expect(body).not.toHaveProperty('max_tokens');
    expect(body).not.toHaveProperty('temperature');
  });

  it('calls gpt-6.2-sol at effort low, the lowest it accepts', async () => {
    const body = await sentBody('gpt-6.2-sol');
    expect(body.reasoning_effort).toBe('low');
    expect(body.max_completion_tokens).toBe(2048);
    expect(body).not.toHaveProperty('max_tokens');
    expect(body).not.toHaveProperty('temperature');
  });

  it('keeps max_tokens and temperature for gpt-4o', async () => {
    const body = await sentBody('gpt-4o');
    expect(body.max_tokens).toBe(16);
    expect(body.temperature).toBe(0);
    expect(body).not.toHaveProperty('reasoning_effort');
  });
});
