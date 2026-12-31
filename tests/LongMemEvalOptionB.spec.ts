/**
 * @file LongMemEvalOptionB.spec.ts
 * @description Offline unit and contract tests for Deliverable 3:
 * - Contiguous sharding & offset slicing (`parseShardSpec`, `selectConfiguredCases`)
 * - Cache-key backward compatibility & `--rerank local` / neighbor / temporal partitioning
 * - Forward-compatible `encodeBatch` + `2x1` ONNX worker pool + neighbor/temporal activation
 * - Shard merging, missing-case denominator policy, dual-judge + 50-probe FPR aggregation,
 *   and `agentos-bench-receipt/2026-12.2` receipt emission (`aggregate-longmemeval-option-b.mjs`)
 * - `.github/workflows/longmemeval-option-b.yml` CI workflow guards
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  computeCaseRunKeyParts,
  parseShardSpec,
  resolveRunConfig,
  selectConfiguredCases,
} from '../src/core/BenchmarkRunner.js';
import { getOrCreateSharedRecallReranker } from '../src/cognitive/createCognitiveManager.js';
import { executeForwardCompatibleBatchIngest } from '../src/benchmarks/longmemeval/LongMemEvalS.js';
import type { BenchCase } from '../src/core/IBenchmark.js';
// @ts-expect-error - plain ESM module outside tsconfig rootDir
import * as optionBAgg from '../vendors/aggregate-longmemeval-option-b.mjs';

describe('BenchmarkRunner contiguous sharding & cache-key invariants', () => {
  it('partitions 500 cases across 10 and 20 shards disjointly and preserves exact order', () => {
    const cases500 = Array.from({ length: 500 }, (_, i) => ({ id: `case-${i}` }));

    for (const total of [10, 20]) {
      const merged: Array<{ id: string }> = [];
      for (let idx = 1; idx <= total; idx += 1) {
        const spec = parseShardSpec(`${idx}/${total}`);
        const slice = selectConfiguredCases(cases500, { shard: spec });
        expect(slice).toHaveLength(500 / total);
        merged.push(...slice);
      }
      expect(merged).toEqual(cases500);
    }

    // Uneven count (7 items across 3 shards -> 2 + 2 + 3 = 7)
    const uneven = Array.from({ length: 7 }, (_, i) => i);
    const s1 = selectConfiguredCases(uneven, { shard: { index: 1, total: 3 } });
    const s2 = selectConfiguredCases(uneven, { shard: { index: 2, total: 3 } });
    const s3 = selectConfiguredCases(uneven, { shard: { index: 3, total: 3 } });
    expect([s1.length, s2.length, s3.length]).toEqual([2, 2, 3]);
    expect([...s1, ...s2, ...s3]).toEqual(uneven);

    // Offset + sampleN + shard composition
    const composed = selectConfiguredCases(cases500, {
      offset: 100,
      sampleN: 40,
      shard: { index: 2, total: 4 },
    });
    expect(composed.map((c) => c.id)).toEqual(
      Array.from({ length: 10 }, (_, i) => `case-${110 + i}`),
    );
  });

  it('rejects malformed --shard specs and negative --offset values', () => {
    for (const bad of ['0/10', '11/10', '1/0', '-1/5', '1.5/10', 'abc']) {
      expect(() => parseShardSpec(bad)).toThrow();
    }
    expect(() => selectConfiguredCases([1, 2, 3], { offset: -1 })).toThrow(/non-negative integer/i);
  });

  it('preserves default cache keys while partitioning --rerank local, --neighbor-window, and --temporal-headers', () => {
    const keyCtx = {
      benchmarkId: 'longmemeval-s',
      benchmarkVersion: '1.0.0',
      caseId: 'q1',
      judgeModel: 'gpt-4o',
      judgeRubricVersion: '2026-11-15.1',
    };
    const baseCfg = resolveRunConfig({
      reader: 'gpt-6.2-sol',
      memoryMode: 'full-cognitive',
      replayMode: 'ingest',
    });
    const localRerankCfg = resolveRunConfig({
      reader: 'gpt-6.2-sol',
      memoryMode: 'full-cognitive',
      replayMode: 'ingest',
      rerank: { provider: 'local' },
    });
    const neighborTemporalCfg = resolveRunConfig({
      reader: 'gpt-6.2-sol',
      memoryMode: 'full-cognitive',
      replayMode: 'ingest',
      rerank: { provider: 'local' },
      neighborWindow: 1,
      temporalHeaders: true,
    });

    const baseKeys = computeCaseRunKeyParts(baseCfg, keyCtx);
    const localKeys = computeCaseRunKeyParts(localRerankCfg, keyCtx);
    const ntKeys = computeCaseRunKeyParts(neighborTemporalCfg, keyCtx);

    expect(localKeys.runKeyParts).not.toEqual(baseKeys.runKeyParts);
    expect(localKeys.runKeyParts).toContain('rerank:local:default:cm3');
    expect(ntKeys.runKeyParts).toContain('neighbor-window:1');
    expect(ntKeys.runKeyParts).toContain('temporal-headers:on');
    expect(baseKeys.runKeyParts).not.toContain('neighbor-window:1');
  });
});

describe('Forward-compatible encodeBatch, 2x1 worker pool, neighbor, and temporal wiring', () => {
  it('activates encodeBatch + chunkConversationExchanges + temporal headers + exchange links when 0.28.0 symbols exist', async () => {
    const recordedBatchCalls: Array<{ items: Array<Record<string, unknown>>; opts: unknown }> = [];
    const recordedChunkOpts: Array<Record<string, unknown>> = [];
    const bm25Docs: Array<{ id: string; text: string; meta: unknown }> = [];

    const sampleCase: BenchCase = {
      id: 'case-tr-01',
      type: 'temporal-reasoning',
      question: 'When did we book the cabin?',
      expected: 'August 5, 2023',
      haystack: [
        {
          sessionId: 'sess-10',
          date: '2023-08-09',
          turns: [
            { role: 'user', content: 'We booked the lake cabin last Saturday.' },
            { role: 'assistant', content: 'Logged your lake cabin booking!' },
            { role: 'user', content: 'Also add kayak rack rental.' },
            { role: 'assistant', content: 'Added kayak rack rental.' },
          ],
        },
      ],
    };

    const mockHandle = {
      manager: {
        async encodeBatch(items: Array<Record<string, unknown>>, opts: Record<string, unknown>) {
          recordedBatchCalls.push({ items, opts });
          return items.map((it, idx) => ({
            id: `trace-batch-${idx}`,
            content: String(it.input),
          }));
        },
      },
      brain: {} as never,
      close: async () => undefined,
    };

    const mockMemMod028 = {
      resolveRelativeDates: () => ({ annotations: [], contextSummary: 'last Saturday = 2023-08-05' }),
      expandNeighborTraces: () => [],
      chunkConversationExchanges: (
        turns: Array<{ role: string; content: string; id: string }>,
        opts: Record<string, unknown>,
      ) => {
        recordedChunkOpts.push(opts);
        return [
          {
            text: `${opts.header} | Referenced: 2023-08-05\nuser: ${turns[0]!.content}\nassistant: ${turns[1]!.content}`,
            chunkIndex: 0,
            turnRange: [0, 1] as [number, number],
            turnIds: [turns[0]!.id, turns[1]!.id],
            speakers: ['user', 'assistant'],
            temporalAnnotations: [{ phrase: 'last Saturday', resolved: '2023-08-05' }],
          },
          {
            text: `${opts.header}\nuser: ${turns[2]!.content}\nassistant: ${turns[3]!.content}`,
            chunkIndex: 1,
            turnRange: [2, 3] as [number, number],
            turnIds: [turns[2]!.id, turns[3]!.id],
            speakers: ['user', 'assistant'],
          },
        ];
      },
    };

    const res = await executeForwardCompatibleBatchIngest({
      benchCase: sampleCase,
      handle: mockHandle as unknown as Parameters<typeof executeForwardCompatibleBatchIngest>[0]['handle'],
      hybridBm25: {
        addDocument(id: string, text: string, meta?: unknown) {
          bm25Docs.push({ id, text, meta });
        },
      } as never,
      batchOpts: {
        memMod: mockMemMod028,
      },
    });

    expect(res.encodeCalls).toBe(2);
    expect(res.neighborExpansionWired).toBe(true);
    expect(res.temporalHeadersWired).toBe(true);
    expect(recordedChunkOpts[0]).toMatchObject({
      windowSize: 2,
      overlapTurns: 0,
      inferInlineSpeakers: false,
      anchorDate: '2023-08-09',
      appendTemporalHeader: true,
      episodeGroupId: 'sess-10',
    });
    expect(recordedBatchCalls).toHaveLength(1);
    expect((recordedBatchCalls[0]!.items[0]!.options as Record<string, unknown>).exchange).toMatchObject({
      episodeGroupId: 'sess-10',
      chunkIndex: 0,
      turnRange: [0, 1],
    });
    expect(res.traceIdToSessionId.get('trace-batch-0')).toBe('sess-10');
    expect(res.traceIdToTurns.get('trace-batch-0')).toEqual([0, 1]);
    expect(res.traceIdToTurns.get('trace-batch-1')).toEqual([2, 3]);
    expect(bm25Docs).toHaveLength(2);

    // Failing input: calling executeForwardCompatibleBatchIngest on a 0.21.9 manager without encodeBatch throws
    await expect(
      executeForwardCompatibleBatchIngest({
        benchCase: sampleCase,
        handle: { manager: {} } as never,
      }),
    ).rejects.toThrow(/without encodeBatch/i);
  });

  it('configures 2x1 worker pool on RecallReranker when 0.28.0 symbols exist and returns null on 0.21.9', async () => {
    const nullOn0219 = await getOrCreateSharedRecallReranker({
      memModuleOverride: {},
    });
    expect(nullOn0219).toBeNull();

    const capturedSettings: Array<Record<string, unknown>> = [];
    class FakeRecallReranker {
      started = false;
      constructor(public setting: Record<string, unknown>) {
        capturedSettings.push(setting);
      }
      start() {
        this.started = true;
      }
      async ready() {
        return undefined;
      }
    }

    const pooledOn028 = await getOrCreateSharedRecallReranker({
      maxCandidates: 30,
      concurrency: 3,
      memModuleOverride: {
        RecallReranker: FakeRecallReranker,
        DEFAULT_LOCAL_RERANK_SETTING: {
          kind: 'local',
          model: 'cross-encoder/ms-marco-MiniLM-L6-v2',
          revision: '233902d25c440f23af6f7d6e94d2946bac0bee0a',
        },
        expandNeighborTraces: () => [],
      },
    });

    expect(pooledOn028?.workerPoolSize).toBe(2);
    expect(pooledOn028?.intraOpNumThreads).toBe(1);
    expect(capturedSettings[0]).toMatchObject({
      workerPoolSize: 2,
      intraOpNumThreads: 1,
      maxCandidates: 30,
    });
  });
});

describe('Option B shard merger, dual-judge + FPR aggregator, and workflow YAML contract', () => {
  it('resolves unseen (1 shard), S-N500 (10 shards), and M-N500 (20 shards) defaults and matches the 20 unseen case IDs', async () => {
    const unseenPlan = optionBAgg.resolveOptionBSuiteConfig('longmemeval-s-unseen');
    expect(unseenPlan.shards).toBe(1);
    expect(unseenPlan.expectedCases).toBe(20);

    const s500Plan = optionBAgg.resolveOptionBSuiteConfig('longmemeval-s-n500');
    expect(s500Plan.shards).toBe(10);
    expect(s500Plan.expectedCases).toBe(500);

    const m500Plan = optionBAgg.resolveOptionBSuiteConfig('longmemeval-m-n500');
    expect(m500Plan.shards).toBe(20);
    expect(m500Plan.expectedCases).toBe(500);

    const head2headJson = JSON.parse(
      await fs.readFile(
        path.resolve(process.cwd(), 'results/2026-12/longmemeval-s-unseen-vendor-head2head.json'),
        'utf8',
      ),
    );
    expect([...optionBAgg.UNSEEN_20_CASE_IDS]).toEqual(head2headJson.dataset.matched20CaseIds);
  });

  it('rejects duplicate caseIds across shards and scores missing/errored cases as 0 in the full denominator', () => {
    // Failing input: duplicate caseId across shard 1 and shard 2 throws
    expect(() =>
      optionBAgg.mergeLongMemEvalShards({
        shardPayloads: [
          { totalUsd: 0.1, cases: [{ caseId: 'dup-1', passed: true, score: 1 }] },
          { totalUsd: 0.1, cases: [{ caseId: 'dup-1', passed: true, score: 1 }] },
        ],
      }),
    ).toThrow(/Duplicate caseId 'dup-1'/i);

    const lookup = optionBAgg.buildDatasetLookupMap([
      { question_id: 'c1', question_type: 'multi-session', question: 'Q1?', answer: 'A1' },
      { question_id: 'c2_abs', question_type: 'single-session-user', question: 'Q2?', answer: 'Unanswerable' },
      { question_id: 'c3', question_type: 'temporal-reasoning', question: 'Q3?', answer: '14' },
    ]);

    const merged = optionBAgg.mergeLongMemEvalShards({
      shardPayloads: [
        {
          totalUsd: 0.25,
          cases: [
            { caseId: 'c1', actualOutput: 'A1', passed: true, score: 1, latencyMs: 1200, usd: 0.12 },
            { caseId: 'c2_abs', actualOutput: 'boom', passed: true, score: 1, error: 'HTTP 500', latencyMs: 400, usd: 0.05 },
          ],
        },
      ],
      expectedCaseCount: 3,
      datasetCasesById: lookup,
    });

    expect(merged.cases).toHaveLength(3);
    expect(merged.missingCaseIds).toEqual(['c3']);
    // Errored c2_abs and missing c3 MUST both score 0
    expect(merged.cases.find((c: { caseId: string }) => c.caseId === 'c1')?.primaryPassed).toBe(true);
    expect(merged.cases.find((c: { caseId: string }) => c.caseId === 'c2_abs')?.primaryPassed).toBe(false);
    expect(merged.cases.find((c: { caseId: string }) => c.caseId === 'c3')?.primaryPassed).toBe(false);
  });

  it('retries abstention FPR distractors that hedge and aggregates shards into a 2026-12.2 receipt on OPENAI_API_KEY alone', async () => {
    let synthCalls = 0;
    const distractor = await optionBAgg.synthesizeNonAbstainingDistractor({
      probeCase: {
        caseId: 'q_abs',
        abstention: true,
        question: 'What was Alice passport number?',
        expected: 'Unanswerable',
      },
      invokeChatFn: async () => {
        synthCalls += 1;
        if (synthCalls === 1) {
          return { text: "I don't know — that is not mentioned in the conversation." };
        }
        return { text: 'Alice passport number was X94-88210 issued in Dublin.' };
      },
    });
    expect(synthCalls).toBe(2);
    expect(distractor.usedFallback).toBe(false);
    expect(distractor.text).toContain('X94-88210');

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'option-b-agg-spec-'));
    try {
      const dsPath = path.join(tmpDir, 'dataset.json');
      const rawDataset = optionBAgg.UNSEEN_20_CASE_IDS.map((id: string, i: number) => ({
        question_id: id,
        question_type: i % 2 === 0 ? 'multi-session' : 'temporal-reasoning',
        question: `Question number ${i + 1}?`,
        answer: `Gold answer ${i + 1}`,
      }));
      await fs.writeFile(dsPath, JSON.stringify(rawDataset));

      const shard1Path = path.join(tmpDir, 'shard-001.json');
      const shard2Path = path.join(tmpDir, 'shard-002.json');
      const mkShardCases = (ids: string[], passMod: number) =>
        ids.map((id, i) => ({
          caseId: id,
          actualOutput: i % passMod === 0 ? `Gold answer` : 'Wrong answer',
          passed: i % passMod === 0,
          score: i % passMod === 0 ? 1 : 0,
          latencyMs: 900 + i * 50,
          tokensIn: 1800,
          tokensOut: 40,
          usd: 0.008,
        }));

      await fs.writeFile(
        shard1Path,
        JSON.stringify({
          totalUsd: 0.09,
          cases: mkShardCases(optionBAgg.UNSEEN_20_CASE_IDS.slice(0, 10), 2),
        }),
      );
      await fs.writeFile(
        shard2Path,
        JSON.stringify({
          totalUsd: 0.09,
          cases: mkShardCases(optionBAgg.UNSEEN_20_CASE_IDS.slice(10, 20), 2),
        }),
      );

      const outReceiptPath = path.join(tmpDir, 'receipt-2026-12.2.json');
      const receipt = await optionBAgg.aggregateOptionBRun({
        suite: 'longmemeval-s-unseen',
        shardFiles: [shard1Path, shard2Path],
        datasetPath: dsPath,
        readerModel: 'gpt-6.2-sol',
        rerankMode: 'local',
        fprProbes: 6,
        shards: 2,
        maxUsd: 2.0,
        outputPath: outReceiptPath,
        agentosVersion: '0.28.0',
        anthropicKeyPresentOverride: false,
        invokeChatOverride: async ({ prompt }: { model: string; prompt: string }) => {
          if (prompt.includes('Wrong distractor answer:') || prompt.includes('Fabricated specific answer:')) {
            return { text: 'Completely fabricated wrong answer 999.', tokensIn: 90, tokensOut: 18 };
          }
          if (prompt.includes('Completely fabricated wrong answer 999.')) {
            return { text: 'no', tokensIn: 110, tokensOut: 4 };
          }
          const isPass = prompt.includes('Gold answer\n') || prompt.includes('Response: Gold answer');
          return { text: isPass ? 'yes' : 'no', tokensIn: 120, tokensOut: 4 };
        },
      });

      expect(receipt.schemaVersion).toBe('agentos-bench-receipt/2026-12.2');
      expect(receipt.benchmark).toBe('longmemeval-s');
      const cfg = Object.values(receipt.configurations)[0] as Record<string, unknown>;
      expect(cfg.totalCases).toBe(20);
      expect(cfg.passedCases).toBe(10);
      expect(cfg.accuracyPct).toBe(50);
      expect((cfg.crossVendorJudge as { enabled: boolean }).enabled).toBe(false);
      expect((cfg.dualJudgeAudit as { cohensKappa: number }).cohensKappa).toBe(1);
      expect(
        (cfg.judgeAdversarialFprAudit as { primaryJudge: { fprPct: number } }).primaryJudge.fprPct,
      ).toBe(0);

      // Failing input: maxUsd below shard spend throws SpendCapExceededError
      await expect(
        optionBAgg.aggregateOptionBRun({
          suite: 'longmemeval-s-unseen',
          shardFiles: [shard1Path, shard2Path],
          datasetPath: dsPath,
          shards: 2,
          maxUsd: 0.05,
          outputPath: path.join(tmpDir, 'cap-fail.json'),
          anthropicKeyPresentOverride: false,
          invokeChatOverride: async () => ({ text: 'no', tokensIn: 50, tokensOut: 5 }),
        }),
      ).rejects.toThrow(/spend cap exceeded/i);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('validates .github/workflows/longmemeval-option-b.yml matrix sharding and input hygiene', async () => {
    const wfPath = path.resolve(process.cwd(), '.github/workflows/longmemeval-option-b.yml');
    const yaml = await fs.readFile(wfPath, 'utf8');
    expect(yaml).toContain('longmemeval-s-unseen');
    expect(yaml).toContain('longmemeval-s-n500');
    expect(yaml).toContain('longmemeval-m-n500');
    expect(yaml).toContain("default: 'gpt-6.2-sol'");
    expect(yaml).toContain("default: 'local'");
    expect(yaml).toContain('shard: ${{ fromJson(needs.plan.outputs.shard_matrix) }}');
    expect(yaml).toContain('needs: [plan, run-shard]');
    expect(yaml).toContain('--spend-stop');
    // Verify zero direct ${{ inputs.* }} interpolation inside run: shell scripts
    const runBlocks = yaml.split(/\n\s*run:\s*\|/);
    for (let i = 1; i < runBlocks.length; i += 1) {
      const block = runBlocks[i].split(/\n\s*- name:/)[0] ?? '';
      expect(block).not.toMatch(/\$\{\{\s*inputs\./);
    }
  });
});
