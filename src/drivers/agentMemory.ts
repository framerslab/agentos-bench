/**
 * @file agentMemory.ts
 * @description What an agent driver's agent remembers at the question (`--agent-memory`), and the label a driver run
 * is recorded under. Kept apart from the drivers so the CLI and the result store can read them without loading the
 * agent runtime.
 */
import type { MemoryFraming } from './memoryFraming.js';
import { STORE_RECALL_LIMIT } from './storeProvider.js';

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

/** The modes each driver takes. */
export const AGENT_MEMORY_MODES: Readonly<Record<'agent' | 'gmi', readonly AgentMemoryMode[]>> = {
  agent: ['default', 'on', 'frozen', 'gold'],
  gmi: ['default', 'on'],
};

/** `--agent-memory <mode>`. */
export function parseAgentMemory(value: string): AgentMemoryMode {
  if (value !== 'default' && value !== 'on' && value !== 'frozen' && value !== 'gold') {
    throw new Error(`--agent-memory must be 'default' | 'on' | 'frozen' | 'gold', got '${value}'`);
  }
  return value;
}

/** The mode a driver run answers with: the one given, else `on` under `--driver gmi` and `default` under `agent`. */
export function agentMemoryOf(config: { driver?: 'gmi' | 'agent'; agentMemory?: AgentMemoryMode }): AgentMemoryMode {
  return config.agentMemory ?? (config.driver === 'gmi' ? 'on' : 'default');
}

/**
 * The label a driver run is recorded under: in its run file's name, its summary row's key and the row's `driver`.
 * `gmi` for `--driver gmi` with memory on (the label such runs have always had); otherwise the driver and its memory
 * mode (`agent-default`, `agent-on`, `agent-frozen`, `agent-gold`, `gmi-default`). The agent driver's controls a run
 * sets follow, in this order: `--store-recall-limit` (`-recall-limit-<n>`), `--agent-memory-budget`
 * (`-memory-budget-<tokens>`) and `--memory-framing strip-datamark` (`-strip-datamark`); then a `--turn-dates` mode
 * other than `all` (`gmi-turn-dates-filed`, `agent-on-strip-datamark-turn-dates-off`), so no two rows of a table share
 * a summary row or a file. A run that sets none of them keeps the label it always had, and so does one that names a
 * control's default (`--memory-framing production`, `--store-recall-limit 8`).
 */
export function driverLabel(config: {
  driver?: 'gmi' | 'agent';
  agentMemory?: AgentMemoryMode;
  turnDates?: 'all' | 'filed' | 'off';
  memoryFraming?: MemoryFraming;
  storeRecallLimit?: number;
  agentMemoryBudget?: number;
}): string | undefined {
  if (!config.driver) return undefined;
  const mode = agentMemoryOf(config);
  const parts = [config.driver === 'gmi' && mode === 'on' ? 'gmi' : `${config.driver}-${mode}`];
  const recallLimit = namedStoreRecallLimit(config);
  if (recallLimit !== undefined) parts.push(`recall-limit-${recallLimit}`);
  if (config.agentMemoryBudget !== undefined) parts.push(`memory-budget-${config.agentMemoryBudget}`);
  if (config.memoryFraming === 'strip-datamark') parts.push('strip-datamark');
  const dates = config.turnDates ?? 'all';
  if (dates !== 'all') parts.push(`turn-dates-${dates}`);
  return parts.join('-');
}
