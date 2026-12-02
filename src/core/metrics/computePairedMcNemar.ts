/**
 * @file computePairedMcNemar.ts
 * @description Paired McNemar's test for comparing two benchmark runs over
 * the same case set. Produces a chi-squared statistic with Yates continuity
 * correction and its two-sided p-value (the chi-squared(df=1) upper tail,
 * through the complementary error function), the exact two-sided binomial
 * p-value beside it, the paired difference in accuracy with an Agresti-Min
 * interval, and the cases each run holds alone.
 *
 * @module agentos-bench/core/metrics/computePairedMcNemar
 */

import type { BenchResult } from '../IBenchmark.js';

export interface McNemarResult {
  /** Paired cases where A passed AND B failed. */
  bCount: number;
  /** Paired cases where A failed AND B passed. */
  cCount: number;
  /** Count of caseIds present in both runs. */
  totalPaired: number;
  /**
   * Chi-squared statistic with Yates continuity correction,
   * max(0, |b - c| - 1)^2 / (b + c). Zero when |b - c| <= 1.
   */
  statistic: number;
  /** Two-sided p-value from chi-squared with df=1. */
  pValue: number;
  /** True when pValue < 0.05. */
  significant: boolean;
  /**
   * The exact two-sided McNemar p-value: 2 × P(X <= min(b, c)) for X ~ Binomial(b + c, 1/2), capped at 1; 1 when
   * there is no discordant pair. The one to read when b + c is small, where the asymptotic `pValue` is rough.
   */
  exactPValue: number;
  /** True when exactPValue < 0.05. */
  exactSignificant: boolean;
  /**
   * B's accuracy minus A's over the paired cases, (c - b) / totalPaired, with a 95 percent Agresti-Min interval
   * (one half added to each of the four cells, then the Wald interval for matched proportions; Agresti and Min,
   * Statistics in Medicine, 2005). Null when the runs share no case.
   */
  difference: PairedDifference | null;
  /**
   * The cases left out of the pairing, by caseId in run order: those only one run holds, and those either run holds
   * more than once, whose rows cannot be paired one to one.
   */
  exclusions: { onlyInA: string[]; onlyInB: string[]; duplicated: string[] };
}

/** A paired difference in accuracy and its interval. */
export interface PairedDifference {
  /** (c - b) / totalPaired: positive when B passed more of the shared cases. */
  value: number;
  ciLo: number;
  ciHi: number;
  /** The interval's coverage. */
  ci: 0.95;
  method: 'agresti-min';
}

/** The standard normal quantile at 0.975. */
const Z_975 = 1.959963984540054;

/**
 * Compute McNemar's test statistic + p-value on two paired runs.
 *
 * Pairs cases by caseId. Only cases present in both runs contribute.
 * Correctness uses {@link CaseResult.passed} — the benchmark's canonical
 * pass/fail threshold, matching the `compareRuns` convention.
 *
 * Returns `statistic: 0, pValue: 1, significant: false` and `exactPValue: 1`
 * when no discordant pairs exist (degenerate case). When |b - c| <= 1 the
 * corrected statistic is 0 and pValue is 1.
 *
 * `statistic` and `pValue` are the asymptotic chi-squared form; `exactPValue`
 * is the exact binomial test, the more accurate one at small b + c.
 */
export function computePairedMcNemar(a: BenchResult, b: BenchResult): McNemarResult {
  // A caseId a run holds more than once has no one row to pair: it is left out of both and reported.
  const duplicated: string[] = [];
  const seenTwice = new Set<string>();
  const byId = (run: BenchResult): Map<string, boolean> => {
    const cases = new Map<string, boolean>();
    for (const c of run.cases ?? []) {
      if (cases.has(c.caseId) && !seenTwice.has(c.caseId)) {
        seenTwice.add(c.caseId);
        duplicated.push(c.caseId);
      }
      cases.set(c.caseId, c.passed);
    }
    return cases;
  };
  const aCases = byId(a);
  const bCases = byId(b);
  for (const caseId of seenTwice) {
    aCases.delete(caseId);
    bCases.delete(caseId);
  }

  let bCount = 0;
  let cCount = 0;
  let totalPaired = 0;
  const onlyInA: string[] = [];
  for (const [caseId, aPass] of aCases) {
    const bPass = bCases.get(caseId);
    if (bPass === undefined) {
      onlyInA.push(caseId);
      continue;
    }
    totalPaired++;
    if (aPass && !bPass) bCount++;
    else if (!aPass && bPass) cCount++;
  }
  const onlyInB = [...bCases.keys()].filter((caseId) => !aCases.has(caseId));

  const discordant = bCount + cCount;
  const exactPValue = exactMcNemarPValue(bCount, cCount);
  const paired = {
    bCount,
    cCount,
    totalPaired,
    exactPValue,
    exactSignificant: exactPValue < 0.05,
    difference: pairedDifference(bCount, cCount, totalPaired),
    exclusions: { onlyInA, onlyInB, duplicated },
  };
  if (discordant === 0) {
    return { ...paired, statistic: 0, pValue: 1, significant: false };
  }

  // Yates' correction is clipped at zero: when b = c, |b - c| - 1 is -1, and
  // squaring it unclipped would report a difference where there is none.
  const corrected = Math.max(0, Math.abs(bCount - cCount) - 1);
  const statistic = (corrected * corrected) / discordant;
  const pValue = chiSquaredSurvivalDf1(statistic);
  return { ...paired, statistic, pValue, significant: pValue < 0.05 };
}

/**
 * The exact two-sided McNemar p-value: 2 × P(X <= min(b, c)) for X ~ Binomial(b + c, 1/2), capped at 1. The terms
 * are summed in log space (log-sum-exp) and the doubled sum exponentiated once, so neither many discordant pairs nor
 * terms too small for a double on their own (b = 1, c = 1085) round it to 0 when the value itself is representable.
 */
export function exactMcNemarPValue(b: number, c: number): number {
  const n = b + c;
  if (n === 0) return 1;
  const k = Math.min(b, c);
  const logHalfN = -n * Math.LN2;
  const logTerms: number[] = [logHalfN]; // log C(n, 0) + n log ½
  let logChoose = 0;
  for (let i = 1; i <= k; i += 1) {
    logChoose += Math.log((n - i + 1) / i);
    logTerms.push(logChoose + logHalfN);
  }
  // A loop, not a spread: a spread passes every term as an argument, and a million terms overflow the stack.
  let top = -Infinity;
  for (const term of logTerms) if (term > top) top = term;
  let scaled = 0;
  for (const term of logTerms) scaled += Math.exp(term - top);
  return Math.min(1, Math.exp(Math.LN2 + top + Math.log(scaled)));
}

/** B's accuracy minus A's over `n` pairs, with its 95 percent Agresti-Min interval; null when n is 0. */
function pairedDifference(b: number, c: number, n: number): PairedDifference | null {
  if (n === 0) return null;
  const nAdj = n + 2;
  const bAdj = b + 0.5;
  const cAdj = c + 0.5;
  const centre = (cAdj - bAdj) / nAdj;
  const se = Math.sqrt(Math.max(0, bAdj + cAdj - ((cAdj - bAdj) * (cAdj - bAdj)) / nAdj)) / nAdj;
  return {
    value: (c - b) / n,
    ciLo: Math.max(-1, centre - Z_975 * se),
    ciHi: Math.min(1, centre + Z_975 * se),
    ci: 0.95,
    method: 'agresti-min',
  };
}

/**
 * Upper-tail chi-squared CDF at x with df=1. Closed-form via erfc:
 * P(chi2_1 > x) = erfc(sqrt(x/2)) for x >= 0.
 */
function chiSquaredSurvivalDf1(x: number): number {
  if (x <= 0) return 1;
  return erfc(Math.sqrt(x / 2));
}

/**
 * Complementary error function via Chebyshev approximation from Numerical
 * Recipes in C, §6.2. Max relative error ~1.2e-7 — well within p-value
 * reporting precision for significance testing.
 */
function erfc(x: number): number {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const poly =
    -1.26551223 +
    t *
      (1.00002368 +
        t *
          (0.37409196 +
            t *
              (0.09678418 +
                t *
                  (-0.18628806 +
                    t *
                      (0.27886807 +
                        t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277))))))));
  const ans = t * Math.exp(-z * z + poly);
  return x >= 0 ? ans : 2 - ans;
}
