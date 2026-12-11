/**
 * @file recall.ts
 * @description The GMI driver's recall settings as the CLI takes them (`--recall`, `--gmi-memory-layout`, `--rerank`,
 * `--rerank-max-candidates`, and `--rerank-timeout-ms` under the driver), kept apart from the driver so the CLI can
 * check a run before it loads the agent runtime.
 */

/** How the agent's memory finds a turn's memories: `memory.recall.retrieval`. */
export type GmiRecallMode = 'dense' | 'hybrid';

/** Maximum positive 32-bit signed integer (Node timer upper bound for `timeoutMs` and `maxCandidates`). */
export const MAX_RERANK_INT32 = 2_147_483_647;

/**
 * The agent's memory reranker: `memory.recall.rerank`. `none`, or a cross-encoder that runs in this process, named by
 * its Hugging Face model id and pinned to a commit of the model's repository, with optional candidate window
 * (`maxCandidates`) and timeout (`timeoutMs`).
 */
export type GmiRerank =
  | 'none'
  | {
      kind: 'local';
      model: string;
      revision: string;
      maxCandidates?: number;
      timeoutMs?: number;
    };

/** Returns true when `value` is a safe positive 32-bit integer in `1..2_147_483_647`. */
export function isValidPositiveInt32(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= MAX_RERANK_INT32;
}

/**
 * Parses a strictly positive integer written in ASCII digits alone (`>= 1`, and `<= max` when `max` is supplied).
 * Rejects `0`, negatives, floats, scientific notation, leading zeros, whitespace, trailing characters (e.g. `60px`),
 * unsafe integers, and values exceeding `max`.
 */
export function parseStrictPositiveInt(flag: string, value: string, max?: number): number {
  const n = /^[1-9]\d*$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(n) || n < 1 || (max !== undefined && n > max)) {
    const range = max !== undefined ? `1..${max}` : '>= 1';
    throw new Error(`${flag} must be a positive integer (${range}), got '${value}'`);
  }
  return n;
}

/**
 * Parses a strictly positive 32-bit integer CLI option written in ASCII digits alone (`1..2_147_483_647`).
 */
export function parsePositiveIntOption(flag: string, value: string): number {
  return parseStrictPositiveInt(flag, value, MAX_RERANK_INT32);
}

/**
 * A whole commit id in lower case, 40 hexadecimal characters (SHA-1) or 64 (SHA-256): the only revision AgentOS loads a
 * local reranker at. A branch, a tag or a shortened id can name other weights later, and Transformers.js keeps a pinned
 * revision's files under the id as written.
 */
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** A Hugging Face model id: `name` or `namespace/name`, each part letters, digits, `_`, `.` and `-`, and no `..`. */
const MODEL_ID = /^(?:[A-Za-z0-9][\w.-]*\/)?[A-Za-z0-9][\w.-]*$/;

/** `--recall <mode>`: `dense` or `hybrid`. */
export function parseGmiRecallMode(value: string): GmiRecallMode {
  if (value !== 'dense' && value !== 'hybrid') throw new Error(`--recall must be 'dense' | 'hybrid', got '${value}'`);
  return value;
}

/**
 * `--rerank` under `--driver gmi` or `--driver souled --souled-mode gmi-memory`: `none`, or
 * `local:<model>@<revision>`, a cross-encoder in this process at a pinned commit of the model's repository.
 */
export function parseGmiRerank(value: string): GmiRerank {
  if (value === 'none') return 'none';
  const match = /^local:([^@]+)@([^@]+)$/.exec(value);
  const model = match?.[1];
  const revision = match?.[2];
  if (!model || !revision || !MODEL_ID.test(model) || model.includes('..') || !COMMIT_ID.test(revision)) {
    throw new Error(
      `--rerank with --driver gmi or --driver souled must be 'none' or 'local:<model>@<revision>', where <model> is a Hugging Face model id and <revision> a whole commit id of its repository in lower case (40 or 64 hexadecimal characters); got '${value}'`
    );
  }
  return { kind: 'local', model, revision };
}

/**
 * Where the agent's request puts its memory block: `memory.recall.layout`. `note`: in the application note of the
 * question's message (the library's default); `split`: that note as a user message of its own before the question;
 * `records`: the block between `<memory>` and `</memory>` in a user message of its own, its guidance in a fixed system
 * text; `records-dated`: `records` with each recall section oldest first. AgentOS marks the option temporary: it is
 * there to measure the layouts against each other.
 */
export type GmiMemoryLayout = 'note' | 'split' | 'records' | 'records-dated';

/** The layouts `--gmi-memory-layout` takes. */
export const GMI_MEMORY_LAYOUTS: readonly GmiMemoryLayout[] = ['note', 'split', 'records', 'records-dated'];

/** `--gmi-memory-layout <layout>`: one of {@link GMI_MEMORY_LAYOUTS}, as written. */
export function parseGmiMemoryLayout(value: string): GmiMemoryLayout {
  if (!(GMI_MEMORY_LAYOUTS as readonly string[]).includes(value)) {
    throw new Error(`--gmi-memory-layout must be ${GMI_MEMORY_LAYOUTS.map((layout) => `'${layout}'`).join(' | ')}, got '${value}'`);
  }
  return value as GmiMemoryLayout;
}

/** Builds an agent from options, as `agent()` of `@framers/agentos` does. */
type AgentBuild = (options: unknown) => unknown;

/** What the layout probe is told: the layout the run asks for, and the installed release (read from its manifest). */
export interface GmiMemoryLayoutAsk {
  /** The layout the run sets; unset reads as a layout other than `split`. */
  layout?: GmiMemoryLayout;
  /** The installed `@framers/agentos` version; `AGENTOS_VERSION` when omitted. */
  installed?: string;
}

/**
 * Why the installed `@framers/agentos` cannot run `--gmi-memory-layout <layout>`, or null when it runs it. Asked of the
 * library itself first: an agent is built on the default runtime with `memory.recall.layout: 'note'`, where no
 * cognitive memory runs. A release that has the option refuses it there, naming the field (`option: 'layout'`), and
 * runs every layout. A release that builds the agent either never had the option or has retired it, and the library
 * gives the two the same answer, so the installed version tells them apart: from `SPLIT_ONLY_AGENTOS_VERSION` (0.22.0)
 * the library sends every turn's memory as `split` does and ignores the key, so `split` runs as asked and any other
 * layout would run as `split` under another name; before it, every layout would be dropped without a word and every
 * row would be the library's default under another name. Nothing is sent: the agent is built and closed, never asked.
 *
 * @param build - The agent factory to ask; the installed library's `agent()` when omitted.
 * @param ask - The layout the run asks for and the installed release.
 */
export async function gmiMemoryLayoutProblem(build?: AgentBuild, ask: GmiMemoryLayoutAsk = {}): Promise<string | null> {
  const make: AgentBuild = build ?? ((await import('@framers/agentos/api/agent')).agent as unknown as AgentBuild);
  const { AGENTOS_VERSION, SPLIT_ONLY_AGENTOS_VERSION } = await import('./constants.js');
  const { atLeastRelease } = await import('./turnDates.js');
  const installed = ask.installed ?? AGENTOS_VERSION;
  let built: unknown;
  try {
    built = make({ provider: 'openai', model: 'layout-probe', apiKey: 'layout-probe', memory: { recall: { layout: 'note' } } });
  } catch (error) {
    if ((error as { option?: unknown } | null)?.option === 'layout') return null;
    const message = error instanceof Error ? error.message : String(error);
    return `asking the installed @framers/agentos ${installed} whether it takes memory.recall.layout failed: ${message}`;
  }
  try {
    await (built as { close?: () => unknown } | null)?.close?.();
  } catch {
    // The probe sent nothing; a failed close leaves nothing to report.
  }
  if (atLeastRelease(installed, SPLIT_ONLY_AGENTOS_VERSION)) {
    if (ask.layout === 'split') return null;
    return (
      `the installed @framers/agentos ${installed} ignores memory.recall.layout and sends every turn's memory as ` +
      `--gmi-memory-layout split does (a user message of its own before the question), so ` +
      `${ask.layout === undefined ? 'another layout' : `'${ask.layout}'`} would run as split under another name. ` +
      `Use --gmi-memory-layout split, or install a release before ${SPLIT_ONLY_AGENTOS_VERSION}, which takes every layout`
    );
  }
  return (
    `the installed @framers/agentos ${installed} does not take memory.recall.layout: it builds an agent with the ` +
    'option set where no cognitive memory runs, which a release with the option refuses, so it would drop the layout ' +
    'without a word. Install a release that has it'
  );
}

/** What the rerank-options probe is asked to verify on the installed `@framers/agentos`. */
export interface GmiRerankOptionsAsk {
  /** Probe `memory.recall.rerank.maxCandidates` when true. */
  maxCandidates?: boolean;
  /** Probe `memory.recall.rerank.timeoutMs` when true. */
  timeoutMs?: boolean;
  /** The installed `@framers/agentos` version; `AGENTOS_VERSION` when omitted. */
  installed?: string;
}

/**
 * Why the installed `@framers/agentos` cannot run `--rerank-max-candidates` / `--rerank-timeout-ms`, or null when it
 * honors every requested option. Asked of the library itself: an agent is built on the default runtime with
 * `memory.recall.rerank` carrying `maxCandidates: 0` (and/or `timeoutMs: 0`). A release that recognizes and validates
 * the option refuses it synchronously inside `assertRecallConfig` before runtime checks, naming `option: 'rerank.maxCandidates'`
 * or `option: 'rerank.timeoutMs'`. A release that rejects only `option: 'rerank'` or builds the agent without rejecting
 * the invalid value would ignore the option silently. Nothing is sent: any built agent is closed and never asked.
 *
 * @param build - The agent factory to ask; the installed library's `agent()` when omitted.
 * @param ask - Which options to probe and the installed release.
 */
export async function gmiRerankOptionsProblem(
  build?: AgentBuild,
  ask: GmiRerankOptionsAsk = {},
): Promise<string | null> {
  const fields: Array<'maxCandidates' | 'timeoutMs'> = [];
  if (ask.maxCandidates) fields.push('maxCandidates');
  if (ask.timeoutMs) fields.push('timeoutMs');
  if (fields.length === 0) return null;

  const make: AgentBuild = build ?? ((await import('@framers/agentos/api/agent')).agent as unknown as AgentBuild);
  const { AGENTOS_VERSION } = await import('./constants.js');
  const installed = ask.installed ?? AGENTOS_VERSION;
  const probeRevision = '0'.repeat(40);

  for (const field of fields) {
    const expectedOption = `rerank.${field}`;
    const flag = field === 'maxCandidates' ? '--rerank-max-candidates' : '--rerank-timeout-ms';
    let built: unknown;
    try {
      built = make({
        provider: 'openai',
        model: 'rerank-probe',
        apiKey: 'rerank-probe',
        memory: {
          recall: {
            rerank: {
              kind: 'local',
              model: 'rerank-probe',
              revision: probeRevision,
              [field]: 0,
            },
          },
        },
      });
    } catch (error) {
      const option = (error as { option?: unknown } | null)?.option;
      if (option === expectedOption) continue;
      if (option === 'rerank') {
        return (
          `the installed @framers/agentos ${installed} does not recognize memory.recall.rerank.${field}: ` +
          `it skipped validating ${expectedOption} and refused only 'rerank', so it would ignore ${flag} without a word. ` +
          'Install a release that supports it'
        );
      }
      const message = error instanceof Error ? error.message : String(error);
      return `asking the installed @framers/agentos ${installed} whether it takes memory.recall.rerank.${field} failed: ${message}`;
    }
    try {
      await (built as { close?: () => unknown } | null)?.close?.();
    } catch {
      // The probe sent nothing; a failed close leaves nothing to report.
    }
    return (
      `the installed @framers/agentos ${installed} does not take memory.recall.rerank.${field}: it builds an agent ` +
      `with ${expectedOption} set to 0, which a release that honors the option refuses, so it would ignore ${flag} ` +
      'without a word. Install a release that has it'
    );
  }
  return null;
}
