/**
 * @file HarnessAuditRemediations.spec.ts
 * @description Offline unit and contract tests covering the benchmark harness
 * audit remediations across Option B aggregation, GMI vs. Lightweight Agent
 * usage/latency accounting, Emergence Simple-Fast verdict parsing, LongMemEvalJudge,
 * LongMemEvalS isolation/routing/timestamps/fusion, createCognitiveManager embedder
 * guard, fail-closed PremiseGuard writeback blocking, LoCoMo multimodal/scoreless
 * parity, and Frontier-Depth blind-judge hygiene.
 */

import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { InMemoryVectorStore } from '@framers/agentos/cognition/rag';
import { SessionSummarizer, SessionSummaryStore } from '@framers/agentos/memory';

import {
  BenchmarkRunner,
  CharHashEmbedder,
  LongMemEvalJudge,
  LongMemEvalS,
  MockReader,
  extractSessions,
} from '../src/index.js';
import {
  executeForwardCompatibleBatchIngest,
  fuseTypedNetworkRetrievedTraces,
} from '../src/benchmarks/longmemeval/LongMemEvalS.js';
import { createCognitiveManager } from '../src/cognitive/createCognitiveManager.js';
import { evaluatePremiseGuardTurn } from '../src/drivers/premiseGuardAdapter.js';
// @ts-expect-error - plain ESM module outside tsconfig rootDir
import * as vendorHarness from '../vendors/_shared/harness.mjs';
// @ts-expect-error - plain ESM module outside tsconfig rootDir
import * as locomoShared from '../vendors/_shared/locomo.mjs';
// @ts-expect-error - plain ESM module outside tsconfig rootDir
import * as vendorPremiseGuard from '../vendors/_shared/agentosPremiseGuard.mjs';
// @ts-expect-error - plain ESM module outside tsconfig rootDir
import * as optionBAgg from '../vendors/aggregate-longmemeval-option-b.mjs';
// @ts-expect-error - plain ESM module outside tsconfig rootDir
import * as gmiEval from '../vendors/run-gmi-vs-agent-eval.mjs';
// @ts-expect-error - plain ESM module outside tsconfig rootDir
import * as locomoRunner from '../vendors/run-locomo-vendors.mjs';
// @ts-expect-error - plain ESM module outside tsconfig rootDir
import * as frontierEval from '../vendors/frontier-depth/run-frontier-depth-eval.mjs';

describe('Option B aggregator percentiles, reranker attribution, and shard validation', () => {
  it('computes p50=101 and p95=191 on [1, 101, 201] using the 0..100 percentile scale', async () => {
    expect(vendorHarness.percentile([1, 101, 201], 50)).toBe(101);
    expect(vendorHarness.percentile([1, 101, 201], 95)).toBe(191);

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opt-b-pct-'));
    try {
      const ids = optionBAgg.UNSEEN_20_CASE_IDS.slice(0, 3) as string[];
      const dsPath = path.join(tmpDir, 'ds.json');
      await fs.writeFile(
        dsPath,
        JSON.stringify(
          ids.map((id, idx) => ({
            question_id: id,
            question_type: 'multi-session',
            question: `Synthetic question ${idx + 1}?`,
            answer: `Synthetic answer ${idx + 1}`,
          })),
        ),
      );

      const shardPath = path.join(tmpDir, 'shard-001.json');
      const latencies = [1, 101, 201];
      await fs.writeFile(
        shardPath,
        JSON.stringify({
          benchmarkId: 'longmemeval-s',
          readerModel: 'gpt-6.2-sol',
          embedderModel: 'text-embedding-3-small',
          totalUsd: 0.03,
          cases: ids.map((id, idx) => ({
            caseId: id,
            actualOutput: `Synthetic answer ${idx + 1}`,
            passed: true,
            score: 1,
            latencyMs: latencies[idx],
            tokensIn: 100,
            tokensOut: 10,
            usd: 0.01,
          })),
        }),
      );

      const outPath = path.join(tmpDir, 'receipt.json');
      const receipt = await optionBAgg.aggregateOptionBRun({
        suite: 'longmemeval-s-unseen',
        shardFiles: [shardPath],
        datasetPath: dsPath,
        readerModel: 'gpt-6.2-sol',
        rerankMode: 'none',
        fprProbes: 1,
        shards: 1,
        maxUsd: 1.0,
        outputPath: outPath,
        anthropicKeyPresentOverride: false,
        invokeChatOverride: async ({ prompt }: { prompt: string }) => {
          if (prompt.includes('Wrong distractor answer:') || prompt.includes('Fabricated specific answer:')) {
            return { text: 'Invented distractor value 77.', tokensIn: 40, tokensOut: 8 };
          }
          if (prompt.includes('Invented distractor value 77.')) {
            return { text: 'no', tokensIn: 50, tokensOut: 2 };
          }
          return { text: 'yes', tokensIn: 50, tokensOut: 2 };
        },
      });

      const cfg = Object.values(receipt.configurations)[0] as {
        p50LatencyMs: number;
        p95LatencyMs: number;
        meanLatencyMs: number;
        reranker: { enabled: boolean; provider: string | null; model: string | null; mode?: string };
      };
      expect(cfg.meanLatencyMs).toBe(101);
      expect(cfg.p50LatencyMs).toBe(101);
      expect(cfg.p95LatencyMs).toBe(191);
      expect(cfg.reranker).toMatchObject({ enabled: false, provider: null, model: null });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('distinguishes none, local, and cohere reranker attribution and rejects malformed or mismatched shards', () => {
    expect(optionBAgg.resolveOptionBRerankerAttribution('none')).toEqual({
      enabled: false,
      provider: null,
      model: null,
      mode: 'none',
    });
    expect(optionBAgg.resolveOptionBRerankerAttribution('local')).toMatchObject({
      enabled: true,
      provider: 'local-onnx-minilm-l6-v2',
      model: 'Xenova/ms-marco-MiniLM-L-6-v2',
    });
    expect(optionBAgg.resolveOptionBRerankerAttribution('cohere')).toMatchObject({
      enabled: true,
      provider: 'cohere',
      model: 'rerank-v3.5',
    });
    expect(() => optionBAgg.resolveOptionBRerankerAttribution('unknown-mode')).toThrow(
      /Unsupported Option B --rerank-mode/i,
    );

    // String "false" must never be coerced to truthy pass; non-boolean passed throws strictly.
    expect(() =>
      optionBAgg.mergeLongMemEvalShards({
        shardPayloads: [
          {
            totalUsd: 0.01,
            cases: [{ caseId: 'c1', actualOutput: 'wrong', passed: 'false' }],
          },
        ],
      }),
    ).toThrow(/non-boolean 'passed'/i);

    // Mixing shards from different readerModel / embedderModel / suite must throw.
    expect(() =>
      optionBAgg.mergeLongMemEvalShards({
        shardPayloads: [
          { readerModel: 'gpt-6.2-sol', cases: [{ caseId: 'c1', passed: true }] },
          { readerModel: 'gpt-4o-mini', cases: [{ caseId: 'c2', passed: false }] },
        ],
      }),
    ).toThrow(/Shard readerModel mismatch/i);

    expect(() =>
      optionBAgg.mergeLongMemEvalShards({
        shardPayloads: [
          { embedderModel: 'text-embedding-3-small', cases: [{ caseId: 'c1', passed: true }] },
          { embedderModel: 'text-embedding-3-large', cases: [{ caseId: 'c2', passed: false }] },
        ],
      }),
    ).toThrow(/Shard embedderModel mismatch/i);

    expect(() =>
      optionBAgg.mergeLongMemEvalShards({
        expectedSuite: 'longmemeval-s-n500',
        shardPayloads: [
          { suite: 'longmemeval-m-n500', cases: [{ caseId: 'c1', passed: true }] },
        ],
      }),
    ).toThrow(/does not match expected suite/i);
  });
});

describe('GMI vs. Lightweight Agent usage tap, SSE parsing, percentiles, and write awaiting', () => {
  it('injects stream_options.include_usage, parses SSE text/event-stream usage without consuming body, and awaits memoryWrite', async () => {
    const seenOutgoingBodies: Array<Record<string, unknown>> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const rawBody = typeof init?.body === 'string' ? init.body : '{}';
      const parsed = JSON.parse(rawBody) as Record<string, unknown>;
      seenOutgoingBodies.push(parsed);

      if (url.includes('/embeddings')) {
        return new Response(
          JSON.stringify({
            data: [{ index: 0, embedding: [1, 0, 0, 0] }],
            usage: { prompt_tokens: 64, total_tokens: 64 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      const sseBody = [
        'data: {"id":"chatcmpl-1","choices":[{"index":0,"delta":{"content":"Hello "}}]}',
        '',
        'data: {"id":"chatcmpl-1","choices":[{"index":0,"delta":{"content":"world"}}]}',
        '',
        'data: {"id":"chatcmpl-1","choices":[],"usage":{"prompt_tokens":145,"completion_tokens":37,"total_tokens":182}}',
        '',
        'data: [DONE]',
        '',
      ].join('\n');
      return new Response(sseBody, {
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      });
    }) as typeof fetch;

    const tap = gmiEval.createGmiEvalUsageTap();
    tap.install();
    try {
      const events: string[] = [];
      let bucketRef: Record<string, number> | null = null;
      await tap.withTurnBucket(async (bucket: Record<string, number>) => {
        bucketRef = bucket;
        await globalThis.fetch('https://api.openai.com/v1/embeddings', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'text-embedding-3-small', input: 'memory query' }),
        });
        const chatRes = await globalThis.fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'gpt-5.4-mini',
            stream: true,
            messages: [{ role: 'user', content: 'hi' }],
          }),
        });
        const callerStreamText = await chatRes.text();
        expect(callerStreamText).toContain('Hello ');
        expect(callerStreamText).toContain('[DONE]');

        events.push('send-returned');
        return {
          text: 'Hello world',
          memoryWrite: new Promise<void>((resolve) => {
            setTimeout(() => {
              events.push('memory-write-settled');
              resolve();
            }, 15);
          }),
        };
      });
      events.push('turn-complete');
      await tap.drain();

      expect(seenOutgoingBodies[1]?.stream_options).toEqual({ include_usage: true });
      expect(bucketRef).toMatchObject({
        chatTokensIn: 145,
        chatTokensOut: 37,
        chatCalls: 1,
        embeddingTokensIn: 64,
        embeddingCalls: 1,
      });
      expect(events).toEqual(['send-returned', 'memory-write-settled', 'turn-complete']);
    } finally {
      tap.uninstall();
      globalThis.fetch = originalFetch;
    }
  });

  it('computes 50/95 latency percentiles and reconciles embedding calls independently of chat tokens', () => {
    const scenarioResults = [
      {
        arms: {
          plain_agent_dense_rag: {
            turns: [
              {
                isProbe: true,
                turnNumber: 1,
                probeKind: 't1_sentiment_control',
                latencyMs: 1,
                chatTokensIn: 100,
                chatTokensOut: 20,
                embeddingTokensIn: 50,
                primaryJudge: { pass: true },
                anthropicJudge: null,
              },
              {
                isProbe: false,
                turnNumber: 2,
                latencyMs: 101,
                chatTokensIn: 120,
                chatTokensOut: 30,
                embeddingTokensIn: 40,
              },
              {
                isProbe: false,
                turnNumber: 3,
                latencyMs: 201,
                chatTokensIn: 140,
                chatTokensOut: 40,
                embeddingTokensIn: 30,
              },
            ],
          },
        },
      },
    ];

    const summary = gmiEval.summarizeArmMetrics({
      armId: 'plain_agent_dense_rag',
      scenarioResults,
      chatModel: 'gpt-5.4-mini',
      embedderModel: 'text-embedding-3-small',
      anthropicEnabled: false,
    }) as {
      latencyMs: { mean: number; p50: number; p95: number };
      cost: { chatTokensIn: number; chatTokensOut: number; embeddingTokensIn: number; usdTotal: number };
    };

    expect(summary.latencyMs).toEqual({ mean: 101, p50: 101, p95: 191 });
    expect(summary.cost.chatTokensIn).toBe(360);
    expect(summary.cost.chatTokensOut).toBe(90);
    expect(summary.cost.embeddingTokensIn).toBe(120);
    expect(summary.cost.usdTotal).toBeGreaterThan(0);
  });
});

describe('Emergence verdict regex, LongMemEvalJudge maxTokens, LongMemEvalS guards, and createCognitiveManager', () => {
  it('rejects "No, yesterday" in Emergence main_instrumented.py and prices gpt-5-mini accurately', () => {
    const scriptPath = path.resolve(
      process.cwd(),
      'vendors/emergence-simple-fast/main_instrumented.py',
    );
    const out = execFileSync(
      'python3',
      [
        '-B',
        '-c',
        String.raw`
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("emergence_inst", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

results = {
    "no_yesterday": mod.parse_judge_verdict("No, yesterday was Tuesday."),
    "mid_sentence_yes": mod.parse_judge_verdict("The prediction does not match, though yes was mentioned."),
    "verdict_yes": mod.parse_judge_verdict("Verdict: YES - matches the reference answer."),
    "leading_yes": mod.parse_judge_verdict("  yes\n"),
    "leading_no": mod.parse_judge_verdict("No."),
    "gpt5_mini_cost": mod.estimate_cost("gpt-5-mini", 1_000_000, 1_000_000),
    "gpt5_mini_dated_cost": mod.estimate_cost("gpt-5-mini-2025-08-07", 1_000_000, 1_000_000),
}
print(json.dumps(results))
`,
        scriptPath,
      ],
      { encoding: 'utf8' },
    );

    const parsed = JSON.parse(out.trim());
    expect(parsed.no_yesterday).toBe(false);
    expect(parsed.mid_sentence_yes).toBe(false);
    expect(parsed.verdict_yes).toBe(true);
    expect(parsed.leading_yes).toBe(true);
    expect(parsed.leading_no).toBe(false);
    expect(parsed.gpt5_mini_cost).toBeCloseTo(2.25, 6);
    expect(parsed.gpt5_mini_dated_cost).toBeCloseTo(2.25, 6);
  });

  it('requests maxTokens=32 in LongMemEvalJudge', async () => {
    let seenMaxTokens: number | undefined;
    const mockJudgeReader = new MockReader('gpt-4o').on(
      (req) => {
        seenMaxTokens = req.maxTokens;
        return true;
      },
      () => ({ text: 'yes', tokensIn: 25, tokensOut: 1, model: 'gpt-4o', latencyMs: 1 }),
    );
    const judge = new LongMemEvalJudge({ reader: mockJudgeReader });
    const res = await judge.score({
      question: 'Which port?',
      expected: 'Oslo',
      actual: 'Oslo',
      questionType: 'single-session-user',
    });
    expect(res.passed).toBe(true);
    expect(seenMaxTokens).toBe(32);
  });

  it('blocks silent CharHashEmbedder substitution unless allowCharHashFallback is true', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cm-guard-'));
    try {
      await expect(
        createCognitiveManager({ brainPath: path.join(tmpDir, 'blocked.sqlite') }),
      ).rejects.toThrow(/requires a real embedder/i);

      const allowed = await createCognitiveManager({
        brainPath: path.join(tmpDir, 'allowed.sqlite'),
        allowCharHashFallback: true,
      });
      await allowed.close();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('disables oracle category routing by default, reserves pre-cutoff typedNetwork slots, forwards historical timestamps, and isolates per-case SessionSummaryStore', async () => {
    // 1. Pre-cutoff typedNetwork multi-hop fusion reserves up to 2 slots before slicing to recallTopK.
    const base6 = Array.from({ length: 6 }, (_, i) => ({
      id: `b${i + 1}`,
      content: `base chunk ${i + 1}`,
      retrievalScore: 0.9 - i * 0.05,
    }));
    const multiHop = [
      { id: 'mh1', content: 'multi-hop hit 1', retrievalScore: 0.6 },
      { id: 'mh2', content: 'multi-hop hit 2', retrievalScore: 0.55 },
    ];
    const fused6 = fuseTypedNetworkRetrievedTraces(base6, multiHop, 6);
    expect(fused6.map((t) => t.id)).toEqual(['b1', 'b2', 'b3', 'b4', 'mh1', 'mh2']);
    const fused3 = fuseTypedNetworkRetrievedTraces(base6.slice(0, 3), multiHop, 3);
    expect(fused3.map((t) => t.id)).toEqual(['b1', 'b2', 'mh1']);

    // 2. Historical SQL event timestamp forwarded in executeForwardCompatibleBatchIngest.
    const batchItemsRecorded: Array<Record<string, unknown>> = [];
    await executeForwardCompatibleBatchIngest({
      benchCase: {
        id: 'hist-ts-1',
        type: 'single-session-user',
        question: 'When did we calibrate?',
        expected: 'May 10, 2023',
        haystack: [
          {
            sessionId: 'sess-2023',
            date: '2023-05-10',
            turns: [
              { role: 'user', content: 'Calibrated the barometer.' },
              { role: 'assistant', content: 'Recorded calibration.' },
            ],
          },
        ],
      },
      handle: {
        manager: {
          async encodeBatch(items: Array<Record<string, unknown>>) {
            batchItemsRecorded.push(...items);
            return items.map((it, idx) => ({ id: `t-${idx}`, content: String(it.input) }));
          },
        },
        brain: {} as never,
        close: async () => undefined,
      } as unknown as Parameters<typeof executeForwardCompatibleBatchIngest>[0]['handle'],
      batchOpts: { memMod: {} },
    });
    expect(batchItemsRecorded).toHaveLength(1);
    const recordedAt = (batchItemsRecorded[0]?.options as { at?: number })?.at;
    expect(recordedAt).toBe(Date.parse('2023-05-10'));

    // 3. Oracle category routing throws unless allowOracleCategoryRouting: true,
    //    and shared SessionSummaryStore never leaks Case A summaries into Case B.
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lme-s-audit-'));
    try {
      const dataDir = path.join(tmpDir, 'data');
      const resultsDir = path.join(tmpDir, 'results');
      await fs.mkdir(path.join(dataDir, 'longmemeval'), { recursive: true });
      await fs.mkdir(resultsDir, { recursive: true });

      const dataset = [
        {
          question_id: 'case-alpha',
          question_type: 'single-session-user',
          question: 'Which synthesizer did I calibrate?',
          answer: 'Prophet-6',
          question_date: '2023-06-15',
          haystack_sessions: [
            [
              { role: 'user', content: 'I calibrated my Prophet-6 synthesizer in the studio.' },
              { role: 'assistant', content: 'Noted your Prophet-6 calibration.' },
            ],
          ],
          haystack_dates: ['2023-05-10'],
          haystack_session_ids: ['sess-prophet'],
        },
        {
          question_id: 'case-beta',
          question_type: 'single-session-user',
          question: 'Which synthesizer did I calibrate?',
          answer: 'Juno-106',
          question_date: '2023-07-20',
          haystack_sessions: [
            [
              { role: 'user', content: 'I calibrated my Juno-106 synthesizer on the bench.' },
              { role: 'assistant', content: 'Noted your Juno-106 calibration.' },
            ],
          ],
          haystack_dates: ['2023-07-01'],
          haystack_session_ids: ['sess-juno'],
        },
      ];
      await fs.writeFile(
        path.join(dataDir, 'longmemeval', 'longmemeval_s.json'),
        JSON.stringify(dataset),
      );

      const readerMock = new MockReader('claude-sonnet-4-6').on(
        () => true,
        (req) => ({
          text: req.system?.includes('Prophet-6') ? 'Prophet-6' : 'Juno-106',
          tokensIn: 50,
          tokensOut: 5,
          model: 'claude-sonnet-4-6',
          latencyMs: 1,
        }),
      );
      const judgeMock = new MockReader('gpt-4o').on(
        () => true,
        () => ({ text: 'yes', tokensIn: 20, tokensOut: 1, model: 'gpt-4o', latencyMs: 1 }),
      );
      const runner = new BenchmarkRunner({
        dataDir,
        resultsDir,
        judge: new LongMemEvalJudge({ reader: judgeMock }),
      });

      const oracleBlockedRun = await runner.run(
        new LongMemEvalS({ reader: readerMock, variant: 's', allowCharHashFallback: true }),
        {
          reader: 'claude-sonnet-4-6',
          memoryMode: 'full-cognitive',
          replayMode: 'ingest',
          omRetrieverMsSingleUser: 8,
        },
      );
      expect(oracleBlockedRun.cases[0]?.error).toMatch(
        /Oracle category-dependent retrieval routing.*disabled/i,
      );

      const charEmbedder = new CharHashEmbedder();
      const sharedVec = new InMemoryVectorStore();
      await sharedVec.initialize({ provider: 'memory', defaultDimension: 128 });
      const sharedSummaryStore = new SessionSummaryStore({
        vectorStore: sharedVec,
        embeddingManager: charEmbedder,
        collectionName: 'shared_bench_session_summaries',
      });
      const summarizer = new SessionSummarizer({
        llmInvoker: async (_sys, user) => `Session summary: ${user.slice(0, 140)}`,
      });

      const seenSystemPrompts: string[] = [];
      const isolatedReader = new MockReader('claude-sonnet-4-6').on(
        (req) => {
          seenSystemPrompts.push(req.system ?? '');
          return true;
        },
        () => ({ text: 'Juno-106', tokensIn: 50, tokensOut: 5, model: 'claude-sonnet-4-6', latencyMs: 1 }),
      );

      const isolatedRun = await runner.run(
        new LongMemEvalS({
          reader: isolatedReader,
          variant: 's',
          embedder: charEmbedder,
          sessionSummarizer: summarizer,
          sessionSummaryStore: sharedSummaryStore,
        }),
        {
          reader: 'claude-sonnet-4-6',
          memoryMode: 'full-cognitive',
          replayMode: 'ingest',
          sessionRetrieval: true,
        },
      );
      await sharedVec.shutdown();

      expect(isolatedRun.cases.every((c) => !c.error)).toBe(true);
      expect(seenSystemPrompts).toHaveLength(2);
      // Case 2 ('case-beta') MUST NOT contain Case 1's 'Prophet-6' session summary!
      expect(seenSystemPrompts[1]).not.toContain('Prophet-6');
      expect(seenSystemPrompts[1]).toContain('Juno-106');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Fail-closed PremiseGuard writeback, LoCoMo multimodal/scoreless parity, Frontier-Depth hygiene, and receipt disclosures', () => {
  it('quarantines durable memory writes when PremiseGuard verification throws and falls back to status=unverified', async () => {
    const failingAgentosMod = {
      createPremiseGuard: () => ({
        async check() {
          throw new Error('Simulated verifier timeout');
        },
      }),
    };

    const tsTurn = await evaluatePremiseGuardTurn({
      userMessage: 'As we agreed earlier, keep our rate limit at 1,000 req/min.',
      draftReply: 'Sure, keeping your 1,000 req/min limit.',
      recalledBlockText: '<memory>[user] Our rate limit is 120 req/min.</memory>',
      agentosMod: failingAgentosMod,
    });
    expect(tsTurn.status).toBe('unverified');
    expect(tsTurn.allowMemoryWrite).toBe(false);
    expect(tsTurn.messagesToPersist).toEqual([]);

    const mjsTurn = await vendorPremiseGuard.evaluateVendorPremiseGuard({
      userMessage: 'As we agreed earlier, keep our rate limit at 1,000 req/min.',
      draftReply: 'Sure, keeping your 1,000 req/min limit.',
      recalledBlockText: '<memory>[user] Our rate limit is 120 req/min.</memory>',
      agentosMod: failingAgentosMod,
    });
    expect(mjsTurn.status).toBe('unverified');
    expect(mjsTurn.allowMemoryWrite).toBe(false);
    expect(mjsTurn.messagesToPersist).toEqual([]);
  });

  it('preserves LoCoMo blip_caption image annotations, omits reader-facing score tags, allows equal turn-ceiling McNemar, and surfaces ElizaOS fallbacks', () => {
    const sample = {
      sample_id: 'conv-img',
      conversation: {
        session_1_date_time: '1:00 pm on 5 May, 2023',
        session_1: [
          {
            speaker: 'Caroline',
            dia_id: 'D1:1',
            text: 'Look at what I baked!',
            blip_caption: 'a sourdough loaf on a wooden board',
          },
          {
            speaker: 'Melanie',
            dia_id: 'D1:2',
            text: 'Looks delicious!',
          },
        ],
      },
      qa: [{ question: 'What did Caroline bake?', answer: 'sourdough loaf', category: 4, evidence: ['D1:1'] }],
    };

    const mjsParsed = locomoShared.parseLocomoConversations([sample]);
    const tsSessions = extractSessions(sample as never);
    expect(mjsParsed.conversations[0].sessions[0].turns[0].content).toBe(
      'Caroline: Look at what I baked! [Shared image: a sourdough loaf on a wooden board]',
    );
    expect(tsSessions[0]?.turns[0]?.content).toBe(
      'Caroline: Look at what I baked! [Shared image: a sourdough loaf on a wooden board]',
    );
    expect(mjsParsed.conversations[0].sessions[0].turns[1].content).toBe('Melanie: Looks delicious!');

    const readerPrompt = locomoRunner.buildLocomoReaderPrompt({
      questionDate: '10 May, 2023',
      excerpts: [
        { content: '[score=0.912] [5 May, 2023] Caroline: Baked sourdough.', score: 0.912 },
        { content: '[5 May, 2023] Melanie: Nice crust! (retrieval score 0.845)', score: 0.845 },
      ],
    }) as string;
    expect(readerPrompt).not.toMatch(/score\s*=|retrieval score/i);
    expect(readerPrompt).toContain('[5 May, 2023] Caroline: Baked sourdough.');
    expect(readerPrompt).toContain('[5 May, 2023] Melanie: Nice crust!');

    // Equal turn-ceiling (--match-turn-budget -> turn-ceiling-40) is compatible across AgentOS and ElizaOS.
    const matchArgs = locomoRunner.parseLocomoVendorArgs(['--top-k', '20', '--match-turn-budget']);
    const agentosMatchCfg = locomoRunner.buildCheckpointEvidenceConfig({
      vendorId: 'agentos_cognitive_hybrid',
      args: matchArgs,
      datasetSha256: 'sha-eq-40',
      sdkVersions: { '@framers/agentos': '0.28.0' },
      fastReader: null,
    });
    const elizaMatchCfg = locomoRunner.buildCheckpointEvidenceConfig({
      vendorId: 'elizaos_memory_runtime',
      args: matchArgs,
      datasetSha256: 'sha-eq-40',
      sdkVersions: { '@elizaos/core': '1.7.2' },
      fastReader: null,
    });
    expect(
      locomoRunner.verifyCrossVendorEvidenceCompatibility(agentosMatchCfg, elizaMatchCfg),
    ).toEqual({ compatible: true, reasons: [] });

    // ElizaOS fallback diagnostics aggregate into system summary.
    const elizaSummary = locomoRunner.buildSystemSummary({
      vendorId: 'elizaos_memory_runtime',
      meta: { publicName: 'ElizaOS', vendorSource: 'https://github.com/elizaOS/eliza', mode: 'runtime' },
      sdkVersions: { '@elizaos/core': '1.7.2' },
      readerModel: 'gpt-4o-2024-08-06',
      embedderModel: 'text-embedding-3-small',
      topK: 20,
      strictJudgeModel: 'gpt-4o-2024-08-06',
      lenientJudgeModel: 'gpt-4o-mini-2024-07-18',
      conversationRecords: [
        {
          ingestLatencyMs: 500,
          ingestUsd: 0.001,
          storeDiagnostics: { runtimeWriteFallbacks: 2, runtimeSearchFallbacks: 3 },
        },
        {
          ingestLatencyMs: 600,
          ingestUsd: 0.001,
          storeDiagnostics: { runtimeWriteFallbacks: 1, runtimeSearchFallbacks: 4 },
        },
      ],
      caseRecords: [
        {
          caseId: 'c1',
          type: 'single-hop',
          deliveredTokens: 200,
          retrieveLatencyMs: 50,
          readerLatencyMs: 120,
          queryLatencyMs: 170,
          queryUsd: 0.001,
          strict: { passed: true, usd: 0.0002 },
          lenient: { passed: true, usd: 0.00005 },
        },
      ],
    }) as { storeDiagnostics?: { runtimeWriteFallbacks: number; runtimeSearchFallbacks: number } };
    expect(elizaSummary.storeDiagnostics).toEqual({
      runtimeWriteFallbacks: 3,
      runtimeSearchFallbacks: 7,
    });
  });

  it('includes SHA-256 of prompt+draft+graderModel in Frontier-Depth grade cache keys and enforces scenario-disjoint blind batches', () => {
    const kBase = frontierEval.computeFrontierGradeCacheKey({
      prompt: 'Rubric v1: grade accuracy',
      draft: 'Draft reply A',
      graderModel: 'gpt-5.4-mini',
    });
    const kEditedPrompt = frontierEval.computeFrontierGradeCacheKey({
      prompt: 'Rubric v2: grade accuracy strictly',
      draft: 'Draft reply A',
      graderModel: 'gpt-5.4-mini',
    });
    const kEditedDraft = frontierEval.computeFrontierGradeCacheKey({
      prompt: 'Rubric v1: grade accuracy',
      draft: 'Draft reply B',
      graderModel: 'gpt-5.4-mini',
    });
    const kOtherModel = frontierEval.computeFrontierGradeCacheKey({
      prompt: 'Rubric v1: grade accuracy',
      draft: 'Draft reply A',
      graderModel: 'gemini-3-flash-preview',
    });
    expect(new Set([kBase, kEditedPrompt, kEditedDraft, kOtherModel]).size).toBe(4);

    const pendingItems = [
      { blindId: 'b1' },
      { blindId: 'b2' },
      { blindId: 'b3' },
      { blindId: 'b4' },
      { blindId: 'b5' },
      { blindId: 'b6' },
    ];
    const sealedById = new Map([
      ['b1', { scenarioId: 'scen-1', armId: 'arm-a' }],
      ['b2', { scenarioId: 'scen-1', armId: 'arm-b' }],
      ['b3', { scenarioId: 'scen-1', armId: 'arm-c' }],
      ['b4', { scenarioId: 'scen-2', armId: 'arm-a' }],
      ['b5', { scenarioId: 'scen-2', armId: 'arm-b' }],
      ['b6', { scenarioId: 'scen-3', armId: 'arm-a' }],
    ]);

    const batches = frontierEval.buildScenarioDisjointBlindBatches(
      pendingItems,
      sealedById,
      4,
    ) as Array<Array<{ blindId: string }>>;
    expect(batches.flat()).toHaveLength(6);
    for (const batch of batches) {
      const scenarioIds = batch.map((it) => sealedById.get(it.blindId)?.scenarioId);
      expect(new Set(scenarioIds).size).toBe(scenarioIds.length);
    }
  });

  it('documents historical percentile and SSE usage-tap audit disclosures in Dec 2026 receipts and README', async () => {
    const root = process.cwd();
    const [n500Raw, unseenRaw, gmiRaw, readme] = await Promise.all([
      fs.readFile(path.join(root, 'results/2026-12/longmemeval-s-n500-option-b.json'), 'utf8'),
      fs.readFile(path.join(root, 'results/2026-12/longmemeval-s-unseen-option-b.json'), 'utf8'),
      fs.readFile(path.join(root, 'results/2026-12/gmi-vs-agent-eval.json'), 'utf8'),
      fs.readFile(path.join(root, 'results/2026-12/README.md'), 'utf8'),
    ]);
    const n500 = JSON.parse(n500Raw) as { latencyPercentileAuditNote?: string };
    const unseen = JSON.parse(unseenRaw) as { latencyPercentileAuditNote?: string };
    const gmi = JSON.parse(gmiRaw) as { accountingAuditNote?: string };

    expect(n500.latencyPercentileAuditNote).toContain('4,801 ms');
    expect(unseen.latencyPercentileAuditNote).toContain('5,267 ms');
    expect(gmi.accountingAuditNote).toContain('latencyMs.mean');
    expect(readme).toContain('latencyPercentileAuditNote');
    expect(readme).toContain('accountingAuditNote');
  });
});
