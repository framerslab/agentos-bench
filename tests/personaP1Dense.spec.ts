/**
 * @file personaP1Dense.spec.ts
 * @description Unit tests for the P1-dense persona arm (plain stateless agent() backed by dense cosine-similarity
 * store recall) and storeProvider dense retrieval.
 */
import { describe, expect, it } from 'vitest';
import { agentMemoryControlProblem } from '../src/core/BenchmarkRunner.js';
import { driverLabel } from '../src/drivers/agentMemory.js';
import {
  cosineSimilarity,
  createOpenAiEmbedder,
  parseStoreRecallMode,
  storeProvider,
  storeRecallDetail,
  type StoreMemory,
  type StoreRecall,
} from '../src/drivers/storeProvider.js';
import { DEFAULT_PAIRS } from '../src/benchmarks/persona/judging.js';
import { armsOf, RAG_CONTRASTS } from '../src/benchmarks/persona/report.js';
import {
  armProblem,
  armRunConfig,
  isGmiPersonaArm,
  isSouledPersonaArm,
  isStorePersonaArm,
  parsePersonaArm,
  PERSONA_ARMS,
} from '../src/benchmarks/persona/run.js';
import { startOpenAiStub } from './helpers/openaiStub.js';

describe('P1-dense persona arm', () => {
  const baseReq = {
    budget: 2000,
    limit: 20,
    reader: 'gpt-4o-mini',
    maxTokens: 300,
    embedderModel: 'text-embedding-3-small',
  };

  it('registers P1-dense in PERSONA_ARMS, parsePersonaArm, and arm helpers', () => {
    expect(PERSONA_ARMS).toContain('P1-dense');
    expect(parsePersonaArm('P1-dense')).toBe('P1-dense');
    expect(isStorePersonaArm('P1-dense')).toBe(true);
    expect(isStorePersonaArm('P1')).toBe(true);
    expect(isGmiPersonaArm('P1-dense')).toBe(false);
    expect(isSouledPersonaArm('P1-dense')).toBe(false);
  });

  it('builds armRunConfig for P1-dense with dense store recall and optional p1Budget', () => {
    const cfg = armRunConfig({ ...baseReq, arm: 'P1-dense' });
    expect(cfg.driver).toBe('agent');
    expect(cfg.agentMemory).toBe('on');
    expect(cfg.storeRecallMode).toBe('dense');
    expect(cfg.agentMemoryBudget).toBe(2000);
    expect(cfg.storeRecallLimit).toBe(20);
    expect(driverLabel(cfg)).toContain('recall-dense');
    expect(driverLabel(cfg)).toContain('recall-limit-20');

    const calibrated = armRunConfig({ ...baseReq, arm: 'P1-dense', p1Budget: 1550 });
    expect(calibrated.agentMemoryBudget).toBe(1550);
    expect(driverLabel(calibrated)).toContain('memory-budget-1550');
  });

  it('enforces embedder-model, allows p1-budget, and prices embedder for spend-stop in armProblem', async () => {
    expect(await armProblem({ ...baseReq, arm: 'P1-dense' })).toBeNull();
    expect(await armProblem({ ...baseReq, arm: 'P1-dense', p1Budget: 1600 })).toBeNull();
    expect(await armProblem({ ...baseReq, arm: 'P1', p1Budget: 1600 })).toBeNull();
    expect(await armProblem({ ...baseReq, arm: 'P4', p1Budget: 1600 })).toMatch(/--p1-budget/);

    const missingEmbedder = await armProblem({
      budget: 2000,
      limit: 20,
      reader: 'gpt-4o-mini',
      maxTokens: 300,
      arm: 'P1-dense',
    });
    expect(missingEmbedder).toMatch(/--embedder-model/);

    const unpricedEmbedder = await armProblem({
      ...baseReq,
      arm: 'P1-dense',
      embedderModel: 'text-embedding-unknown-99',
      spendStop: 1,
    });
    expect(unpricedEmbedder).toMatch(/--spend-stop/);
  });

  it('wires P1-dense pairs into DEFAULT_PAIRS and RAG_CONTRASTS', () => {
    expect(DEFAULT_PAIRS).toEqual(
      expect.arrayContaining([
        { a: 'P4-premise-guard', b: 'P1-dense', turns: 'all' },
        { a: 'P4', b: 'P1-dense', turns: 'all' },
        { a: 'P1-dense', b: 'P1', turns: 'all' },
      ]),
    );
    expect(RAG_CONTRASTS).toEqual(
      expect.arrayContaining([
        'P4-premise-guard vs P1-dense',
        'P4 vs P1-dense',
        'P1-dense vs P1',
      ]),
    );
    expect(armsOf('P4-premise-guard vs P1-dense')).toEqual(['P4-premise-guard', 'P1-dense']);
    expect(armsOf('P4 vs P1-dense')).toEqual(['P4', 'P1-dense']);
    expect(armsOf('P1-dense vs P1')).toEqual(['P1-dense', 'P1']);
  });

  it('validates storeRecallMode in parseStoreRecallMode and agentMemoryControlProblem', () => {
    expect(parseStoreRecallMode('keyword')).toBe('keyword');
    expect(parseStoreRecallMode('dense')).toBe('dense');
    expect(() => parseStoreRecallMode('hybrid')).toThrow(/--store-recall-mode/);

    expect(agentMemoryControlProblem({ driver: 'agent', agentMemory: 'on', storeRecallMode: 'dense' })).toBeNull();
    expect(agentMemoryControlProblem({ driver: 'agent', agentMemory: 'default', storeRecallMode: 'dense' })).toMatch(
      /--store-recall-mode/,
    );
    expect(agentMemoryControlProblem({ driver: 'souled', storeRecallMode: 'dense' })).toMatch(/--store-recall-mode/);
  });
});

describe('storeProvider dense cosine-similarity recall', () => {
  it('computes cosineSimilarity accurately including zero vectors', () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1, 6);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0, 6);
    expect(cosineSimilarity([1, 0], [-1, 0])).toBeCloseTo(-1, 6);
    expect(cosineSimilarity([0, 0], [1, 2])).toBe(0);
    expect(cosineSimilarity([], [])).toBe(0);
  });

  it('ranks filed traces by cosine similarity, respects recallLimit and tokenBudget, and records StoreRecall telemetry', async () => {
    let nextId = 1;
    const remembered: Array<{ id: string; content: string }> = [];
    const memory: StoreMemory = {
      remember: async (content) => {
        const id = `t-${nextId++}`;
        remembered.push({ id, content });
        return { id };
      },
      recall: async () => {
        throw new Error('keyword recall must not be called in dense mode');
      },
      readTrace: async () => undefined,
    };

    const vectors: Record<string, number[]> = {
      'My favorite coffee is an oat flat white.': [0.9, 0.1, 0],
      'The garden hose needs a new washer.': [0, 0, 1],
      'I prefer oat milk in my espresso drinks.': [0.8, 0.6, 0],
      'What coffee do I drink?': [1, 0, 0],
    };

    const recalls: StoreRecall[] = [];
    const baseTime = Date.UTC(2026, 3, 1, 9, 0, 0);
    const provider = storeProvider(memory, {
      scopeId: 'conv-1',
      recalls,
      recallLimit: 2,
      now: () => baseTime,
      dense: {
        embed: async (text) => vectors[text] ?? [0, 1, 0],
      },
    });

    const baseContext = { sessionId: 'conv-1', userId: 'user-1', subject: { kind: 'user', id: 'user-1' }, call: 'session' };
    await provider.observe!('user', 'The garden hose needs a new washer.', { ...baseContext, at: baseTime } as never);
    await provider.observe!('user', 'I prefer oat milk in my espresso drinks.', { ...baseContext, at: baseTime + 10_000 } as never);
    await provider.observe!('user', 'My favorite coffee is an oat flat white.', { ...baseContext, at: baseTime + 20_000 } as never);
    expect(remembered).toHaveLength(3);

    const queryAt = Date.UTC(2026, 3, 18, 9, 0, 0);
    const result = await provider.getContext!('What coffee do I drink?', {
      tokenBudget: 2000,
      context: { ...baseContext, at: queryAt } as never,
    });

    expect(result).not.toBeNull();
    expect(result!.items).toHaveLength(2);
    expect(result!.items![0]!.text).toBe('My favorite coffee is an oat flat white.');
    expect(result!.items![1]!.text).toBe('I prefer oat milk in my espresso drinks.');
    expect(result!.items![0]!.speaker).toBe('user');
    expect(result!.contextText).toContain('My favorite coffee is an oat flat white.');
    expect(result!.contextText).not.toContain('garden hose');

    expect(recalls).toHaveLength(1);
    expect(recalls[0]!.candidates).toHaveLength(2);
    expect(recalls[0]!.candidates[0]!.traceId).toBe('t-3');
    expect(recalls[0]!.candidates[0]!.rank).toBe(1);
    expect(recalls[0]!.candidates[0]!.kept).toBe(true);
    expect(recalls[0]!.candidates[1]!.traceId).toBe('t-2');
    expect(recalls[0]!.candidates[1]!.rank).toBe(2);
    expect(recalls[0]!.candidates[1]!.kept).toBe(true);
    expect(recalls[0]!.candidates[0]!.score!).toBeGreaterThan(recalls[0]!.candidates[1]!.score!);

    const detail = storeRecallDetail(recalls[0]!);
    expect(detail?.call).toBe(0);
    expect(detail?.lines.get('t-3')).toBe('My favorite coffee is an oat flat white.');
  });

  it('createOpenAiEmbedder calls the upstream /embeddings endpoint directly', async () => {
    const stub = await startOpenAiStub(() => 'ok', {
      embed: (text) => (text.includes('coffee') ? [1, 0, 0] : [0, 1, 0]),
    });
    try {
      const embed = createOpenAiEmbedder({
        model: 'text-embedding-3-small',
        apiKey: 'test-key',
        baseUrl: stub.url,
      });
      const v1 = await embed('coffee order');
      const v2 = await embed('garden hose');
      expect(v1).toEqual([1, 0, 0]);
      expect(v2).toEqual([0, 1, 0]);
      expect(stub.embeddingCalls).toBe(2);
    } finally {
      await stub.close();
    }
  });
});
