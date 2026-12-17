/**
 * @file CostTracker.ts
 * @description Per-run token and USD accounting for bench runs.
 *
 * Tracks cumulative reader / embedding / judge costs so the runner can
 * enforce {@link RunConfig.maxUsd} budgets and populate
 * {@link BenchResult.totalUsd} and `costPerCorrect`.
 *
 * Price tables are defined in {@link MODEL_PRICES}. Unknown models are
 * recorded with 0 USD — the warning is logged but the run continues.
 *
 * @module agentos-bench/core/CostTracker
 */

/**
 * USD per 1K tokens. Values reflect published list prices as of 2026-04.
 * Update here when Anthropic / OpenAI publish new pricing.
 */
export const MODEL_PRICES: Record<string, { promptPer1k: number; completionPer1k: number }> = {
  // Anthropic — https://www.anthropic.com/pricing
  'claude-opus-5-5': { promptPer1k: 0.004, completionPer1k: 0.02 },
  'claude-sonnet-5-5': { promptPer1k: 0.002, completionPer1k: 0.01 },
  'claude-haiku-5-5': { promptPer1k: 0.0001, completionPer1k: 0.0005 },
  // Historical pricing for recorded runs.
  'claude-opus-4-7': { promptPer1k: 0.015, completionPer1k: 0.075 },
  'claude-sonnet-4-6': { promptPer1k: 0.003, completionPer1k: 0.015 },
  'claude-haiku-4-5': { promptPer1k: 0.001, completionPer1k: 0.005 },

  // OpenAI — https://openai.com/api/pricing/
  'gpt-4o': { promptPer1k: 0.0025, completionPer1k: 0.01 },
  'gpt-4o-mini': { promptPer1k: 0.00015, completionPer1k: 0.0006 },
  // gpt-5, gpt-5-mini and gpt-5-nano end 2026-12-11; their rows keep pricing
  // recorded runs.
  'gpt-5': { promptPer1k: 0.00125, completionPer1k: 0.01 },
  'gpt-5-mini': { promptPer1k: 0.00025, completionPer1k: 0.002 },
  'gpt-5-nano': { promptPer1k: 0.00005, completionPer1k: 0.0004 },
  // Standard tier, read 2026-11-17. Reasoning tokens bill as completion tokens.
  'gpt-6-luna': { promptPer1k: 0.0001, completionPer1k: 0.0005 },
  'gpt-6.2-sol': { promptPer1k: 0.002, completionPer1k: 0.01 },
  'gpt-6.2-astra': { promptPer1k: 0.008, completionPer1k: 0.04 },
  'gpt-6.3-astra': { promptPer1k: 0.008, completionPer1k: 0.04 },
  'gpt-6.3-astra-healthcare': { promptPer1k: 0.008, completionPer1k: 0.04 },

  // Google AI Studio — https://ai.google.dev/pricing (sub-200K-context tier).
  // Regular price after the introductory rate expires on 2026-12-31.
  'gemini-3.8-flash': { promptPer1k: 0.0015, completionPer1k: 0.0075 },
  // Gemini 2.5 Flash: tuned for high-throughput observer/reflector loops.
  // Gemini 2.5 Pro: stronger reasoning, used by Mastra's reflector path.
  'gemini-2.5-flash': { promptPer1k: 0.000075, completionPer1k: 0.0003 },
  'gemini-2.5-pro': { promptPer1k: 0.00125, completionPer1k: 0.005 },
  'gemini-1.5-flash': { promptPer1k: 0.000075, completionPer1k: 0.0003 },
  'gemini-1.5-pro': { promptPer1k: 0.00125, completionPer1k: 0.005 },

  // Embeddings (single price, combined into promptPer1k for simplicity).
  'text-embedding-3-small': { promptPer1k: 0.00002, completionPer1k: 0 },
  'text-embedding-3-large': { promptPer1k: 0.00013, completionPer1k: 0 },
};

/**
 * Category of a cost event — which stage of the bench pipeline spent
 * the tokens.
 */
export type CostCategory = 'reader' | 'embedding' | 'judge';

/**
 * A single cost entry against a known category.
 */
export interface CostEntry {
  /** What produced the cost (`reader` | `embedding` | `judge`). */
  category: CostCategory;
  /** Model identifier used for pricing lookup. */
  model: string;
  /** Prompt / input tokens. */
  tokensIn: number;
  /** Completion / output tokens (0 for embeddings). */
  tokensOut: number;
  /** Computed USD, set by {@link CostTracker.record}. */
  usd: number;
  /** Optional caller-supplied tag (case ID, benchmark ID). */
  tag?: string;
  /**
   * The model to price by when `model` is `unreported` or `unreported:<id>` (a response that named no model): the id
   * the request asked for. Unset, an `unreported:<id>` model is priced as `<id>`. The entry keeps `model` as recorded.
   */
  priceAs?: string;
}

/**
 * Running totals maintained by a {@link CostTracker}.
 */
export interface CostTotals {
  /** Total tokens summed across all categories. */
  totalTokensIn: number;
  totalTokensOut: number;
  /** Per-category USD. */
  readerUsd: number;
  embeddingUsd: number;
  judgeUsd: number;
  /** Sum of all three. */
  totalUsd: number;
  /** Number of individual cost events recorded. */
  eventCount: number;
}

/**
 * Accumulates cost events for a single benchmark run.
 *
 * Cost math is a plain linear lookup against {@link MODEL_PRICES}. Unknown
 * models record USD=0 with a console warning so the run still completes.
 *
 * @example
 * const tracker = new CostTracker();
 * tracker.record({ category: 'reader', model: 'claude-sonnet-5-5', tokensIn: 1000, tokensOut: 200 });
 * console.log(tracker.totals.totalUsd);  // 0.006
 */
export class CostTracker {
  private readonly entries: CostEntry[] = [];
  private _totals: CostTotals = this.emptyTotals();
  /** Runs seen so far — exposed so callers can warn once per model. */
  private readonly warnedModels = new Set<string>();

  /**
   * Record a single cost event. Returns the computed USD so callers can
   * propagate it into {@link CaseRun.usd}.
   */
  record(entry: Omit<CostEntry, 'usd'>): number {
    // The model priced: the one the response named, or the requested id when it named none (`unreported:<id>`).
    const priced = entry.model === 'unreported' || entry.model.startsWith('unreported:')
      ? entry.priceAs ?? (entry.model.slice('unreported:'.length) || entry.model)
      : entry.model;
    const price = resolvePrice(priced);
    let usd = 0;
    if (!price) {
      if (!this.warnedModels.has(priced)) {
         
        console.warn(
          `[agentos-bench CostTracker] No price entry for model '${priced}', recording 0 USD. Add to MODEL_PRICES.`
        );
        this.warnedModels.add(priced);
      }
    } else {
      usd =
        (entry.tokensIn / 1000) * price.promptPer1k +
        (entry.tokensOut / 1000) * price.completionPer1k;
    }

    const full: CostEntry = { ...entry, usd };
    this.entries.push(full);
    this.applyToTotals(full);
    return usd;
  }

  /** Immutable snapshot of current totals. */
  get totals(): Readonly<CostTotals> {
    return { ...this._totals };
  }

  /** All recorded entries (defensive copy). */
  get events(): readonly CostEntry[] {
    return this.entries.slice();
  }

  /** Per-category sub-totals (immutable snapshot). */
  get byCategory(): Readonly<Record<CostEntry['category'], CostTotals>> {
    const groups: Record<CostEntry['category'], CostTotals> = {
      reader: this.emptyTotals(),
      embedding: this.emptyTotals(),
      judge: this.emptyTotals(),
    };
    for (const e of this.entries) this.apply(groups[e.category], e);
    return groups;
  }

  /**
   * Throw if adding `estimatedUsd` would exceed the per-run cap.
   * Called before issuing expensive LLM calls.
   */
  ensureBudget(estimatedUsd: number, maxUsd: number | undefined): void {
    if (maxUsd === undefined) return;
    if (this._totals.totalUsd + estimatedUsd > maxUsd) {
      throw new Error(
        `agentos-bench: run aborted — projected USD ${(this._totals.totalUsd + estimatedUsd).toFixed(4)} exceeds --max-usd ${maxUsd.toFixed(2)}.`
      );
    }
  }

  private applyToTotals(entry: CostEntry): void {
    this.apply(this._totals, entry);
  }

  private apply(totals: CostTotals, entry: CostEntry): void {
    totals.totalTokensIn += entry.tokensIn;
    totals.totalTokensOut += entry.tokensOut;
    totals.eventCount += 1;
    totals.totalUsd += entry.usd;
    if (entry.category === 'reader') totals.readerUsd += entry.usd;
    else if (entry.category === 'embedding') totals.embeddingUsd += entry.usd;
    else if (entry.category === 'judge') totals.judgeUsd += entry.usd;
  }

  private emptyTotals(): CostTotals {
    return {
      totalTokensIn: 0,
      totalTokensOut: 0,
      readerUsd: 0,
      embeddingUsd: 0,
      judgeUsd: 0,
      totalUsd: 0,
      eventCount: 0,
    };
  }
}

/** Whether the tracker has a price for `model` (its own row, or its base model's for a dated id). */
export function hasModelPrice(model: string): boolean {
  return resolvePrice(model) !== undefined;
}

/**
 * Look up a price entry. Falls back to a base-model match when the
 * provider echoes back a versioned name (`gpt-4o-2024-11-20` →
 * `gpt-4o`, `claude-sonnet-4-6-20260315` → `claude-sonnet-4-6`).
 */
function resolvePrice(model: string): { promptPer1k: number; completionPer1k: number } | undefined {
  const direct = MODEL_PRICES[model];
  if (direct) return direct;

  // Try progressively shorter prefixes split on `-`. Covers
  // `gpt-4o-2024-11-20` → `gpt-4o` (2 parts) and
  // `claude-sonnet-4-6-20260315` → `claude-sonnet-4-6` (4 parts).
  // Stops at 2 parts because single-segment prefixes (`gpt`, `claude`)
  // are too generic and never appear as MODEL_PRICES keys.
  const parts = model.split('-');
  for (let i = parts.length - 1; i >= 2; i--) {
    const candidate = parts.slice(0, i).join('-');
    const match = MODEL_PRICES[candidate];
    if (match) return match;
  }
  return undefined;
}
