/**
 * @file computePairedMcNemar.spec.ts
 * @description Regression tests for paired McNemar significance helper.
 * Pins: b/c counts on paired cases, degenerate b+c=0 → p=1 non-significant,
 * unmatched caseId skipping, Yates continuity correction at small b+c,
 * the correction clipped at zero when b = c (statistic 0, p 1),
 * significance declaration at p<0.05 on obvious disparities, the exact
 * binomial p-value against known values, the paired difference with its
 * Agresti-Min interval, the cases each run holds alone, an exact p-value
 * too small for the terms of its sum but not for a double, and a case id
 * a run holds twice, left out of the pairing and reported.
 */

import { describe, it, expect } from 'vitest';
import { computePairedMcNemar, exactMcNemarPValue } from '../src/core/metrics/computePairedMcNemar.js';
import type { BenchResult, CaseResult } from '../src/core/IBenchmark.js';

function caseOf(caseId: string, pass: 0 | 1): CaseResult {
  return {
    caseId,
    actualOutput: pass ? 'right' : 'wrong',
    latencyMs: 0,
    tokensIn: 0,
    tokensOut: 0,
    usd: 0,
    score: pass,
    passed: pass === 1,
  };
}

function build(cases: Array<{ caseId: string; pass: 0 | 1 }>): BenchResult {
  const passed = cases.filter((c) => c.pass === 1).length;
  return {
    benchmarkId: 'longmemeval-s',
    benchmarkVersion: '1.0.0',
    config: { reader: 'gpt-4o', memoryMode: 'full-cognitive', replayMode: 'ingest' },
    totalCases: cases.length,
    passedCases: passed,
    accuracy: cases.length > 0 ? passed / cases.length : 0,
    avgScore: cases.length > 0 ? passed / cases.length : 0,
    scoreStdDev: 0,
    byType: {},
    avgLatencyMs: 0,
    p50LatencyMs: 0,
    p95LatencyMs: 0,
    totalReaderTokens: 0,
    totalUsd: 0,
    costPerCorrect: 0,
    startedAt: '2026-04-21T00:00:00.000Z',
    completedAt: '2026-04-21T00:00:00.000Z',
    cases: cases.map((c) => caseOf(c.caseId, c.pass)),
  };
}

describe('computePairedMcNemar', () => {
  it('reports b and c correctly on fully-paired cases', () => {
    const a = build([
      { caseId: '1', pass: 1 },
      { caseId: '2', pass: 1 },
      { caseId: '3', pass: 0 },
      { caseId: '4', pass: 0 },
    ]);
    const b = build([
      { caseId: '1', pass: 1 },
      { caseId: '2', pass: 0 },
      { caseId: '3', pass: 1 },
      { caseId: '4', pass: 0 },
    ]);

    const result = computePairedMcNemar(a, b);
    expect(result.totalPaired).toBe(4);
    expect(result.bCount).toBe(1); // case 2: A=correct, B=wrong
    expect(result.cCount).toBe(1); // case 3: A=wrong, B=correct
  });

  it('returns significant=false when bCount+cCount is zero (degenerate)', () => {
    const a = build([{ caseId: '1', pass: 1 }]);
    const b = build([{ caseId: '1', pass: 1 }]);
    const result = computePairedMcNemar(a, b);
    expect(result.bCount).toBe(0);
    expect(result.cCount).toBe(0);
    expect(result.statistic).toBe(0);
    expect(result.pValue).toBe(1);
    expect(result.significant).toBe(false);
  });

  it('skips caseIds not present in both runs', () => {
    const a = build([
      { caseId: '1', pass: 1 },
      { caseId: '2', pass: 1 },
    ]);
    const b = build([
      { caseId: '1', pass: 0 },
      { caseId: '3', pass: 0 },
    ]);
    const result = computePairedMcNemar(a, b);
    expect(result.totalPaired).toBe(1);
  });

  it('applies Yates continuity correction for small b+c', () => {
    // With b=2, c=0: chi2_with_yates = (|2-0|-1)^2 / (2+0) = 1/2 = 0.5
    const a = build([
      { caseId: '1', pass: 1 },
      { caseId: '2', pass: 1 },
    ]);
    const b = build([
      { caseId: '1', pass: 0 },
      { caseId: '2', pass: 0 },
    ]);
    const result = computePairedMcNemar(a, b);
    expect(result.bCount).toBe(2);
    expect(result.cCount).toBe(0);
    expect(result.statistic).toBeCloseTo(0.5, 3);
  });

  it.each([1, 5])('reports no difference when b = c = %i (correction clipped at zero)', (n) => {
    // b = c: |b - c| - 1 = -1, so an unclipped correction squares to 1 and
    // gives a positive statistic. Clipped, the statistic is 0 and p is 1.
    const aCases = [
      ...Array.from({ length: n }, (_, i) => ({ caseId: `b${i}`, pass: 1 as const })),
      ...Array.from({ length: n }, (_, i) => ({ caseId: `c${i}`, pass: 0 as const })),
    ];
    const bCases = [
      ...Array.from({ length: n }, (_, i) => ({ caseId: `b${i}`, pass: 0 as const })),
      ...Array.from({ length: n }, (_, i) => ({ caseId: `c${i}`, pass: 1 as const })),
    ];
    const result = computePairedMcNemar(build(aCases), build(bCases));
    expect(result.bCount).toBe(n);
    expect(result.cCount).toBe(n);
    expect(result.totalPaired).toBe(2 * n);
    expect(result.statistic).toBe(0);
    expect(result.pValue).toBe(1);
    expect(result.significant).toBe(false);
  });

  it('leaves |b - c| = 1 at statistic 0 and p 1', () => {
    // b = 1, c = 0: (|1 - 0| - 1)^2 / 1 = 0
    const a = build([{ caseId: '1', pass: 1 }]);
    const b = build([{ caseId: '1', pass: 0 }]);
    const result = computePairedMcNemar(a, b);
    expect(result.statistic).toBe(0);
    expect(result.pValue).toBe(1);
  });

  it('declares significance at p<0.05 on obvious disparities', () => {
    // b=10, c=0: chi2_with_yates = (|10-0|-1)^2 / 10 = 81/10 = 8.1
    // p(chi2_df=1 > 8.1) < 0.005
    const aCases = Array.from({ length: 10 }, (_, i) => ({ caseId: `${i}`, pass: 1 as const }));
    const bCases = Array.from({ length: 10 }, (_, i) => ({ caseId: `${i}`, pass: 0 as const }));
    const a = build(aCases);
    const b = build(bCases);
    const result = computePairedMcNemar(a, b);
    expect(result.bCount).toBe(10);
    expect(result.cCount).toBe(0);
    expect(result.significant).toBe(true);
    expect(result.pValue).toBeLessThan(0.05);
  });
  /** Paired runs with `b` cases A alone passed, `c` cases B alone passed and `same` cases both passed. */
  function discordant(b: number, c: number, same = 0) {
    const aCases: Array<{ caseId: string; pass: 0 | 1 }> = [];
    const bCases: Array<{ caseId: string; pass: 0 | 1 }> = [];
    for (let i = 0; i < b; i += 1) {
      aCases.push({ caseId: `b${i}`, pass: 1 });
      bCases.push({ caseId: `b${i}`, pass: 0 });
    }
    for (let i = 0; i < c; i += 1) {
      aCases.push({ caseId: `c${i}`, pass: 0 });
      bCases.push({ caseId: `c${i}`, pass: 1 });
    }
    for (let i = 0; i < same; i += 1) {
      aCases.push({ caseId: `s${i}`, pass: 1 });
      bCases.push({ caseId: `s${i}`, pass: 1 });
    }
    return { aCases, bCases };
  }

  it.each([
    // 2 × P(X <= min(b, c)) for X ~ Binomial(b + c, 1/2), capped at 1.
    [2, 10, (2 * (1 + 12 + 66)) / 4096],
    [1, 6, 0.125],
    [0, 5, 0.0625],
    [6, 1, 0.125],
    [3, 3, 1],
    [0, 0, 1],
  ])('reports the exact two-sided p-value for b = %i, c = %i', (b, c, expected) => {
    const { aCases, bCases } = discordant(b, c);
    const result = computePairedMcNemar(build(aCases), build(bCases));
    expect(result.exactPValue).toBeCloseTo(expected, 10);
    expect(result.exactSignificant).toBe(expected < 0.05);
  });

  it('keeps the exact p-value finite for hundreds of discordant pairs', () => {
    const { aCases, bCases } = discordant(150, 200);
    const result = computePairedMcNemar(build(aCases), build(bCases));
    expect(Number.isFinite(result.exactPValue)).toBe(true);
    expect(result.exactPValue).toBeGreaterThan(0);
    expect(result.exactPValue).toBeLessThan(0.05);
  });

  it('reports the paired difference with its Agresti-Min interval and the cases left out', () => {
    // b = 2, c = 10, 28 concordant: 40 pairs, B ahead by (10 - 2) / 40 = 0.2. Agresti-Min adds one half to each
    // cell: (10.5 - 2.5) / 42 ± 1.959964 × sqrt(13 - 8² / 42) / 42.
    const { aCases, bCases } = discordant(2, 10, 28);
    aCases.push({ caseId: 'a-only', pass: 1 });
    bCases.push({ caseId: 'b-only', pass: 0 });
    const result = computePairedMcNemar(build(aCases), build(bCases));
    expect(result.totalPaired).toBe(40);
    expect(result.bCount).toBe(2);
    expect(result.cCount).toBe(10);
    expect(result.difference).not.toBeNull();
    expect(result.difference!.value).toBeCloseTo(0.2, 10);
    expect(result.difference!.method).toBe('agresti-min');
    expect(result.difference!.ci).toBe(0.95);
    expect(result.difference!.ciLo).toBeCloseTo(0.032388, 5);
    expect(result.difference!.ciHi).toBeCloseTo(0.348564, 5);
    expect(result.exclusions).toEqual({ onlyInA: ['a-only'], onlyInB: ['b-only'], duplicated: [] });
  });

  it('keeps an exact p-value whose terms each underflow above zero', () => {
    // 2 × (1 + 1086) × 2^-1086 = 1087 × 2^-1085, about 0.53 of the smallest double: it rounds to that, not to 0.
    const p = exactMcNemarPValue(1, 1085);
    expect(p).toBeGreaterThan(0);
    expect(p).toBe(Number.MIN_VALUE);
    expect(exactMcNemarPValue(1085, 1)).toBe(p);
  });

  it('returns a p-value for a million discordant pairs a side, which no argument list holds', () => {
    // b = c: the two-sided p-value is 1, capped.
    expect(exactMcNemarPValue(1_000_000, 1_000_000)).toBe(1);
  });

  it('leaves a case id a run holds twice out of the pairing, whatever the order of its rows, and reports it', () => {
    const a = build([
      { caseId: 'x', pass: 1 },
      { caseId: 'x', pass: 0 },
      { caseId: 'y', pass: 1 },
    ]);
    const b = build([
      { caseId: 'x', pass: 0 },
      { caseId: 'x', pass: 1 },
      { caseId: 'y', pass: 0 },
    ]);
    const reordered = build([
      { caseId: 'x', pass: 0 },
      { caseId: 'x', pass: 1 },
      { caseId: 'y', pass: 1 },
    ]);
    for (const result of [computePairedMcNemar(a, b), computePairedMcNemar(reordered, b)]) {
      expect(result.totalPaired).toBe(1);
      expect(result.bCount).toBe(1);
      expect(result.cCount).toBe(0);
      expect(result.exclusions).toEqual({ onlyInA: [], onlyInB: [], duplicated: ['x'] });
    }
  });

  it('reports no difference for runs that share no case', () => {
    const result = computePairedMcNemar(build([{ caseId: '1', pass: 1 }]), build([{ caseId: '2', pass: 0 }]));
    expect(result.totalPaired).toBe(0);
    expect(result.difference).toBeNull();
    expect(result.exclusions).toEqual({ onlyInA: ['1'], onlyInB: ['2'], duplicated: [] });
  });
});
