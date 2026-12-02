/**
 * @file computeEvidenceProvenance.spec.ts
 * @description Regression tests for the shingle-based evidence-provenance
 * matcher used to attribute a reader's answer to the max-overlap
 * retrieved trace. Pins: multi-trace max picks, first-match-wins on ties,
 * null-on-zero-overlap, empty-answer handling, case-insensitivity, and that
 * an answer's 3-grams found in the question earn no overlap (an abstention
 * that repeats the question is credited to no trace).
 */

import { describe, it, expect } from 'vitest';
import {
  computeAnswerOverlap,
  computeEvidenceProvenance,
} from '../src/core/metrics/computeEvidenceProvenance.js';

describe('computeEvidenceProvenance', () => {
  const traces = [
    { id: 't1', content: 'User moved to Berlin on March 15', sourceType: 'raw_chunk' },
    { id: 't2', content: 'User enjoys cycling and cooking', sourceType: 'raw_chunk' },
    { id: 't3', content: 'user livesIn Berlin (as of 2024-03-15)', sourceType: 'fact_graph' },
  ];

  it('picks the max-overlap trace as evidence', () => {
    const answer = 'The user moved to Berlin in March 2024.';
    const result = computeEvidenceProvenance(answer, traces, 3);
    expect(result).toBeDefined();
    expect(result!.traceId).toBe('t1');
    expect(result!.sourceType).toBe('raw_chunk');
    expect(result!.overlapScore).toBeGreaterThan(0);
  });

  it('first-match-wins when shingle counts tie', () => {
    const tied = [
      { id: 'raw', content: 'alpha beta gamma', sourceType: 'raw_chunk' },
      { id: 'fg', content: 'alpha beta gamma', sourceType: 'fact_graph' },
    ];
    const result = computeEvidenceProvenance('alpha beta gamma', tied, 3);
    expect(result!.traceId).toBe('raw');
  });

  it('returns null on zero overlap', () => {
    const result = computeEvidenceProvenance('Completely unrelated text', traces, 3);
    expect(result).toBeNull();
  });

  it('handles empty answers', () => {
    expect(computeEvidenceProvenance('', traces, 3)).toBeNull();
  });

  it('is case-insensitive on word shingles', () => {
    const answer = 'THE USER MOVED TO BERLIN';
    const result = computeEvidenceProvenance(answer, traces, 3);
    expect(result!.traceId).toBe('t1');
  });

  it('strips punctuation on tokenization', () => {
    const answer = 'user, moved to Berlin.';
    const result = computeEvidenceProvenance(answer, traces, 3);
    expect(result!.traceId).toBe('t1');
  });
  it('credits no trace for an abstention that repeats the question', () => {
    const question = 'What kitchen gadget did I buy before the Air Fryer?';
    const answer = "Answer: I don't know — the excerpts do not mention the kitchen gadget bought before the Air Fryer";
    const recipe = [{ id: 'r1', content: 'user: Can you suggest a crispy chicken wing recipe for the Air Fryer?', sourceType: 'raw_chunk' }];
    // Without the question, the shared 3-gram "the air fryer" credits the recipe.
    expect(computeAnswerOverlap(answer, recipe, 3)).not.toBeNull();
    expect(computeAnswerOverlap(answer, recipe, 3, { question })).toBeNull();
  });

  it("still credits the answer's own words beyond the question's", () => {
    const question = 'What kitchen gadget did I buy before the Air Fryer?';
    const answer = 'You bought a new Instant Pot before the Air Fryer.';
    const chunk = [{ id: 'g1', content: 'user: I bought a new Instant Pot last week and love it.', sourceType: 'raw_chunk' }];
    const result = computeAnswerOverlap(answer, chunk, 3, { question });
    expect(result).toEqual({ traceId: 'g1', sourceType: 'raw_chunk', overlapScore: 3 });
  });

  it('keeps computeEvidenceProvenance as the same function', () => {
    expect(computeEvidenceProvenance).toBe(computeAnswerOverlap);
  });
});
