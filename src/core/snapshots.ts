/**
 * @file snapshots.ts
 * @description Model snapshots a run pins. An alias (`gpt-4o`) can move to a new snapshot between two runs of one
 * commit, so a run that pins a dated id checks the `model` each response names before the answer is graded: a
 * response that names none, or another snapshot, stops the run as a setup fault.
 *
 * @module agentos-bench/core/snapshots
 */
import { SetupFaultError } from './setupFault.js';

/** An id that ends in its release date, as OpenAI names a snapshot (`gpt-4o-2024-08-06`). */
const DATED_SNAPSHOT = /^[a-z][a-z0-9.-]*-\d{4}-\d{2}-\d{2}$/;

/**
 * The tag a dated judge's grades are cached under, in the case-result key and each benchmark's judgment memo: a grade
 * kept before the judge's returned snapshot was checked never serves a run that pins it.
 */
export const JUDGE_SNAPSHOT_CHECKED_TAG = 'judge-snapshot-checked/1';

/** What a run records for a response that named no model. Never the requested id alone. */
export const UNREPORTED_MODEL = 'unreported';

/**
 * The model recorded for a response that named none: `unreported:<the requested id>`. It says the response named no
 * model, and the cost tracker prices it as the requested id, at every place a response's model is booked.
 */
export function unreportedModel(requested: string): string {
  return `${UNREPORTED_MODEL}:${requested}`;
}

/** Whether `model` is what a run records for a response that named none (`unreported`, `unreported:<id>`). */
export function isUnreported(model: string | null | undefined): boolean {
  return model === UNREPORTED_MODEL || (typeof model === 'string' && model.startsWith(`${UNREPORTED_MODEL}:`));
}

/** Whether `id` names one dated snapshot rather than an alias that can move. */
export function isDatedSnapshot(id: string | undefined): id is string {
  return typeof id === 'string' && DATED_SNAPSHOT.test(id);
}

/**
 * The snapshot a request pins: `explicit` when given, else `requested` when it is itself a dated snapshot, else
 * none (an alias is recorded as answered, never checked).
 */
export function pinnedSnapshot(requested: string, explicit?: string): string | undefined {
  if (explicit !== undefined) return explicit;
  return isDatedSnapshot(requested) ? requested : undefined;
}

/**
 * Throws {@link SetupFaultError} when `pinned` is set and the response named no model (`returned` undefined, null or
 * {@link UNREPORTED_MODEL}) or another one. `role` names whose response it was (`judge`, `subject`).
 */
export function checkReturnedSnapshot(pinned: string | undefined, returned: string | null | undefined, role: string): void {
  if (pinned === undefined) return;
  if (!returned || isUnreported(returned)) {
    throw new SetupFaultError(`the ${role} response names no model; the run pins ${pinned}`);
  }
  if (returned !== pinned) throw new SetupFaultError(`the ${role} response names ${returned}; the run pins ${pinned}`);
}
