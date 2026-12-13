/**
 * @file personaP1Dense.spec.ts
 * @description Unit tests for the P1-dense persona arm (plain stateless agent() backed by dense cosine-similarity
 * store recall) and storeProvider dense retrieval.
 */
import http from 'node:http';
import { describe, expect, it } from 'vitest';
import { agentMemoryControlProblem } from '../src/core/BenchmarkRunner.js';
import { SetupFaultError } from '../src/core/setupFault.js';
import { driverLabel } from '../src/drivers/agentMemory.js';
import {
  cosineSimilarity,
  createOpenAiEmbedder,
  parseStoreRecallMode,
  storeProvider,
  storeRecallDetail,
  type DenseEmbedUsage,
  type StoreMemory,
  type StoreRecall,
} from '../src/drivers/storeProvider.js';
import { DEFAULT_PAIRS } from '../src/benchmarks/persona/judging.js';
import { armRecordsOf, armsOf, buildReport, RAG_CONTRASTS, type ArmRecords } from '../src/benchmarks/persona/report.js';
import {
  armProblem,
  armRunConfig,
  isGmiPersonaArm,
  isSouledPersonaArm,
  isStorePersonaArm,
  parsePersonaArm,
  PERSONA_ARMS,
  type PersonaRunFile,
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
  it('computes cosineSimilarity accurately including zero vectors and rejects unequal dimensions', () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1, 6);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0, 6);
    expect(cosineSimilarity([1, 0], [-1, 0])).toBeCloseTo(-1, 6);
    expect(cosineSimilarity([0, 0], [1, 2])).toBe(0);
    expect(cosineSimilarity([], [])).toBe(0);
    expect(() => cosineSimilarity([1, 0], [1, 0, 0])).toThrow(/dimension mismatch/);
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

  it('createOpenAiEmbedder calls the upstream /embeddings endpoint directly and reports usage', async () => {
    const stub = await startOpenAiStub(() => 'ok', {
      embed: (text) => (text.includes('coffee') ? [1, 0, 0] : [0, 1, 0]),
    });
    const usages: DenseEmbedUsage[] = [];
    try {
      const embed = createOpenAiEmbedder({
        model: 'text-embedding-3-small',
        apiKey: 'test-key',
        baseUrl: stub.url,
        onUsage: (u) => usages.push(u),
      });
      const v1 = await embed('coffee order');
      const v2 = await embed('garden hose');
      expect(v1).toEqual([1, 0, 0]);
      expect(v2).toEqual([0, 1, 0]);
      expect(stub.embeddingCalls).toBe(2);
      expect(usages).toEqual([
        { tokensIn: 1, estimated: false },
        { tokensIn: 1, estimated: false },
      ]);
    } finally {
      await stub.close();
    }
  });

  it('refuses redirects on embedding requests and never contacts the redirect destination', async () => {
    let targetHits = 0;
    const target = http.createServer((_req, res) => {
      targetHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ embedding: [1, 0] }], usage: { prompt_tokens: 1 } }));
    });
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    const targetPort = (target.address() as { port: number }).port;

    const redirector = http.createServer((_req, res) => {
      res.writeHead(307, { location: `http://127.0.0.1:${targetPort}/v1/embeddings` });
      res.end();
    });
    await new Promise<void>((resolve) => redirector.listen(0, '127.0.0.1', resolve));
    const redirectPort = (redirector.address() as { port: number }).port;

    try {
      const embed = createOpenAiEmbedder({
        model: 'text-embedding-3-small',
        apiKey: 'test-key',
        baseUrl: `http://127.0.0.1:${redirectPort}/v1`,
        maxRetries: 0,
      });
      await expect(embed('secret conversation text')).rejects.toThrow();
      expect(targetHits).toBe(0);
    } finally {
      await new Promise<void>((resolve) => redirector.close(() => resolve()));
      await new Promise<void>((resolve) => target.close(() => resolve()));
    }
  });

  it('fails within the deadline on a stalled embedding response', async () => {
    const stalled = http.createServer((_req, _res) => {
      // Intentionally never respond.
    });
    await new Promise<void>((resolve) => stalled.listen(0, '127.0.0.1', resolve));
    const port = (stalled.address() as { port: number }).port;

    try {
      const embed = createOpenAiEmbedder({
        model: 'text-embedding-3-small',
        apiKey: 'test-key',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        timeoutMs: 80,
        maxRetries: 0,
      });
      await expect(embed('stalled turn')).rejects.toThrow(/timed out/);
    } finally {
      stalled.closeAllConnections();
      await new Promise<void>((resolve) => stalled.close(() => resolve()));
    }
  });

  it('retries transient 503 responses, surfaces 401/insufficient_quota as SetupFaultError, and estimates missing usage', async () => {
    let calls = 0;
    let mode: 'retry-then-ok' | 'auth-refusal' | 'quota-refusal' | 'dim-change' = 'retry-then-ok';
    const server = http.createServer((_req, res) => {
      calls += 1;
      if (mode === 'retry-then-ok') {
        if (calls === 1) {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'overloaded' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        // Omit usage to exercise per-request fallback estimation.
        res.end(JSON.stringify({ data: [{ embedding: [1, 0, 0] }] }));
        return;
      }
      if (mode === 'auth-refusal') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'invalid key', code: 'invalid_api_key' } }));
        return;
      }
      if (mode === 'quota-refusal') {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'out of quota', code: 'insufficient_quota' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ embedding: [1, 0] }], usage: { prompt_tokens: 2 } }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    try {
      const faults: SetupFaultError[] = [];
      const usages: DenseEmbedUsage[] = [];
      const embed = createOpenAiEmbedder({
        model: 'text-embedding-3-small',
        apiKey: 'test-key',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        maxRetries: 2,
        retryBaseDelayMs: 5,
        onSetupFault: (f) => faults.push(f),
        onUsage: (u) => usages.push(u),
      });

      expect(await embed('twelve chars')).toEqual([1, 0, 0]);
      expect(calls).toBe(2);
      expect(usages).toEqual([{ tokensIn: 3, estimated: true }]);

      mode = 'dim-change';
      await expect(embed('dimension change')).rejects.toThrow(/inconsistent vector dimension/);

      mode = 'auth-refusal';
      const beforeAuth = calls;
      await expect(embed('auth fail')).rejects.toBeInstanceOf(SetupFaultError);
      expect(calls).toBe(beforeAuth + 1);

      mode = 'quota-refusal';
      const beforeQuota = calls;
      await expect(embed('quota fail')).rejects.toBeInstanceOf(SetupFaultError);
      expect(calls).toBe(beforeQuota + 1);
      expect(faults).toHaveLength(2);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('rejects dimension changes inside storeProvider and skips embedding on empty-store recall', async () => {
    let embedCalls = 0;
    const memory: StoreMemory = {
      remember: async () => ({ id: `t-${embedCalls}` }),
      recall: async () => [],
      readTrace: async () => undefined,
    };
    const provider = storeProvider(memory, {
      scopeId: 'conv-dim',
      recalls: [],
      dense: {
        embed: async (text) => {
          embedCalls += 1;
          return text === 'short' ? [1, 0] : [1, 0, 0];
        },
      },
    });
    const empty = await provider.getContext!('before any observe', { tokenBudget: 2000 });
    expect(empty).toBeNull();
    expect(embedCalls).toBe(0);

    await provider.observe!('user', 'first turn');
    await expect(provider.observe!('user', 'short')).rejects.toThrow(/dimension mismatch/);
  });

  it('calibrates P1 and P1-dense budgets separately and flags dense-vs-souled embedder mismatches in report', () => {
    const makeRun = (arm: 'P1' | 'P1-dense' | 'P4', opts: { p1Budget?: number; embedderModel?: string }): PersonaRunFile =>
      ({
        version: 'persona-run/1',
        arm,
        config: {
          arm,
          flags: {
            driver: arm === 'P4' ? 'souled' : 'agent',
            ...(opts.embedderModel ? { embedderModel: opts.embedderModel } : {}),
          },
          upstream: 'openai',
          model: 'gpt-4o-mini',
          maxTokens: 300,
          budget: 2000,
          ...(opts.p1Budget !== undefined ? { p1Budget: opts.p1Budget } : {}),
          limit: 20,
          scripts: ['s1'],
        },
        pins: { agentos: '0.21.9', packSha256: 'abc', driverVersion: 'test' },
        instructions: { c1: 'hash' },
        conversations: [
          {
            scriptId: 's1',
            completed: true,
            tries: [
              {
                bookedUsd: 0.01,
                embeddingUsd: 0.001,
                attempts: [],
                turns: [
                  {
                    session: 2,
                    wireMemory: { tokens: 500 },
                    candidates: arm === 'P4' ? { source: 'memoryRecall', dense: 20 } : { source: 'store', recalled: 8 },
                  },
                ],
              },
            ],
          },
        ],
        stopped: null,
      }) as unknown as PersonaRunFile;

    const p1 = armRecordsOf(makeRun('P1', { p1Budget: 1500 }), {
      budget: 2000,
      limit: 20,
      p1Budget: 1500,
      p1DenseBudget: 1700,
    });
    const p1Dense = armRecordsOf(makeRun('P1-dense', { p1Budget: 1700, embedderModel: 'text-embedding-3-large' }), {
      budget: 2000,
      limit: 20,
      p1Budget: 1500,
      p1DenseBudget: 1700,
    });
    const p4 = armRecordsOf(makeRun('P4', { embedderModel: 'text-embedding-3-small' }), {
      budget: 2000,
      limit: 20,
      p1Budget: 1500,
      p1DenseBudget: 1700,
    });

    expect(p1.delivery.configured).toBe(true);
    expect(p1Dense.delivery.configured).toBe(true);
    expect(p1Dense.delivery.embedderModel).toBe('text-embedding-3-large');
    expect(p4.delivery.embedderModel).toBe('text-embedding-3-small');

    const records: ArmRecords = {
      scored: { P1: p1, 'P1-dense': p1Dense, P4: p4 },
    };
    const report = buildReport({
      pack: { cards: [], scripts: [], version: 'persona-pack/1' } as never,
      sealed: {
        version: 'persona-sealed/1',
        stage: 'scored',
        packSha256: 'abc',
        runs: {},
        items: {},
        maskedSpans: {},
      } as never,
      seats: [
        {
          version: 'persona-judge/1',
          seat: { provider: 'openai', model: 'gpt-4o-mini' },
          answers: [],
          costs: { usd: 0, attempts: 0, cachedItems: 0 },
          stopped: null,
        } as never,
      ],
      records,
    });

    expect(report.gates.delivery['P4 vs P1-dense']?.unmatched).toBe(true);
    expect(report.gates.delivery['P4 vs P1-dense']?.unmatchedReason).toMatch(/embedder mismatch/);
    expect(report.gates.delivery['P1-dense vs P1']?.unmatched).toBe(false);
    expect(report.gates.delivery['P1-dense vs P1']?.unmatchedReason).toBeUndefined();
  });
});
