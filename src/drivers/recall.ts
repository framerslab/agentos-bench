/**
 * @file recall.ts
 * @description The GMI driver's recall settings as the CLI takes them (`--recall`, `--gmi-memory-layout`, and `--rerank`
 * under the driver), kept apart from the driver so the CLI can check a run before it loads the agent runtime.
 */

/** How the agent's memory finds a turn's memories: `memory.recall.retrieval`. */
export type GmiRecallMode = 'dense' | 'hybrid';

/**
 * The agent's memory reranker: `memory.recall.rerank`. `none`, or a cross-encoder that runs in this process, named by
 * its Hugging Face model id and pinned to a commit of the model's repository.
 */
export type GmiRerank = 'none' | { kind: 'local'; model: string; revision: string };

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
 * `--rerank` under `--driver gmi`: `none`, or `local:<model>@<revision>`, a cross-encoder in this process at a pinned
 * commit of the model's repository. No remote provider and no LLM judge: either would send memory text out of the
 * process, and the driver measures what can become the library's default.
 */
export function parseGmiRerank(value: string): GmiRerank {
  if (value === 'none') return 'none';
  const match = /^local:([^@]+)@([^@]+)$/.exec(value);
  const model = match?.[1];
  const revision = match?.[2];
  if (!model || !revision || !MODEL_ID.test(model) || model.includes('..') || !COMMIT_ID.test(revision)) {
    throw new Error(
      `--rerank with --driver gmi must be 'none' or 'local:<model>@<revision>', where <model> is a Hugging Face model id and <revision> a whole commit id of its repository in lower case (40 or 64 hexadecimal characters); got '${value}'`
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

/**
 * Why the installed `@framers/agentos` cannot run `--gmi-memory-layout`, or null when it takes the option. Asked of the
 * library itself, never read from a version number: an agent is built on the default runtime with
 * `memory.recall.layout: 'note'`, where no cognitive memory runs. A release that has the option refuses it there,
 * naming the field (`option: 'layout'`); a release without it builds the agent and would drop the setting without a
 * word, so every row of the run would be the library's default under another name. Nothing is sent: the agent is built
 * and closed, never asked.
 *
 * @param build - The agent factory to ask; the installed library's `agent()` when omitted.
 */
export async function gmiMemoryLayoutProblem(build?: AgentBuild): Promise<string | null> {
  const make: AgentBuild = build ?? ((await import('@framers/agentos/api/agent')).agent as unknown as AgentBuild);
  const { AGENTOS_VERSION } = await import('./constants.js');
  let built: unknown;
  try {
    built = make({ provider: 'openai', model: 'layout-probe', apiKey: 'layout-probe', memory: { recall: { layout: 'note' } } });
  } catch (error) {
    if ((error as { option?: unknown } | null)?.option === 'layout') return null;
    const message = error instanceof Error ? error.message : String(error);
    return `asking the installed @framers/agentos ${AGENTOS_VERSION} whether it takes memory.recall.layout failed: ${message}`;
  }
  try {
    await (built as { close?: () => unknown } | null)?.close?.();
  } catch {
    // The probe sent nothing; a failed close leaves nothing to report.
  }
  return (
    `the installed @framers/agentos ${AGENTOS_VERSION} does not take memory.recall.layout: it builds an agent with the ` +
    'option set where no cognitive memory runs, which a release with the option refuses, so it would drop the layout ' +
    'without a word. Install a release that has it'
  );
}
