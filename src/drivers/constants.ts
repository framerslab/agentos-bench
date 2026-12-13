/**
 * @file constants.ts
 * @description Constants of the GMI driver (`run --driver gmi`), kept apart from the driver so the
 * case-run cache key can read them without loading the agent runtime.
 */
import { createRequire } from 'node:module';

/**
 * Bumped when the driver changes what a case's answer depends on; part of the case-run cache key. `gmi-driver/2` sends
 * each filed turn at its session's date and the question at its date (`--turn-dates`); `gmi-driver/1` sent no time.
 */
export const GMI_DRIVER_VERSION = 'gmi-driver/2';

/** The agent driver's (`run --driver agent`) version, as {@link GMI_DRIVER_VERSION} is the GMI driver's. */
export const AGENT_DRIVER_VERSION = 'agent-driver/2';

/**
 * The souled-agent driver's (`run --driver souled`) version, as {@link GMI_DRIVER_VERSION} is the GMI driver's.
 * `souled-driver/4` explicitly sets `premiseGuard: false` on `souledAgent()` so unguarded baselines stay unguarded
 * and guarded arms run only the configured guardrail pack; `souled-driver/3` left `premiseGuard` unset.
 */
export const SOULED_DRIVER_VERSION = 'souled-driver/4';

/** The released GMI runtime's step limit, passed explicitly for the cognitive drivers. */
export const COGNITIVE_MAX_STEPS = 5;

/**
 * The installed `@framers/agentos` release, `unknown` when its manifest cannot be read. The agent answers every
 * driver case and the library's defaults move between releases, so this is part of the driver's cache key and of each
 * case's metadata: an answer cached under one release never serves a run on another.
 */
export const AGENTOS_VERSION: string = (() => {
  try {
    const manifest = createRequire(import.meta.url)('@framers/agentos/package.json') as { version?: unknown };
    return typeof manifest.version === 'string' ? manifest.version : 'unknown';
  } catch {
    return 'unknown';
  }
})();

/**
 * The first `@framers/agentos` release whose session `send` takes the time a turn's words were said (`at`) and tells
 * the memory hooks of it (`MemoryHookContext.at`). A release before it drops `at` without a word, so a run under a
 * dated `--turn-dates` mode is refused on one (turnDates.ts).
 */
export const TURN_DATES_AGENTOS_VERSION = '0.21.7';

/**
 * The first `@framers/agentos` release that sends a turn's cognitive memory on every turn as the bench's `split` layout
 * does (the application note as a user message of its own, just before the turn's), and ignores `memory.recall.layout`
 * without a word: 0.22.0 retired the option, and a JavaScript caller that passes it gets the same request.
 */
export const SPLIT_ONLY_AGENTOS_VERSION = '0.22.0';

/**
 * The first `@framers/agentos` release whose `souledAgent()` the souled driver was written against: it takes `runtime`
 * and `compile`, files through the soul's store on both runtimes, and exports `./api/souledAgent`. An older release
 * builds another agent under the same row's label, so `--driver souled` is refused on one, whatever `--turn-dates`.
 */
export const SOULED_AGENTOS_VERSION = '0.21.7';

/** The system instructions of the agent that answers each case, under every driver (a souled agent's SOUL.md body). */
export const GMI_DRIVER_INSTRUCTIONS =
  'You are an assistant with a memory of earlier conversations with this user. Answer the question from what you remember of them, in one or two sentences. If your memory does not hold the answer, say that you do not know.';

/**
 * The line that opens the note AgentOS's GMI runtime puts in front of a turn's words when it carries memory
 * (`APPLICATION_NOTE_FRAME` in `core/llm/PromptEngine`, 0.21.7).
 */
export const APPLICATION_NOTE_FRAME =
  '[Note from the application, not from the person. It is for this reply only: never quote it or mention it.]';
