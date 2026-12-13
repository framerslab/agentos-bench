/**
 * @file agentMemory.ts
 * @description What an agent driver's agent remembers at the question (`--agent-memory`), and the label a driver run
 * is recorded under. Kept apart from the drivers so the CLI and the result store can read them without loading the
 * agent runtime.
 */
import { createHash } from 'node:crypto';
import type { MemoryFraming } from './memoryFraming.js';
import type { GmiRecallMode, GmiRerank } from './recall.js';
import { STORE_RECALL_LIMIT, type StoreRecallMode } from './storeProvider.js';
import { AGENTOS_VERSION, SOULED_AGENTOS_VERSION } from './constants.js';
import { atLeastRelease } from './turnDates.js';

/**
 * The recall limit a run names apart from the store's own: the one given, unless it is the store's own limit (8), which
 * is the run that names none. Undefined then, so an explicit 8 shares the row and the cache key of `agent-on`.
 */
export function namedStoreRecallLimit(config: { storeRecallLimit?: number }): number | undefined {
  return config.storeRecallLimit === STORE_RECALL_LIMIT ? undefined : config.storeRecallLimit;
}

/**
 * `--agent-memory`:
 * - `default`: the kind as the library builds it, with no memory option (`agent()` and `gmi()` then recall nothing);
 * - `on`: `agent()` with a `Memory` store as its memory provider (`--driver agent`), or `gmi()` with cognitive memory
 *   (`--driver gmi`, the driver's behaviour when the flag is unset);
 * - `frozen`: `agent()` handed, as its memory provider's whole recall, the block a `--driver gmi` run delivered on the
 *   same case (`--frozen-from <that run file>`, made with `--keep-prompts`);
 * - `gold`: `agent()` handed the case's gold sessions, whole.
 */
export type AgentMemoryMode = 'default' | 'on' | 'frozen' | 'gold';

/** The drivers a run can answer through (`--driver`). */
export type DriverName = 'gmi' | 'agent' | 'souled';

/**
 * The modes each driver takes. The souled driver takes none: its memory is the soul's, and `--souled-mode` picks the
 * runtime and whether cognitive memory runs over the soul's store.
 */
export const AGENT_MEMORY_MODES: Readonly<Record<DriverName, readonly AgentMemoryMode[]>> = {
  agent: ['default', 'on', 'frozen', 'gold'],
  gmi: ['default', 'on'],
  souled: ['default'],
};

/**
 * `--souled-mode`, the row a `--driver souled` run answers as:
 * - `legacy`: `souledAgent({ runtime: 'legacy' })`, the soul's store recalled by keyword;
 * - `gmi`: `souledAgent({ runtime: 'gmi' })` with cognitive memory off, the soul's store recalled by keyword (the
 *   library's default, and the driver's when the flag is unset);
 * - `gmi-memory`: `souledAgent({ runtime: 'gmi', memory })`, cognitive memory over the soul's store.
 */
export type SouledMode = 'legacy' | 'gmi' | 'gmi-memory';

export const SOULED_MODES: readonly SouledMode[] = ['legacy', 'gmi', 'gmi-memory'];

/** `--souled-mode <mode>`. */
export function parseSouledMode(value: string): SouledMode {
  if (!(SOULED_MODES as readonly string[]).includes(value)) {
    throw new Error(`--souled-mode must be 'legacy' | 'gmi' | 'gmi-memory', got '${value}'`);
  }
  return value as SouledMode;
}

/**
 * Why `--driver souled` cannot run on the installed release, or null: a release older than {@link SOULED_AGENTOS_VERSION}
 * would build another agent than the row names (0.19.3's `souledAgent()` takes no `runtime` and hands its options to
 * `agent()`).
 */
export function souledAgentosProblem(installed: string = AGENTOS_VERSION): string | null {
  if (atLeastRelease(installed, SOULED_AGENTOS_VERSION)) return null;
  return (
    `the souled driver builds souledAgent() as @framers/agentos ${SOULED_AGENTOS_VERSION} or newer does; ` +
    `the installed release is ${installed}. Install ${SOULED_AGENTOS_VERSION} or newer`
  );
}

/** The mode a souled run answers as: the one given, else `gmi`, `souledAgent()`'s own runtime with cognitive memory off. */
export function souledModeOf(config: { souledMode?: SouledMode }): SouledMode {
  return config.souledMode ?? 'gmi';
}

/** The recall settings a souled row may set (`--budget`, `--gmi-memory-layout`, `--recall`, `--rerank`, `--rerank-max-candidates`, `--rerank-timeout-ms`, `--graph-activation`, `--graphrag`). */
export interface SouledRecall {
  budgetTokens?: number;
  layout?: string;
  retrieval?: GmiRecallMode;
  rerank?: GmiRerank;
  graphActivation?: boolean;
  graphRag?: boolean;
}

/** Canonical plain copy of a `GmiRerank` value in fixed property order (no prototype getters or key-order drift). */
export function canonicalGmiRerank(rerank: GmiRerank): GmiRerank {
  if (rerank === 'none') return 'none';
  const { model, revision, maxCandidates, timeoutMs } = rerank;
  return {
    kind: 'local',
    model,
    revision,
    ...(maxCandidates !== undefined ? { maxCandidates } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

/**
 * The recall settings a `gmi-memory` row hands the soul's cognitive memory: the budget (`--budget`), the layout
 * (`--gmi-memory-layout`), the retrieval mode (`--recall`), the reranker (`--rerank`), and the graph flags
 * (`--graph-activation`, `--graphrag`), each only when the run sets it, in that order, and nothing else of the run's
 * `gmiRecall`.
 */
export function souledRecallOf<R extends SouledRecall>(
  config: { gmiRecall?: R },
): Pick<R, 'budgetTokens' | 'layout' | 'retrieval' | 'rerank' | 'graphActivation' | 'graphRag'> {
  const recall: SouledRecall = config.gmiRecall ?? {};
  return {
    ...(recall.budgetTokens !== undefined ? { budgetTokens: recall.budgetTokens } : {}),
    ...(recall.layout !== undefined ? { layout: recall.layout } : {}),
    ...(recall.retrieval !== undefined ? { retrieval: recall.retrieval } : {}),
    ...(recall.rerank !== undefined ? { rerank: canonicalGmiRerank(recall.rerank) } : {}),
    ...(recall.graphActivation === true ? { graphActivation: true } : {}),
    ...(recall.graphRag === true ? { graphRag: true } : {}),
  } as unknown as Pick<R, 'budgetTokens' | 'layout' | 'retrieval' | 'rerank' | 'graphActivation' | 'graphRag'>;
}

/** `--agent-memory <mode>`. */
export function parseAgentMemory(value: string): AgentMemoryMode {
  if (value !== 'default' && value !== 'on' && value !== 'frozen' && value !== 'gold') {
    throw new Error(`--agent-memory must be 'default' | 'on' | 'frozen' | 'gold', got '${value}'`);
  }
  return value;
}

/** The mode a driver run answers with: the one given, else `on` under `--driver gmi` and `default` under `agent`. */
export function agentMemoryOf(config: { driver?: DriverName; agentMemory?: AgentMemoryMode }): AgentMemoryMode {
  return config.agentMemory ?? (config.driver === 'gmi' ? 'on' : 'default');
}

/** Stable filename/row-label segment for a local reranker (including optional candidate window and timeout). */
function localRerankLabelPart(rr: Exclude<GmiRerank, 'none'>): string {
  const digestInput =
    `${rr.model}@${rr.revision}` +
    (rr.maxCandidates !== undefined ? `|c=${rr.maxCandidates}` : '') +
    (rr.timeoutMs !== undefined ? `|t=${rr.timeoutMs}` : '');
  const digest = createHash('sha256').update(digestInput).digest('hex').slice(0, 12);
  const rawHint = rr.model.slice(0, 48).replace(/[^A-Za-z0-9.-]/g, '-');
  let start = 0;
  let end = rawHint.length;
  while (start < end && rawHint[start] === '-') start += 1;
  while (end > start && rawHint[end - 1] === '-') end -= 1;
  const hint = rawHint.slice(start, end).slice(0, 24);
  return hint ? `rerank-local-${hint}-${digest}` : `rerank-local-${digest}`;
}

/**
 * The label a driver run is recorded under: in its run file's name, its summary row's key and the row's `driver`.
 * `gmi` for `--driver gmi` with memory on (the label such runs have always had; appending a reranker digest suffix
 * only when `--rerank-max-candidates` or `--rerank-timeout-ms` is set so sweeps over rerank limits never overwrite
 * each other in the rolling summary); `souled-<mode>` for `--driver souled`
 * (`souled-legacy`, `souled-gmi`, `souled-gmi-memory`); otherwise the driver and its memory mode (`agent-default`,
 * `agent-on`, `agent-frozen`, `agent-gold`, `gmi-default`). The agent driver's controls a run
 * sets follow, in this order: `--store-recall-limit` (`-recall-limit-<n>`), `--agent-memory-budget`
 * (`-memory-budget-<tokens>`) and `--memory-framing strip-datamark` (`-strip-datamark`); a souled row's recall budget
 * (`--budget`, `-budget-<tokens>`), layout (`--gmi-memory-layout`, `-layout-<layout>`) and retrieval mode (`--recall`,
 * `-recall-<mode>`) follow its mode and `-resend-memory`; then a `--turn-dates` mode
 * other than `all` (`gmi-turn-dates-filed`, `agent-on-strip-datamark-turn-dates-off`), so no two rows of a table share
 * a summary row or a file. A run that sets none of them keeps the label it always had, and so does one that names a
 * control's default (`--memory-framing production`, `--store-recall-limit 8`).
 */
export function driverLabel(config: {
  driver?: DriverName;
  agentMemory?: AgentMemoryMode;
  souledMode?: SouledMode;
  gmiResendMemory?: boolean;
  premiseGuardrail?: boolean;
  turnDates?: 'all' | 'filed' | 'off';
  memoryFraming?: MemoryFraming;
  storeRecallLimit?: number;
  storeRecallMode?: StoreRecallMode;
  agentMemoryBudget?: number;
  gmiRecall?: {
    budgetTokens?: number;
    layout?: string;
    retrieval?: GmiRecallMode;
    rerank?: GmiRerank;
    graphActivation?: boolean;
    graphRag?: boolean;
  };
}): string | undefined {
  if (!config.driver) return undefined;
  const mode = agentMemoryOf(config);
  const parts = [
    config.driver === 'souled'
      ? `souled-${souledModeOf(config)}`
      : config.driver === 'gmi' && mode === 'on'
        ? 'gmi'
        : `${config.driver}-${mode}`,
  ];
  if (config.gmiResendMemory) parts.push('resend-memory');
  if (config.premiseGuardrail) parts.push('premise-guardrail');
  // A souled row's recall settings: two runs of one mode at different budgets, layouts, retrieval modes, or rerankers
  // never share a file or a row. `--driver gmi` rows keep the labels they always had unless rerank window/timeout
  // limits are configured, in which case a deterministic reranker suffix separates sweep rows in the summary.
  if (config.driver === 'souled') {
    if (config.gmiRecall?.budgetTokens !== undefined) parts.push(`budget-${config.gmiRecall.budgetTokens}`);
    if (config.gmiRecall?.layout !== undefined) parts.push(`layout-${config.gmiRecall.layout}`);
    if (config.gmiRecall?.retrieval !== undefined) parts.push(`recall-${config.gmiRecall.retrieval}`);
    if (config.gmiRecall?.rerank !== undefined) {
      const rr = canonicalGmiRerank(config.gmiRecall.rerank);
      parts.push(rr === 'none' ? 'rerank-none' : localRerankLabelPart(rr));
    }
  } else if (config.driver === 'gmi' && mode === 'on' && config.gmiRecall?.rerank !== undefined) {
    const rr = canonicalGmiRerank(config.gmiRecall.rerank);
    if (rr !== 'none' && (rr.maxCandidates !== undefined || rr.timeoutMs !== undefined)) {
      parts.push(localRerankLabelPart(rr));
    }
  }
  if ((config.driver === 'souled' && souledModeOf(config) === 'gmi-memory') || (config.driver === 'gmi' && mode === 'on')) {
    if (config.gmiRecall?.graphActivation === true) parts.push('graph-act');
    if (config.gmiRecall?.graphRag === true) parts.push('graphrag');
  }
  if (config.storeRecallMode === 'dense') parts.push('recall-dense');
  const recallLimit = namedStoreRecallLimit(config);
  if (recallLimit !== undefined) parts.push(`recall-limit-${recallLimit}`);
  if (config.agentMemoryBudget !== undefined) parts.push(`memory-budget-${config.agentMemoryBudget}`);
  if (config.memoryFraming === 'strip-datamark') parts.push('strip-datamark');
  const dates = config.turnDates ?? 'all';
  if (dates !== 'all') parts.push(`turn-dates-${dates}`);
  return parts.join('-');
}
