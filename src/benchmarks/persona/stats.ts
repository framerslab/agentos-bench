/**
 * @file stats.ts
 * @description The persona report's statistics: the exact two-sided sign-flip permutation test on per-card
 * differences, Holm's step-down correction, Clopper-Pearson and Wilson intervals for a proportion, a percentile
 * bootstrap that resamples whole cards (the bench's {@link computeBootstrapCI}), and Cohen's kappa between two judges.
 * Exact McNemar for the descriptive item tables is the bench's {@link exactMcNemarPValue}.
 */
import { computeBootstrapCI, type BootstrapResult } from '../../core/metrics/computeBootstrapCI.js';
import { exactMcNemarPValue } from '../../core/metrics/computePairedMcNemar.js';

export { exactMcNemarPValue };

/** The most differences the sign-flip test enumerates: 2^20 sign assignments. */
export const SIGN_FLIP_MAX_N = 20;

/** Draws of the seeded Monte Carlo sign-flip test past {@link SIGN_FLIP_MAX_N} differences. */
export const SIGN_FLIP_DRAWS = 200_000;

/** A seeded generator of numbers in [0, 1) (mulberry32). */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The two-sided sign-flip test of `differences`: exact (every sign assignment) up to {@link SIGN_FLIP_MAX_N}
 * differences, and past it a seeded Monte Carlo estimate over {@link SIGN_FLIP_DRAWS} random assignments (seed 42),
 * counting the observed one, so a larger set gets a p-value and never an error.
 */
export function signFlipTest(differences: readonly number[]): { p: number; method: 'exact' | 'monte-carlo' } {
  if (differences.length <= SIGN_FLIP_MAX_N) return { p: signFlipPValue(differences), method: 'exact' };
  const observed = Math.abs(differences.reduce((sum, d) => sum + d, 0));
  const tolerance = 1e-9 * Math.max(1, observed);
  const random = seeded(42);
  let extreme = 1;
  for (let draw = 0; draw < SIGN_FLIP_DRAWS; draw += 1) {
    let sum = 0;
    for (const d of differences) sum += random() < 0.5 ? -d : d;
    if (Math.abs(sum) >= observed - tolerance) extreme += 1;
  }
  return { p: extreme / (SIGN_FLIP_DRAWS + 1), method: 'monte-carlo' };
}

/**
 * The exact two-sided sign-flip permutation p-value of `differences` (one per card): the share of the 2^n sign
 * assignments whose sum is at least as far from 0 as the observed sum. Every assignment is enumerated, so the value is
 * exact; a difference of 0 flips to itself and counts in both halves. 1 for no differences.
 *
 * @throws When more than {@link SIGN_FLIP_MAX_N} differences are given.
 */
export function signFlipPValue(differences: readonly number[]): number {
  const n = differences.length;
  if (n === 0) return 1;
  if (n > SIGN_FLIP_MAX_N) throw new Error(`signFlipPValue: at most ${SIGN_FLIP_MAX_N} differences are enumerated, got ${n}`);
  const observed = Math.abs(differences.reduce((sum, d) => sum + d, 0));
  // A sum equal to the observed one up to rounding counts as at least as extreme.
  const tolerance = 1e-9 * Math.max(1, observed);
  const total = 2 ** n;
  let extreme = 0;
  for (let mask = 0; mask < total; mask += 1) {
    let sum = 0;
    for (let i = 0; i < n; i += 1) sum += mask & (1 << i) ? -differences[i]! : differences[i]!;
    if (Math.abs(sum) >= observed - tolerance) extreme += 1;
  }
  return extreme / total;
}

/**
 * Holm's step-down adjusted p-values, in the order given: sorted ascending, the i-th smallest (from 0) is multiplied
 * by m − i, capped at 1, and each adjusted value is at least the one before it. A test is rejected at `alpha` when
 * its adjusted value is below it.
 */
export function holmAdjust(pValues: readonly number[]): number[] {
  const m = pValues.length;
  const order = pValues.map((p, i) => ({ p, i })).sort((a, b) => a.p - b.p || a.i - b.i);
  const adjusted = new Array<number>(m);
  let running = 0;
  order.forEach(({ p, i }, rank) => {
    running = Math.max(running, Math.min(1, (m - rank) * p));
    adjusted[i] = running;
  });
  return adjusted;
}

/** log of n choose k. */
function logChoose(n: number, k: number): number {
  let value = 0;
  for (let i = 1; i <= k; i += 1) value += Math.log((n - k + i) / i);
  return value;
}

/** P(X ≤ k) for X ~ Binomial(n, p). */
function binomialCdf(k: number, n: number, p: number): number {
  if (k < 0) return 0;
  if (k >= n) return 1;
  if (p <= 0) return 1;
  if (p >= 1) return 0;
  let sum = 0;
  for (let i = 0; i <= k; i += 1) sum += Math.exp(logChoose(n, i) + i * Math.log(p) + (n - i) * Math.log(1 - p));
  return Math.min(1, sum);
}

/** The p in [0, 1] at which `f` (decreasing in p) equals `target`, by bisection. */
function solveDecreasing(f: (p: number) => number, target: number): number {
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 200; i += 1) {
    const mid = (lo + hi) / 2;
    if (f(mid) > target) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** A proportion's interval. */
export interface ProportionInterval {
  k: number;
  n: number;
  estimate: number;
  lo: number;
  hi: number;
}

/**
 * The Clopper-Pearson (exact) interval for k successes in n trials at `level`: the lower bound is the p at which
 * P(X ≥ k) = α/2 (0 when k is 0), the upper the p at which P(X ≤ k) = α/2 (1 when k is n).
 *
 * @throws When n is 0 or k is outside 0..n.
 */
export function clopperPearson(k: number, n: number, level = 0.95): ProportionInterval {
  if (!(n > 0) || k < 0 || k > n) throw new Error(`clopperPearson: need 0 <= k <= n and n > 0, got k=${k}, n=${n}`);
  const alpha = 1 - level;
  // P(X ≥ k) = 1 − P(X ≤ k − 1) rises with p; P(X ≤ k) falls with p.
  const lo = k === 0 ? 0 : solveDecreasing((p) => binomialCdf(k - 1, n, p), 1 - alpha / 2);
  const hi = k === n ? 1 : solveDecreasing((p) => binomialCdf(k, n, p), alpha / 2);
  return { k, n, estimate: k / n, lo, hi };
}

/** The standard normal quantile of a two-sided 95% interval. */
const Z_95 = 1.959963984540054;

/**
 * The Wilson score interval for k successes in n trials at 95%.
 *
 * @throws When n is 0 or k is outside 0..n.
 */
export function wilson(k: number, n: number, z = Z_95): ProportionInterval {
  if (!(n > 0) || k < 0 || k > n) throw new Error(`wilson: need 0 <= k <= n and n > 0, got k=${k}, n=${n}`);
  const p = k / n;
  const z2 = z * z;
  const denominator = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denominator;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denominator;
  return { k, n, estimate: p, lo: Math.max(0, centre - half), hi: Math.min(1, centre + half) };
}

/**
 * Cohen's kappa between two raters' labels of the same items, paired by index: (observed agreement − agreement by
 * chance) ÷ (1 − agreement by chance). Null when there are no items, or when chance agreement is 1 (both raters gave
 * one label throughout), where kappa is undefined.
 */
export function cohensKappa<T>(a: readonly T[], b: readonly T[]): { kappa: number | null; agreement: number | null; n: number } {
  if (a.length !== b.length) throw new Error(`cohensKappa: the raters label ${a.length} and ${b.length} items`);
  const n = a.length;
  if (n === 0) return { kappa: null, agreement: null, n };
  const labels = new Set<T>([...a, ...b]);
  let agree = 0;
  for (let i = 0; i < n; i += 1) if (a[i] === b[i]) agree += 1;
  const observed = agree / n;
  let chance = 0;
  for (const label of labels) {
    const pa = a.filter((x) => x === label).length / n;
    const pb = b.filter((x) => x === label).length / n;
    chance += pa * pb;
  }
  const kappa = chance >= 1 ? null : (observed - chance) / (1 - chance);
  return { kappa, agreement: observed, n };
}

/** The bootstrap's seed and resamples in the persona report. */
export const PERSONA_BOOTSTRAP = { seed: 42, resamples: 10_000, ci: 0.95 } as const;

/**
 * A 95% percentile bootstrap of a statistic over cards: whole cards are resampled with replacement, never their
 * items, so the interval keeps each card's items together. `statistic` gets a resample of the cards themselves.
 */
export function bootstrapCards<C>(cards: readonly C[], statistic: (sample: C[]) => number): BootstrapResult {
  return computeBootstrapCI([...cards], statistic, PERSONA_BOOTSTRAP);
}

/** The mean of a list; NaN for none. */
export const mean = (values: readonly number[]): number => (values.length === 0 ? Number.NaN : values.reduce((s, v) => s + v, 0) / values.length);
