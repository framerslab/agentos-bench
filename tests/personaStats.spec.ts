/**
 * @file personaStats.spec.ts
 * @description The persona report's statistics against values worked by hand or published: the exact sign-flip test,
 * Holm's adjustment, Clopper-Pearson and Wilson intervals, Cohen's kappa, and a bootstrap that resamples whole cards.
 */
import { describe, expect, it } from 'vitest';
import { bootstrapCards, clopperPearson, cohensKappa, holmAdjust, signFlipPValue, signFlipTest, wilson } from '../src/benchmarks/persona/stats.js';

describe('the sign-flip permutation test', () => {
  it('matches the p-values enumerated by hand', () => {
    // [1, 2, 3]: the 8 signed sums are ±6, ±4, ±2, 0, 0; two reach |6|.
    expect(signFlipPValue([1, 2, 3])).toBe(2 / 8);
    // [1, -1, 2, 0]: of ±1 ±1 ±2 (doubled by the 0), six of eight reach |2|.
    expect(signFlipPValue([1, -1, 2, 0])).toBe(12 / 16);
    // [3, 3, 3, 3]: only all plus and all minus reach |12|.
    expect(signFlipPValue([3, 3, 3, 3])).toBe(2 / 16);
    // A fractional difference whose flipped sum equals the observed one up to rounding counts.
    expect(signFlipPValue([0.1, 0.2, -0.3])).toBe(1);
    expect(signFlipPValue([])).toBe(1);
  });

  it('enumerates up to 20 differences and refuses more', () => {
    expect(signFlipPValue(Array(16).fill(1))).toBe(2 / 65536);
    expect(() => signFlipPValue(Array(21).fill(1))).toThrow(/at most 20/);
  });
});

describe('Holm', () => {
  it('adjusts a known vector, in the order given', () => {
    // Sorted 0.005, 0.01, 0.03, 0.04: × 4, 3, 2, 1 = 0.02, 0.03, 0.06, 0.04, then held at least the one before.
    const adjusted = holmAdjust([0.01, 0.04, 0.03, 0.005]);
    expect(adjusted.map((p) => Number(p.toFixed(10)))).toEqual([0.03, 0.06, 0.06, 0.02]);
    expect(holmAdjust([0.5, 0.9])).toEqual([1, 1]);
    // Six tests at raw 0.012 and above: the smallest is compared with 0.05 ÷ 6, never 0.05 ÷ 3.
    expect(holmAdjust([0.012, 0.2, 0.3, 0.4, 0.5, 0.6])[0]).toBeCloseTo(0.072, 10);
  });
});

describe('proportion intervals', () => {
  it('gives the published Clopper-Pearson bounds', () => {
    const half = clopperPearson(5, 10);
    expect(half.lo).toBeCloseTo(0.187086, 5);
    expect(half.hi).toBeCloseTo(0.812914, 5);
    const none = clopperPearson(0, 10);
    expect(none.lo).toBe(0);
    expect(none.hi).toBeCloseTo(1 - 0.025 ** (1 / 10), 6);
    const all = clopperPearson(10, 10);
    expect(all.lo).toBeCloseTo(0.025 ** (1 / 10), 6);
    expect(all.hi).toBe(1);
  });

  it('gives the published Wilson bounds', () => {
    const half = wilson(5, 10);
    expect(half.lo).toBeCloseTo(0.2366, 4);
    expect(half.hi).toBeCloseTo(0.7634, 4);
    const none = wilson(0, 10);
    expect(none.lo).toBe(0);
    expect(none.hi).toBeCloseTo(0.2775, 4);
  });
});

describe("Cohen's kappa", () => {
  it('reads a 2×2 with a known answer', () => {
    // 20 yes-yes, 5 yes-no, 10 no-yes, 15 no-no: observed 0.7, chance 0.5 × 0.6 + 0.5 × 0.4 = 0.5, kappa 0.4.
    const a = [...Array(20).fill('yes'), ...Array(5).fill('yes'), ...Array(10).fill('no'), ...Array(15).fill('no')];
    const b = [...Array(20).fill('yes'), ...Array(5).fill('no'), ...Array(10).fill('yes'), ...Array(15).fill('no')];
    const result = cohensKappa(a, b);
    expect(result.agreement).toBeCloseTo(0.7, 10);
    expect(result.kappa).toBeCloseTo(0.4, 10);
    expect(cohensKappa(['x', 'x'], ['x', 'x']).kappa).toBeNull();
  });
});

describe('the card bootstrap', () => {
  it('resamples whole cards, never their items', () => {
    const cards = [
      { id: 'a', items: [1, 1, 1] },
      { id: 'b', items: [0, 0] },
      { id: 'c', items: [1, 0, 1, 0] },
    ];
    const seen = new Set<unknown>();
    const result = bootstrapCards(cards, (sample) => {
      expect(sample).toHaveLength(cards.length);
      for (const card of sample) seen.add(card);
      return sample.reduce((n, card) => n + card.items.reduce((s, x) => s + x, 0) / card.items.length, 0) / sample.length;
    });
    // Every resampled element is one of the cards itself.
    for (const card of seen) expect(cards).toContain(card);
    expect(result.value).toBeCloseTo((1 + 0 + 0.5) / 3, 10);
    expect(result.resamples).toBe(10_000);
    expect(result.ciLo).toBeLessThanOrEqual(result.value);
    expect(result.ciHi).toBeGreaterThanOrEqual(result.value);
    // The seed is fixed: two runs draw the same cards in the same order, and the draws differ from one another.
    const draws = (): string[] => {
      const sequence: string[] = [];
      bootstrapCards(cards, (sample) => {
        sequence.push(sample.map((card) => card.id).join(''));
        return 0;
      });
      return sequence;
    };
    const first = draws();
    expect(first.length).toBeGreaterThan(1000);
    expect(new Set(first).size).toBeGreaterThan(1);
    // With replacement: some draw holds one card twice.
    expect(first.some((sequence) => new Set(sequence).size < sequence.length)).toBe(true);
    expect(draws()).toEqual(first);
  });
});

describe('the sign-flip test on sums that floating point does not add exactly', () => {
  it('counts the assignments whose sum ties the observed one', () => {
    // [0.1, 0.2, 0.3, -0.3]: 12 of the 16 signed sums reach |0.3|, four of them only within rounding.
    expect(signFlipPValue([0.1, 0.2, 0.3, -0.3])).toBeCloseTo(12 / 16, 12);
  });
});

describe('the seeded Monte Carlo sign-flip test', () => {
  it('gives the same p-value on two runs over differences whose p depends on the draws', () => {
    // 24 cards, 16 up and 8 down by the same size: about 0.15 by the binomial, a value the draws decide.
    const differences = Array.from({ length: 24 }, (_, i) => (i % 3 === 0 ? -0.25 : 0.25));
    const first = signFlipTest(differences);
    expect(first.method).toBe('monte-carlo');
    expect(first.p).toBeGreaterThan(0.1);
    expect(first.p).toBeLessThan(0.2);
    expect(signFlipTest(differences)).toEqual(first);
  });
});
