/**
 * @file computeRetrievalStageMetrics.spec.ts
 * @description Regression tests for per-stage Recall@K / NDCG@K / MRR
 * for the hybrid retrieval pipeline (dense → sparse → merged → reranked → final).
 * Pins that a stage the diagnostics leave out, and an empty merge or rerank
 * (stages the retriever skips), are reported as not run, while an empty
 * dense, sparse or final list is a stage that ran and found nothing (0);
 * that an id with no session keeps its rank slot; and that precision counts
 * retrieved items as the case-level score does.
 */

import { describe, it, expect } from 'vitest';
import {
  computeRetrievalStageMetrics,
  type StageRankedIds,
} from '../src/core/metrics/computeRetrievalStageMetrics.js';
import { computeRetrievalMetrics } from '../src/core/metrics/computeRetrievalMetrics.js';

describe('computeRetrievalStageMetrics', () => {
  it('returns recall@K=1 when all gold IDs are in top-K', () => {
    const stages: StageRankedIds = {
      dense: ['a', 'b', 'c', 'd', 'e'],
      sparse: ['a', 'b', 'c'],
      merged: ['a', 'b', 'c', 'd'],
      reranked: ['a', 'b', 'c', 'd'],
      final: ['a', 'b', 'c', 'd'],
    };
    const goldIds = new Set(['a', 'b']);
    const m = computeRetrievalStageMetrics(stages, goldIds, 5);
    expect(m.dense.recallAtK).toBe(1);
    expect(m.final.recallAtK).toBe(1);
  });

  it('reports recall=0 for a stage that misses the gold completely', () => {
    const stages: StageRankedIds = {
      dense: ['x', 'y', 'z'],
      sparse: ['a'],
      merged: ['x', 'y', 'z', 'a'],
      reranked: ['a', 'x', 'y', 'z'],
      final: ['a'],
    };
    const m = computeRetrievalStageMetrics(stages, new Set(['a']), 3);
    expect(m.dense.recallAtK).toBe(0);
    expect(m.final.recallAtK).toBe(1);
  });

  it('computes MRR using earliest rank', () => {
    const stages: StageRankedIds = {
      dense: ['x', 'a', 'b'],
      sparse: ['a'],
      merged: ['a', 'x', 'b'],
      reranked: ['a', 'x', 'b'],
      final: ['a'],
    };
    const m = computeRetrievalStageMetrics(stages, new Set(['a']), 3);
    expect(m.dense.mrr).toBeCloseTo(0.5, 3); // rank 2 → 1/2
    expect(m.merged.mrr).toBe(1);
  });

  it('returns zeros when goldIds is empty', () => {
    const stages: StageRankedIds = {
      dense: ['a', 'b'],
      sparse: [],
      merged: ['a', 'b'],
      reranked: ['a', 'b'],
      final: ['a', 'b'],
    };
    const m = computeRetrievalStageMetrics(stages, new Set(), 3);
    expect(m.dense.recallAtK).toBe(0);
    expect(m.dense.mrr).toBe(0);
  });

  it('caps NDCG ideal DCG at min(K, goldCount)', () => {
    const stages: StageRankedIds = {
      dense: ['a', 'b', 'c', 'd'],
      sparse: [],
      merged: ['a', 'b', 'c', 'd'],
      reranked: ['a', 'b', 'c', 'd'],
      final: ['a', 'b'],
    };
    const m = computeRetrievalStageMetrics(stages, new Set(['a', 'b', 'c', 'd']), 2);
    expect(m.final.ndcgAtK).toBeCloseTo(1, 3);
  });
  it('reports a skipped rerank or merge as not run, never as 0', () => {
    const stages: StageRankedIds = {
      dense: ['a', 'x'],
      sparse: ['a'],
      merged: [],
      reranked: [],
      final: ['a', 'x'],
    };
    const m = computeRetrievalStageMetrics(stages, new Set(['a']), 2);
    expect(m.reranked).toBeNull();
    expect(m.merged).toBeNull();
    expect(m.final!.recallAtK).toBe(1);
  });

  it('scores a stage that ran and found nothing as 0, and one the diagnostics leave out as not run', () => {
    const m = computeRetrievalStageMetrics({ dense: [], sparse: [], final: [] }, new Set(['a']), 2);
    expect(m.final).toMatchObject({ recallAtK: 0, precisionAtK: 0, ndcgAtK: 0, mrr: 0, hits: 0, goldSessionsHit: 0 });
    expect(m.dense).toMatchObject({ recallAtK: 0 });
    expect(m.sparse).toMatchObject({ recallAtK: 0 });
    expect(m.merged).toBeNull();
    expect(m.reranked).toBeNull();
    // Left out altogether: not run.
    expect(computeRetrievalStageMetrics({ final: ['a'] }, new Set(['a']), 2).dense).toBeNull();
  });

  it('keeps the rank slot of an id that maps to no session', () => {
    // Before, the unmapped id was dropped and the gold hit moved up to rank 1.
    const ranked = [undefined, 'a'];
    const stages: StageRankedIds = { dense: ranked, sparse: ['a'], merged: ranked, reranked: ranked, final: ranked };
    const m = computeRetrievalStageMetrics(stages, new Set(['a']), 2);
    expect(m.final!.mrr).toBeCloseTo(0.5, 10);
    expect(m.final!.ndcgAtK).toBeCloseTo(1 / Math.log2(3), 10);
    expect(m.final!.precisionAtK).toBeCloseTo(0.5, 10);
    expect(m.final!.unmapped).toBe(1);
    expect(m.sparse!.unmapped).toBe(0);
  });

  it('counts precision in retrieved items over K, as the case-level score does', () => {
    const ranked = ['a', 'a', 'x'];
    const stages: StageRankedIds = { dense: ranked, sparse: ranked, merged: ranked, reranked: ranked, final: ranked };
    const m = computeRetrievalStageMetrics(stages, new Set(['a']), 3);
    const caseLevel = computeRetrievalMetrics({ goldSessionIds: ['a'], retrievedSessionIds: ranked, k: 3 })!;
    expect(m.final!.precisionAtK).toBeCloseTo(2 / 3, 10);
    expect(m.final!.precisionAtK).toBe(caseLevel.precisionAtK);
    expect(m.final!.hits).toBe(2);
    expect(m.final!.goldSessionsHit).toBe(1);
    expect(m.final!.recallAtK).toBe(caseLevel.recallAtK);
  });
});
