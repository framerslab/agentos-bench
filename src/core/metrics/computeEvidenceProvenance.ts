/**
 * @file computeEvidenceProvenance.ts
 * @description Answer overlap: given a reader's answer and the top-K
 * retrieved traces (final stage, post-rerank), find the trace that shares
 * the most verbatim word-shingles with the answer. It measures the answer's
 * wording, not the evidence the reader was given (the delivered-evidence
 * record, computeEvidenceDelivery.ts, measures that). Output powers the
 * `answerOverlapOrigin` diagnostic, which tells fact-graph synthetic traces
 * apart from raw chunks on Step 9.
 *
 * Tokenization: whitespace split on a lowercased, punctuation-stripped
 * form. Shingles are consecutive n-grams (default n=3). A shingle of the
 * question, when one is given, is left out of the answer's: an answer that
 * repeats the question (an abstention naming its topic, say) shares those
 * words with every trace that mentions the topic, and is credited to none
 * for them. Ties in overlap count resolve first-match-wins by trace
 * iteration order.
 *
 * @module agentos-bench/core/metrics/computeEvidenceProvenance
 */

export interface AnswerOverlap {
  /** ID of the retrieved trace with maximum shingle overlap. */
  traceId: string;
  /** Source type carried from the trace's provenance. */
  sourceType: string;
  /** Number of distinct shingles shared between answer and trace content. */
  overlapScore: number;
}

/** @deprecated The earlier name of {@link AnswerOverlap}. */
export type EvidenceProvenance = AnswerOverlap;

export interface EvidenceTrace {
  id: string;
  content: string;
  sourceType: string;
}

/**
 * Compute word-level n-gram overlap between `answer` and each retrieved
 * trace, return the trace with the highest overlap count. With
 * `options.question`, the question's n-grams are left out of the answer's.
 * Returns null on empty answer or zero overlap across all traces.
 */
export function computeAnswerOverlap(
  answer: string,
  traces: readonly EvidenceTrace[],
  n: number,
  options: { question?: string } = {},
): AnswerOverlap | null {
  const answerShingles = shingles(answer, n);
  if (options.question) {
    for (const s of shingles(options.question, n)) answerShingles.delete(s);
  }
  if (answerShingles.size === 0) return null;

  let best: AnswerOverlap | null = null;
  for (const trace of traces) {
    const traceShingles = shingles(trace.content, n);
    let overlap = 0;
    for (const s of traceShingles) {
      if (answerShingles.has(s)) overlap++;
    }
    if (overlap === 0) continue;
    if (!best || overlap > best.overlapScore) {
      best = { traceId: trace.id, sourceType: trace.sourceType, overlapScore: overlap };
    }
  }
  return best;
}

/** @deprecated The earlier name of {@link computeAnswerOverlap}, which measures the answer's wording. */
export const computeEvidenceProvenance = computeAnswerOverlap;

function shingles(text: string, n: number): Set<string> {
  const out = new Set<string>();
  const words = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 0);
  if (words.length < n) return out;
  for (let i = 0; i <= words.length - n; i++) {
    out.add(words.slice(i, i + n).join(' '));
  }
  return out;
}
