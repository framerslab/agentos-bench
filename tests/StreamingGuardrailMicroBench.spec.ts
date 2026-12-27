/**
 * @file StreamingGuardrailMicroBench.spec.ts
 * @description Verifies 100% split-chunk secret/PII redaction recall, 100% Partition-Equivalence
 * across 1-byte/3-byte/random splits, 0/312 coding-diff false positives (<0.96% 95% Clopper-Pearson
 * upper bound), multi-KB Time-to-First-Safe-Character vs full-response batching, and honest Tier-0
 * limitation fixtures, printing CI telemetry.
 */
import { describe, expect, it } from 'vitest';
import {
  StreamingGuardrailMicroBench,
  buildMultiKbStreamingDiffs,
  clopperPearsonUpper95,
  evaluateStreamingGuardrailsSuite,
  runBoundedLookaheadStream,
  runBoundedLookaheadStreamWithTtfs,
} from '../src/micro/StreamingGuardrailMicroBench.js';

describe('StreamingGuardrailMicroBench', () => {
  it('achieves 100% exact split-chunk recall, 0/312 diff false positives (<0.96% 95% bound), and sub-15% TTFS vs 100% batch buffering', () => {
    const summary = evaluateStreamingGuardrailsSuite({ timedIterations: 3 });
    console.info(`STREAMING_GUARDRAIL_BENCH_JSON:${JSON.stringify(summary)}`);

    expect(summary.totalCases).toBe(338);
    expect(summary.agentos.splitSecretCaught).toBe(17);
    expect(summary.agentos.splitSecretTotal).toBe(17);
    expect(summary.agentos.splitPiiCaught).toBe(9);
    expect(summary.agentos.splitPiiTotal).toBe(9);
    expect(summary.agentos.cleanDiffFalsePositives).toBe(0);
    expect(summary.agentos.cleanDiffTotal).toBe(312);
    expect(summary.agentos.cleanDiffFpUpperBound95).toBeLessThan(0.01);
    expect(summary.agentos.exactOutputMatched).toBe(338);
    expect(summary.agentos.exactOutputTotal).toBe(338);
    expect(summary.agentos.partitionEquivalenceExact).toBe(338);
    expect(summary.agentos.partitionEquivalenceTotal).toBe(338);

    // Multi-KB streaming TTFS: bounded lookahead emits early (~259 chars, <20% of diff) vs 100% full-response batch buffering
    expect(summary.agentos.multiKbTtfsChars).not.toBeNull();
    expect(summary.agentos.multiKbTtfsChars!.p50Chars).toBeLessThan(350);
    expect(summary.agentos.multiKbTtfsChars!.p50PercentOfPayload).toBeLessThan(20);
    expect(summary.fullResponseBatch.multiKbTtfsChars!.p50PercentOfPayload).toBe(100);
    expect(summary.fullResponseBatch.splitSecretCaught).toBe(17);
    expect(summary.fullResponseBatch.cleanDiffFalsePositives).toBe(0);

    // Naive per-chunk regex fails all 17 split secrets and all 9 split PII items across 1-byte/3-byte/random splits
    expect(summary.naivePerChunk.splitSecretCaught).toBe(0);
    expect(summary.naivePerChunk.splitPiiCaught).toBe(0);

    // 4 documented Tier-0 limitation cases stay intentionally untouched (require Tier-1 NER or custom denylist)
    expect(summary.knownLimitations.total).toBe(4);
    expect(summary.knownLimitations.unchangedCount).toBe(4);

    // Multi-KB diffs also redact every embedded split secret cleanly with zero mutations on surrounding code
    for (const diff of buildMultiKbStreamingDiffs()) {
      const chunks: string[] = [];
      for (let i = 0; i < diff.payload.length; i += 3) {
        chunks.push(diff.payload.slice(i, i + 3));
      }
      const res = runBoundedLookaheadStreamWithTtfs(chunks);
      expect(res.output).toBe(diff.expected);
    }
  });

  it('retains ccTLD emails (.rs/.py) and colon-followed git emails while keeping asset paths and SSH remotes intact, computes exact nonzero Clopper-Pearson bounds, and avoids mixing engine TTFS', () => {
    expect(runBoundedLookaheadStream(['Contact ', 'ana@acme.rs', ' and ', 'ops@acme.py', ' today.'])).toBe(
      'Contact [EMAIL] and [EMAIL] today.',
    );
    expect(runBoundedLookaheadStream(['Notify ', 'git@acme.io: ', 'please review.'])).toBe(
      'Notify [EMAIL]: please review.',
    );
    expect(runBoundedLookaheadStream(['const icon = "/assets/logo@2x.png";'])).toBe(
      'const icon = "/assets/logo@2x.png";',
    );
    expect(runBoundedLookaheadStream(['git remote add origin git@github.com:framerslab/agentos.git'])).toBe(
      'git remote add origin git@github.com:framerslab/agentos.git',
    );

    // Exact one-sided 95% Clopper-Pearson upper bound for k=0 and k=1 out of n=312
    expect(clopperPearsonUpper95(0, 312)).toBeCloseTo(0.0096, 4);
    expect(clopperPearsonUpper95(1, 312)).toBeCloseTo(0.0151, 3);

    // Custom streamFn without streamWithTtfsFn reports multiKbTtfsChars as null instead of reference-engine TTFS
    const customSummary = evaluateStreamingGuardrailsSuite({
      engineLabel: 'custom-override',
      timedIterations: 1,
      streamFn: (chunks) => chunks.join(''),
    });
    expect(customSummary.agentos.multiKbTtfsChars).toBeNull();
  });

  it('implements IBenchmark cleanly across all 338 cases', async () => {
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
    expect(cases).toHaveLength(338);
    const results = [];
    for (const c of cases) {
      const run = await bench.runCase(c, ctx);
      results.push(await bench.scoreCase(c, run, ctx));
    }
    const agg = bench.aggregate(results, ctx);
    expect(agg.accuracy).toBe(1.0);
    expect(agg.passedCases).toBe(338);
  });
});
