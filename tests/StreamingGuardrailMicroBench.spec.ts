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
  it('achieves 100% exact split-chunk recall, 100% Partition-Equivalence, and 0% diff false positives vs naive per-chunk leakage', () => {
    const summary = evaluateStreamingGuardrailsSuite({ timedIterations: 5 });
    console.info(`STREAMING_GUARDRAIL_BENCH_JSON:${JSON.stringify(summary)}`);

    expect(summary.totalCases).toBe(38);
    expect(summary.agentos.splitSecretCaught).toBe(17);
    expect(summary.agentos.splitSecretTotal).toBe(17);
    expect(summary.agentos.splitPiiCaught).toBe(9);
    expect(summary.agentos.splitPiiTotal).toBe(9);
    expect(summary.agentos.cleanDiffFalsePositives).toBe(0);
    expect(summary.agentos.cleanDiffTotal).toBe(12);
    expect(summary.agentos.exactOutputMatched).toBe(38);
    expect(summary.agentos.exactOutputTotal).toBe(38);
    expect(summary.agentos.partitionEquivalenceExact).toBe(38);
    expect(summary.agentos.partitionEquivalenceTotal).toBe(38);

    // Naive per-chunk regex fails all 17 split secrets and all 9 split PII items across 1-byte/3-byte/random splits
    expect(summary.naivePerChunk.splitSecretCaught).toBe(0);
    expect(summary.naivePerChunk.splitPiiCaught).toBe(0);
  });

  it('implements IBenchmark cleanly across all 38 cases', async () => {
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
    expect(cases).toHaveLength(38);
    const results = [];
    for (const c of cases) {
      const run = await bench.runCase(c, ctx);
      results.push(await bench.scoreCase(c, run, ctx));
    }
    const agg = bench.aggregate(results, ctx);
    expect(agg.accuracy).toBe(1.0);
    expect(agg.passedCases).toBe(38);
  });
});
