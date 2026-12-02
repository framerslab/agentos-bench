/**
 * @file computeRetrievalStageMetrics.ts
 * @description Per-stage Recall@K / Precision@K / NDCG@K / MRR for the
 * hybrid retrieval pipeline (dense → sparse → merged → reranked → final).
 * Splits what today is a single end-to-end metric so Step 9 and future
 * steps can see which stage is costing accuracy.
 *
 * The function is agnostic to whether the ranked IDs are trace IDs or
 * session IDs — the caller is expected to translate to whichever ID space
 * the `goldIds` set lives in before invoking. For LongMemEval the
 * benchmark adapter translates trace IDs to session IDs (since
 * `CaseResult.goldSessionIds` is the gold set). An ID the caller cannot
 * translate stays in its slot as `undefined`: it keeps its rank, so the
 * hits behind it are not moved up, and it counts as a miss.
 *
 * The units match the case-level score (computeRetrievalMetrics.ts):
 * recall and NDCG count unique gold sessions, precision counts retrieved
 * items, `hits` / K, where `hits` is the top-K items whose session is gold.
 * A stage the diagnostics leave out did not run, and neither did an empty
 * merge or rerank: the hybrid retriever skips the merge when the sparse
 * side finds nothing and the rerank when it has no reranker (or the
 * reranker fails), and lists either as empty. Those are `null`, never 0.
 * The dense, sparse and final stages always run when the retriever does:
 * an empty list there found nothing, and scores 0.
 *
 * @module agentos-bench/core/metrics/computeRetrievalStageMetrics
 */

export type StageName = 'dense' | 'sparse' | 'merged' | 'reranked' | 'final';

/**
 * Each stage's ranked IDs; `undefined` holds the slot of an ID that maps to no gold-space ID. A stage left out did
 * not run.
 */
export type StageRankedIds = Partial<Record<StageName, ReadonlyArray<string | undefined>>>;

/** The stages the hybrid retriever skips, and then lists as empty: an empty list there did not run. */
const SKIPPABLE_STAGES: ReadonlySet<StageName> = new Set(['merged', 'reranked']);

export interface StageMetric {
  /** Unique gold IDs in the top K over the gold count. */
  recallAtK: number;
  /** Top-K items whose ID is gold, over K: counted in items, as the case-level score counts it. */
  precisionAtK: number;
  /** Session-level NDCG: each unique gold ID at the rank of its first item. */
  ndcgAtK: number;
  /** 1 / the rank of the first gold item; 0 when none is in the top K. */
  mrr: number;
  k: number;
  /** The case's gold IDs (the recall denominator). */
  goldCount: number;
  /** Top-K items whose ID is gold (the precision numerator). */
  hits?: number;
  /** Unique gold IDs in the top K (the recall numerator). */
  goldSessionsHit?: number;
  /** Top-K slots whose ID maps to no gold-space ID. They keep their rank and count as misses. */
  unmapped?: number;
}

/** Each stage's scores; `null` for a stage that did not run. */
export type RetrievalStageMetrics = Record<StageName, StageMetric | null>;

/** A stage's scores averaged over the cases in which it ran. */
export interface StageMetricMean {
  recallAtK: number;
  precisionAtK: number;
  ndcgAtK: number;
  mrr: number;
  k: number;
  /** The cases in which the stage ran: the mean's sample count. */
  cases: number;
}

/** A run's stage means; `null` for a stage that ran in no case. */
export type RetrievalStageMeans = Record<StageName, StageMetricMean | null>;

export const STAGE_NAMES: readonly StageName[] = ['dense', 'sparse', 'merged', 'reranked', 'final'];

export function computeRetrievalStageMetrics(
  stages: StageRankedIds,
  goldIds: ReadonlySet<string>,
  k: number,
): RetrievalStageMetrics {
  const out = {} as RetrievalStageMetrics;
  for (const stage of STAGE_NAMES) {
    const ranked = stages[stage];
    out[stage] =
      ranked !== undefined && (ranked.length > 0 || !SKIPPABLE_STAGES.has(stage)) ? computeOne(ranked, goldIds, k) : null;
  }
  return out;
}

function computeOne(
  ranked: ReadonlyArray<string | undefined>,
  goldIds: ReadonlySet<string>,
  k: number,
): StageMetric {
  const topK = ranked.slice(0, k);
  const goldCount = goldIds.size;
  const unmapped = topK.filter((id) => id === undefined).length;

  if (goldCount === 0) {
    return { recallAtK: 0, precisionAtK: 0, ndcgAtK: 0, mrr: 0, k, goldCount: 0, hits: 0, goldSessionsHit: 0, unmapped };
  }

  let hits = 0;
  let firstHitRank = 0;
  let dcg = 0;
  const seen = new Set<string>();
  for (let i = 0; i < topK.length; i++) {
    const id = topK[i];
    if (id === undefined || !goldIds.has(id)) continue;
    hits++;
    if (firstHitRank === 0) firstHitRank = i + 1;
    // Recall and NDCG count each gold ID once, at its first rank (IDs repeat after trace → session mapping).
    if (seen.has(id)) continue;
    seen.add(id);
    dcg += 1 / Math.log2(i + 2);
  }
  const idealHits = Math.min(k, goldCount);
  let idcg = 0;
  for (let i = 0; i < idealHits; i++) idcg += 1 / Math.log2(i + 2);

  return {
    recallAtK: seen.size / goldCount,
    precisionAtK: k > 0 ? hits / k : 0,
    ndcgAtK: idcg > 0 ? dcg / idcg : 0,
    mrr: firstHitRank > 0 ? 1 / firstHitRank : 0,
    k,
    goldCount,
    hits,
    goldSessionsHit: seen.size,
    unmapped,
  };
}
