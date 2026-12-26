/**
 * @file StreamingGuardrailMicroBench.spec.ts
 * @description Verifies 100% split-chunk secret/PII redaction recall, 100% Partition-Equivalence
 * across 1-byte/3-byte/random splits, and 0% coding-diff false positives, printing CI telemetry.
 */
import { describe, expect, it } from 'vitest';
import {
  StreamingGuardrailMicroBench,
  evaluateStreamingGuardrailsSuite,
} from '../src/micro/StreamingGuardrailMicroBench.js';

describe('StreamingGuardrailMicroBench', () => {
  it('achieves 100% split-chunk recall, 100% Partition-Equivalence, and 0% diff false positives vs naive per-chunk leakage', () => {
    const summary = evaluateStreamingGuardrailsSuite();
    console.info(`STREAMING_GUARDRAIL_BENCH_JSON:${JSON.stringify(summary)}`);

    expect(summary.totalCases).toBe(36);
    expect(summary.agentos.splitSecretCaught).toBe(16);
    expect(summary.agentos.splitSecretTotal).toBe(16);
    expect(summary.agentos.splitPiiCaught).toBe(8);
    expect(summary.agentos.splitPiiTotal).toBe(8);
    expect(summary.agentos.cleanDiffFalsePositives).toBe(0);
    expect(summary.agentos.cleanDiffTotal).toBe(12);
    expect(summary.agentos.partitionEquivalenceExact).toBe(36);
    expect(summary.agentos.partitionEquivalenceTotal).toBe(36);

    // Naive per-chunk 1-byte regex fails all 16 split secrets and all 8 split PII items
    expect(summary.naivePerChunk.splitSecretCaught).toBe(0);
    expect(summary.naivePerChunk.splitPiiCaught).toBe(0);
  });

  it('implements IBenchmark cleanly across all 36 cases', async () => {
    const bench = new StreamingGuardrailMicroBench();
    const ctx = {
      dataDir: '/tmp',
      resultsDir: '/tmp',
      config: {
        reader: 'none',
        memoryMode: 'none' as const,
        replayMode: 'ingest' as const,
      },
    } as any;

    const cases = await bench.loadTestCases(ctx);
    expect(cases).toHaveLength(36);
    const results = [];
    for (const c of cases) {
      const run = await bench.runCase(c, ctx);
      results.push(await bench.scoreCase(c, run, ctx));
    }
    const agg = bench.aggregate(results, ctx);
    expect(agg.accuracy).toBe(1.0);
    expect(agg.passedCases).toBe(36);
  });
});
