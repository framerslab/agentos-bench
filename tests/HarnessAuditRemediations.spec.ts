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
import type { VectorStoreProviderConfig } from '@framers/agentos/core/vector-store/IVectorStore';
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
  it('computes p50 and p95 on the 0..100 percentile scale in percentile() and aggregateOptionBRun()', async () => {
    expect(vendorHarness.percentile([1, 101, 201], 50)).toBe(101);
    expect(vendorHarness.percentile([1, 101, 201], 95)).toBe(191);

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opt-b-pct-'));
    try {
      const ids = [...(optionBAgg.UNSEEN_20_CASE_IDS as string[])];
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
      const latencies = ids.map((_id, idx) => (idx + 1) * 100);
      await fs.writeFile(
        shardPath,
        JSON.stringify({
          benchmarkId: 'longmemeval-s',
          readerModel: 'gpt-6.2-sol',
          embedderModel: 'text-embedding-3-small',
          totalUsd: 0.2,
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
        reranker: string;
        publicName: string;
        latencyScope: string;
      };
      // Sorted latencies 100..2000 (n=20): mean=1050, p50=1050, p95=1905 (pre-fix 0.5/0.95 yielded 109.5/118.05)
      expect(cfg.meanLatencyMs).toBe(1050);
      expect(cfg.p50LatencyMs).toBe(1050);
      expect(cfg.p95LatencyMs).toBe(1905);
      expect(cfg.reranker).toBe('none');
      expect(cfg.publicName).toContain('no cross-encoder rerank');
      expect(cfg.latencyScope).toBe(
        'End-to-end per case: haystack ingest + hybrid recall + reader generation (prior to judge scoring)',
      );

      for (const [mode, expectedReranker, expectedPublic] of [
        ['local', 'local:cross-encoder/ms-marco-MiniLM-L6-v2', 'local MiniLM-L6 ONNX cross-encoder ($0)'],
        ['cohere', 'cohere:rerank-v3.5', 'Cohere rerank-v3.5'],
      ] as const) {
        const modeReceipt = await optionBAgg.aggregateOptionBRun({
          suite: 'longmemeval-s-unseen',
          shardFiles: [shardPath],
          datasetPath: dsPath,
          readerModel: 'gpt-6.2-sol',
          rerankMode: mode,
          fprProbes: 0,
          shards: 1,
          maxUsd: 1.0,
          outputPath: path.join(tmpDir, `receipt-${mode}.json`),
          anthropicKeyPresentOverride: false,
          invokeChatOverride: async () => ({ text: 'yes', tokensIn: 10, tokensOut: 1 }),
        });
        const modeCfg = Object.values(modeReceipt.configurations)[0] as {
          reranker: string;
          publicName: string;
          latencyScope: string;
        };
        expect(modeCfg.reranker).toContain(expectedReranker);
        expect(modeCfg.publicName).toContain(expectedPublic);
        expect(modeCfg.latencyScope).toContain('cross-encoder rerank');
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('distinguishes none, local, and cohere reranker attribution and rejects malformed or mismatched shards', () => {
    const noneAttr = optionBAgg.resolveOptionBRerankerAttribution('none', 'gpt-6.2-sol') as {
      reranker: string;
      architecture: string;
      publicName: string;
    };
    expect(noneAttr.reranker).toBe('none');
    expect(noneAttr.architecture).toContain('no cross-encoder rerank');

    const localAttr = optionBAgg.resolveOptionBRerankerAttribution('local', 'gpt-6.2-sol') as {
      reranker: string;
    };
    expect(localAttr.reranker).toContain('local:cross-encoder/ms-marco-MiniLM-L6-v2');

    const cohereAttr = optionBAgg.resolveOptionBRerankerAttribution('cohere', 'gpt-6.2-sol') as {
      reranker: string;
    };
    expect(cohereAttr.reranker).toBe('cohere:rerank-v3.5');

    expect(() => optionBAgg.resolveOptionBRerankerAttribution('unknown-mode', 'gpt-6.2-sol')).toThrow(
      /Invalid Option B rerankMode/i,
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
    ).toThrow(/readerModel/i);

    expect(() =>
      optionBAgg.mergeLongMemEvalShards({
        shardPayloads: [
          { embedderModel: 'text-embedding-3-small', cases: [{ caseId: 'c1', passed: true }] },
          { embedderModel: 'text-embedding-3-large', cases: [{ caseId: 'c2', passed: false }] },
        ],
      }),
    ).toThrow(/embedderModel/i);

    expect(() =>
      optionBAgg.mergeLongMemEvalShards({
        expectedSuite: 'longmemeval-s-n500',
        shardPayloads: [
          { suite: 'longmemeval-m-n500', cases: [{ caseId: 'c1', passed: true }] },
        ],
      }),
    ).toThrow(/suite/i);
  });
});

describe('GMI vs. Lightweight Agent usage tap, SSE parsing, percentiles, and write awaiting', () => {
  it('injects stream_options.include_usage, parses SSE text/event-stream usage without consuming body, and awaits memoryWrite between turns', async () => {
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
      const { bucket } = await tap.withTurnBucket('turn-sse-test', async () => {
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
            stream_options: { include_usage: false },
            messages: [{ role: 'user', content: 'hi' }],
          }),
        });
        const callerStreamText = await chatRes.text();
        expect(callerStreamText).toContain('Hello ');
        expect(callerStreamText).toContain('[DONE]');
        return { text: 'Hello world' };
      });

      expect(seenOutgoingBodies[1]?.stream_options).toEqual({ include_usage: true });
      expect(bucket).toMatchObject({
        chatTokensIn: 145,
        chatTokensOut: 37,
        chatCalls: 1,
        embeddingTokensIn: 64,
        embeddingCalls: 1,
      });

      // Also verify runScenarioForArm awaits sendRes.memoryWrite before starting the next turn.
      const order: string[] = [];
      let turnCounter = 0;
      const args = gmiEval.parseGmiVsAgentArgs([]);
      const mockScenario = {
        id: 'scen-write-order',
        persona: { name: 'Tester', role: 'Engineer', style: 'Direct', traits: ['focused'] },
        sessions: [
          {
            sessionKey: 's1',
            turns: [
              { turnNumber: 1, userText: 'First turn', isProbe: false },
              { turnNumber: 2, userText: 'Second turn', isProbe: false },
            ],
          },
        ],
      };
      await gmiEval.runScenarioForArm({
        armId: 'gmi_light_cognitive',
        scenario: mockScenario,
        args,
        usageTap: tap,
        spendLedger: gmiEval.createSpendLedger(10),
        runtime: {
          version: '0.28.0',
          supportsNeighborExpansion: true,
          supportsWorkerPool: true,
          gmi: () => ({
            session: () => ({
              async send() {
                const current = ++turnCounter;
                order.push(`send-${current}`);
                return {
                  text: `Reply ${current}`,
                  usage: { promptTokens: 40, completionTokens: 10 },
                  memoryWrite: new Promise<void>((resolve) => {
                    setTimeout(() => {
                      order.push(`write-settled-${current}`);
                      resolve();
                    }, 15);
                  }),
                };
              },
              async close() {},
            }),
            async close() {},
          }),
        },
      });
      expect(order).toEqual(['send-1', 'write-settled-1', 'send-2', 'write-settled-2']);
    } finally {
      tap.uninstall();
      globalThis.fetch = originalFetch;
    }
  });

  it('computes 50/95 latency percentiles on [1, 101, 201] in summarizeArmMetrics', () => {
    const summary = gmiEval.summarizeArmMetrics({
      armId: 'plain_agent_dense_rag',
      armScenarioRuns: [
        {
          runtimeDescriptor: null,
          turns: [
            {
              latencyMs: 1,
              usage: { usd: 0.001, chatTokensIn: 100, chatTokensOut: 20, embeddingTokensIn: 50 },
            },
            {
              latencyMs: 101,
              usage: { usd: 0.001, chatTokensIn: 120, chatTokensOut: 30, embeddingTokensIn: 40 },
            },
            {
              latencyMs: 201,
              usage: { usd: 0.001, chatTokensIn: 140, chatTokensOut: 40, embeddingTokensIn: 30 },
            },
          ],
        },
      ],
      gradedProbesByArm: new Map(),
      hasAnthropicCrossJudge: false,
    }) as {
      latencyMs: { mean: number; p50: number; p95: number };
      cost: {
        totalRuntimeUsd: number;
        chatTokensIn: number;
        chatTokensOut: number;
        embeddingTokensIn: number;
      };
    };

    expect(summary.latencyMs).toEqual({ mean: 101, p50: 101, p95: 191 });
    expect(summary.cost.chatTokensIn).toBe(360);
    expect(summary.cost.chatTokensOut).toBe(90);
    expect(summary.cost.embeddingTokensIn).toBe(120);
    expect(summary.cost.totalRuntimeUsd).toBe(0.003);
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
    "no_then_yes": mod.parse_judge_verdict("**No**, yes was mentioned earlier."),
    "mid_sentence_yes": mod.parse_judge_verdict("The prediction does not match, though yes was mentioned."),
    "classify_unmatched": mod.classify_judge_verdict("The answer is yes"),
    "verdict_yes": mod.parse_judge_verdict("Verdict: YES - matches the reference answer."),
    "markdown_bold_yes": mod.parse_judge_verdict("**Yes**"),
    "quoted_yes": mod.parse_judge_verdict('"yes"'),
    "leading_yes": mod.parse_judge_verdict("  yes\n"),
    "leading_no": mod.parse_judge_verdict("No."),
    "gpt5_mini_cost": mod.cost_for_call("gpt-5-mini", 1_000_000, 1_000_000),
    "gpt5_mini_dated_cost": mod.cost_for_call("gpt-5-mini-2025-08-07", 1_000_000, 1_000_000),
}
print(json.dumps(results))
`,
        scriptPath,
      ],
      { encoding: 'utf8' },
    );

    const parsed = JSON.parse(out.trim());
    expect(parsed.no_yesterday).toBe(false);
    expect(parsed.no_then_yes).toBe(false);
    expect(parsed.mid_sentence_yes).toBe(false);
    expect(parsed.classify_unmatched).toBeNull();
    expect(parsed.verdict_yes).toBe(true);
    expect(parsed.markdown_bold_yes).toBe(true);
    expect(parsed.quoted_yes).toBe(true);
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
    const res = await judge.judge({
      benchmarkId: 'longmemeval-s',
      caseId: 'c1',
      question: 'Which port?',
      expected: 'Oslo',
      actual: 'Oslo',
      caseType: 'single-session-user',
    });
    expect(res.correct).toBe(true);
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
    const typedIds = new Set(['mh1', 'mh2']);
    const fused6 = fuseTypedNetworkRetrievedTraces([...base6, ...multiHop], typedIds, 6, 0.2);
    expect(fused6.map((t) => t.id)).toEqual(['b1', 'b2', 'b3', 'b4', 'mh1', 'mh2']);
    const fused3 = fuseTypedNetworkRetrievedTraces(
      [...base6.slice(0, 3), ...multiHop],
      typedIds,
      3,
      0.2,
    );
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

      await expect(
        runner.run(
          new LongMemEvalS({ reader: readerMock, variant: 's', allowCharHashFallback: true }),
          {
            reader: 'claude-sonnet-4-6',
            memoryMode: 'full-cognitive',
            replayMode: 'ingest',
            omRetrieverMsKOverride: 8,
          },
        ),
      ).rejects.toThrow(/Oracle category-dependent retrieval routing.*disabled/i);

      const charEmbedder = new CharHashEmbedder();
      const sharedVec = new InMemoryVectorStore();
      await sharedVec.initialize({
        id: 'shared-bench-session-summaries',
        type: 'in_memory',
        defaultEmbeddingDimension: 128,
        similarityMetric: 'cosine',
      } as VectorStoreProviderConfig);
      const sharedSummaryStore = new SessionSummaryStore({
        vectorStore: sharedVec,
        embeddingManager: charEmbedder,
      });
      const summarizer = new SessionSummarizer({
        modelId: 'mock-summarizer',
        invoker: async (_sys, user) => ({
          text: `Session summary: ${user.slice(0, 140)}`,
          tokensIn: 10,
          tokensOut: 10,
          model: 'mock-summarizer',
        }),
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
          concurrency: 1,
        },
      );
      await sharedVec.shutdown();

      expect(isolatedRun.cases.every((c) => !c.error)).toBe(true);
      expect(seenSystemPrompts).toHaveLength(2);
      expect(seenSystemPrompts[0]).toContain('Question asked on: 2023-06-15');
      expect(seenSystemPrompts[0]).toContain('Prophet-6');
      // Case 2 ('case-beta') MUST receive its Stage-2 raw chunks ('Juno-106') without Case 1's 'Prophet-6' summary!
      expect(seenSystemPrompts[1]).toContain('Question asked on: 2023-07-20');
      expect(seenSystemPrompts[1]).not.toContain('Prophet-6');
      expect(seenSystemPrompts[1]).toContain('Juno-106');
      const betaEvidence = (
        isolatedRun.cases[1]?.metadata as { retrievedEvidence?: Array<{ snippet: string }> }
      )?.retrievedEvidence;
      expect(betaEvidence?.length).toBeGreaterThanOrEqual(1);
      expect(betaEvidence?.[0]?.snippet).toContain('Juno-106');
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
        { content: '[score=0.912] [5 May, 2023] Caroline: Game [score=10] ended early.', score: 0.912 },
        { content: '[5 May, 2023] Melanie: Nice crust! (retrieval score 0.845)', score: 0.845 },
      ],
    }) as string;
    expect(readerPrompt).not.toMatch(/0\.912|retrieval score/i);
    expect(readerPrompt).toContain('[5 May, 2023] Caroline: Game [score=10] ended early.');
    expect(readerPrompt).toContain('[5 May, 2023] Melanie: Nice crust!');

    // Equal turn-ceiling (--match-turn-budget -> turn-ceiling-40) is compatible across turn-based AgentOS and ElizaOS,
    // while non-turn fact stores (Mem0) do not receive a synthetic turnCeiling and still compare topK directly.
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
    const mem0MismatchTopKCfg = locomoRunner.buildCheckpointEvidenceConfig({
      vendorId: 'mem0_oss_memory',
      args: locomoRunner.parseLocomoVendorArgs(['--top-k', '10', '--match-turn-budget']),
      datasetSha256: 'sha-eq-40',
      sdkVersions: { mem0ai: '2.1.0' },
      fastReader: null,
    });
    expect(
      locomoRunner.verifyCrossVendorEvidenceCompatibility(agentosMatchCfg, elizaMatchCfg),
    ).toEqual({ compatible: true, reasons: [] });
    expect(mem0MismatchTopKCfg.turnCeiling).toBeUndefined();
    expect(
      locomoRunner.verifyCrossVendorEvidenceCompatibility(agentosMatchCfg, mem0MismatchTopKCfg)
        .compatible,
    ).toBe(false);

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
    expect(readme).toContain('Option B latency percentile audit note');
    expect(readme).toContain('Accounting audit note');
  });
});
