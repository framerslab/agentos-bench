/**
 * @file readerPrompt.ts
 * @description The version of the bench's full-cognitive reader prompt (`buildFullCognitivePrompt` in
 * LongMemEvalS.ts, which LOCOMO and BEAM read through too). Kept apart from the adapter so the case-run cache key can
 * read it without loading the adapter.
 *
 * @module agentos-bench/benchmarks/longmemeval/readerPrompt
 */

/**
 * Reader-prompt version tag. Bumped whenever `buildFullCognitivePrompt` changes materially. A full-cognitive run
 * without a driver keys its case-run and case-result caches by it ({@link READER_PROMPT_CACHE_TAG}), so answers an
 * earlier prompt gave never serve a run on this one.
 *
 * History:
 *   v4 — temporal-balanced, anti-abstention, latest-wins
 *   v5 — temporal CoT scratchpad, mandatory "Answer:" final line
 *   v6 — hardened anti-chat framing, explicit memory-lookup role
 *   v8 — explicit abstention wording
 *   v9 — personalization rule for advice questions
 *   v10 — the session date named as the excerpts write it (`[2023/05/21 (Sun) 22:54]` on LongMemEval), not as
 *         `[YYYY-MM-DD]`, a form no excerpt used
 *   v11 — removes all dataset-derived example phrases and preference-rubric coaching so the reader prompt stays
 *         strictly dataset-agnostic and uncontaminated across LongMemEval, LOCOMO, and BEAM
 *   v12 — replaces the concrete `[2023/05/21 (Sun) 22:54]` example timestamp with the non-copyable
 *         `[<exact session date from excerpt>]` placeholder so readers never echo the prompt's example date
 *   v13 — omits `(retrieval score ...)` when an excerpt carries no finite numeric similarity score instead of
 *         printing a misleading `(retrieval score 0.000)` label on unscored vendor recall outputs
 */
export const READER_PROMPT_VERSION = 'v13';

/** The cache-key part of a full-cognitive run without a driver. */
export const READER_PROMPT_CACHE_TAG = `reader-prompt:${READER_PROMPT_VERSION}`;
