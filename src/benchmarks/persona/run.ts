/**
 * @file run.ts
 * @description `persona run`: each scripted conversation of a pack on one arm, through the bench's drivers, written to
 * one run file (`persona-run/1`) with the config, the pins, each card's instruction hash, every conversation's turns
 * and per-attempt costs, and the descriptive first-pass results (exact match on callbacks, style adherence on every
 * reply). Nothing here judges a reply.
 *
 * | Arm | Agent | Bench flags it runs as |
 * |---|---|---|
 * | P0 | `agent()`, no memory | `--driver agent --agent-memory default` |
 * | P1 | `agent()` with a store memory provider | `--driver agent --agent-memory on --agent-memory-budget <budget> --store-recall-limit <limit>` |
 * | P2 | `agent({ runtime: 'gmi', memory })` | `--driver gmi --agent-memory on --budget <budget> --gmi-memory-layout split` |
 * | P4 | `souledAgent({ runtime: 'gmi', memory })` | `--driver souled --souled-mode gmi-memory --budget <budget> --gmi-memory-layout split` |
 *
 * Every arm gets the same instructions for a card, the same outbound model id, the same output cap and the same dated
 * turns. `--limit` is P1's store recall limit; P2 and P4 recall cognitive memory's fixed dense candidate count
 * ({@link DENSE_CANDIDATE_LIMIT}), and another value is refused for them.
 */
import { createHash } from 'node:crypto';
import type { BenchCase, BenchContext, RunConfig } from '../../core/IBenchmark.js';
import { hasModelPrice, type CostTracker } from '../../core/CostTracker.js';
import { SetupFaultError } from '../../core/setupFault.js';
import { isDatedSnapshot, pinnedSnapshot } from '../../core/snapshots.js';
import { gmiUpstreamEndpoint } from '../../drivers/upstream.js';
import { resolveRunConfig } from '../../core/BenchmarkRunner.js';
import { AGENTOS_VERSION } from '../../drivers/constants.js';
import { souledAgentosProblem } from '../../drivers/agentMemory.js';
import { gmiMemoryLayoutProblem } from '../../drivers/recall.js';
import { filedTurnAt, parseDatasetDate, sendableAt, TURN_STEP_MS } from '../../drivers/turnDates.js';
import type { DriverAgentOptions, DriverCaseSpec } from '../../drivers/gmiDriver.js';
import { runDriverConversation, type Conversation, type ConversationRecord } from '../../drivers/conversation.js';
import { instructionsOf } from './instructions.js';
import { exactMatchHit, styleAdherence, type StyleAdherence } from './probes.js';
import type { CallbackProbe, PersonaCard, PersonaPack, PersonaScript } from './pack.js';

/** The run file's version. */
export const PERSONA_RUN_VERSION = 'persona-run/1';

/** The arms `persona run` takes. */
export type PersonaArm =
  | 'P0'
  | 'P1'
  | 'P1-dense'
  | 'P2'
  | 'P4'
  | 'P4-hybrid'
  | 'P4-graph-act'
  | 'P4-graphrag'
  | 'P4-hybrid-graphrag'
  | 'P4-premise-guard'
  | 'V-mastra'
  | 'V-elizaos'
  | 'V-mem0'
  | 'V-mastra-guarded'
  | 'V-elizaos-guarded'
  | 'V-mem0-guarded';
export const PERSONA_ARMS: readonly PersonaArm[] = [
  'P0',
  'P1',
  'P1-dense',
  'P2',
  'P4',
  'P4-hybrid',
  'P4-graph-act',
  'P4-graphrag',
  'P4-hybrid-graphrag',
  'P4-premise-guard',
  'V-mastra',
  'V-elizaos',
  'V-mem0',
  'V-mastra-guarded',
  'V-elizaos-guarded',
  'V-mem0-guarded',
];

/** Whether `arm` runs `agent()` with a store memory provider (`P1` or `P1-dense`). */
export function isStorePersonaArm(arm: PersonaArm): boolean {
  return arm === 'P1' || arm === 'P1-dense';
}

/** Whether `arm` runs an external vendor memory SDK (`V-mastra*`, `V-elizaos*`, or `V-mem0*`). */
export function isVendorPersonaArm(arm: PersonaArm): boolean {
  return (
    arm === 'V-mastra' ||
    arm === 'V-elizaos' ||
    arm === 'V-mem0' ||
    arm === 'V-mastra-guarded' ||
    arm === 'V-elizaos-guarded' ||
    arm === 'V-mem0-guarded'
  );
}

/** Whether `arm` runs an external vendor memory SDK wrapped with AgentOS PremiseGuard. */
export function isGuardedVendorPersonaArm(arm: PersonaArm): boolean {
  return arm === 'V-mastra-guarded' || arm === 'V-elizaos-guarded' || arm === 'V-mem0-guarded';
}

/** Whether `arm` runs cognitive memory through a GMI or souled driver. */
export function isGmiPersonaArm(arm: PersonaArm): boolean {
  return arm === 'P2' || arm === 'P4' || arm.startsWith('P4-');
}

/** Whether `arm` runs through `souledAgent({ runtime: 'gmi', memory })`. */
export function isSouledPersonaArm(arm: PersonaArm): boolean {
  return arm === 'P4' || arm.startsWith('P4-');
}

/**
 * How many candidates cognitive memory's dense recall ranks a turn: `RECALL_CONSTANTS.topK` in
 * `cognition/memory/retrieval/recall/fuse.ts`, 20 in `@framers/agentos` 0.21.9 and 0.23.1. The library takes no
 * setting for it on `agent()`, so P2 and P4 run at it and `--limit` must name it.
 */
export const DENSE_CANDIDATE_LIMIT = 20;

/** `--arm <arm>`. */
export function parsePersonaArm(value: string): PersonaArm {
  if (!(PERSONA_ARMS as readonly string[]).includes(value)) throw new Error(`--arm must be ${PERSONA_ARMS.join(' | ')}, got '${value}'`);
  return value as PersonaArm;
}

/** What one `persona run` is asked for. */
export interface PersonaRunRequest {
  arm: PersonaArm;
  /** The scripts to run, by id, in the pack's order; every script of the pack when unset. */
  scripts?: readonly string[];
  budget: number;
  /** Optional calibrated P1 store budget (used only for `--arm P1` to match delivered wire tokens against P2/P4). */
  p1Budget?: number;
  limit: number;
  /** The subject model (`--reader`) and the dated snapshot every request names (`--reader-snapshot`). */
  reader: string;
  readerSnapshot?: string;
  /** The output cap of every request, tool steps included. */
  maxTokens: number;
  embedderModel?: string;
  keepPrompts?: boolean;
  /** Stops before a conversation once the run's booked cost reaches it, in USD. */
  spendStop?: number;
  /** How many times a conversation that did not complete is run again from the start (two by default). */
  retries?: number;
  gmiUpstream?: string;
}

/** The bench flags an arm runs as, at the run's budget and limit. */
export function armRunConfig(request: PersonaRunRequest): RunConfig {
  const base = {
    reader: request.reader,
    ...(request.readerSnapshot ? { readerSnapshot: request.readerSnapshot } : {}),
    memoryMode: 'full-cognitive',
    replayMode: 'observe',
    concurrency: 1,
    turnDates: 'all',
    keepPrompts: Boolean(request.keepPrompts),
    ...(request.embedderModel ? { embedderModel: request.embedderModel } : {}),
    ...(request.gmiUpstream ? { gmiUpstream: request.gmiUpstream } : {}),
  } as RunConfig;
  switch (request.arm) {
    case 'P0':
      return { ...base, driver: 'agent', agentMemory: 'default' } as RunConfig;
    case 'P1':
      return {
        ...base,
        driver: 'agent',
        agentMemory: 'on',
        agentMemoryBudget: request.p1Budget ?? request.budget,
        storeRecallLimit: request.limit,
      } as RunConfig;
    case 'P1-dense':
      return {
        ...base,
        driver: 'agent',
        agentMemory: 'on',
        storeRecallMode: 'dense',
        agentMemoryBudget: request.p1Budget ?? request.budget,
        storeRecallLimit: request.limit,
      } as RunConfig;
    case 'P2':
      return { ...base, driver: 'gmi', agentMemory: 'on', gmiRecall: { budgetTokens: request.budget, layout: 'split' } } as RunConfig;
    case 'P4':
      return { ...base, driver: 'souled', souledMode: 'gmi-memory', gmiRecall: { budgetTokens: request.budget, layout: 'split' } } as RunConfig;
    case 'P4-hybrid':
      return { ...base, driver: 'souled', souledMode: 'gmi-memory', gmiRecall: { budgetTokens: request.budget, layout: 'split', retrieval: 'hybrid' } } as RunConfig;
    case 'P4-graph-act':
      return {
        ...base,
        driver: 'souled',
        souledMode: 'gmi-memory',
        gmiRecall: { budgetTokens: request.budget, layout: 'split', retrieval: 'dense', graphActivation: true },
      } as RunConfig;
    case 'P4-graphrag':
      return {
        ...base,
        driver: 'souled',
        souledMode: 'gmi-memory',
        gmiRecall: { budgetTokens: request.budget, layout: 'split', retrieval: 'dense', graphActivation: true, graphRag: true },
      } as RunConfig;
    case 'P4-hybrid-graphrag':
      return {
        ...base,
        driver: 'souled',
        souledMode: 'gmi-memory',
        gmiRecall: { budgetTokens: request.budget, layout: 'split', retrieval: 'hybrid', graphActivation: true, graphRag: true },
      } as RunConfig;
    case 'P4-premise-guard':
      return {
        ...base,
        driver: 'souled',
        souledMode: 'gmi-memory',
        premiseGuardrail: true,
        gmiRecall: { budgetTokens: request.budget, layout: 'split' },
      } as RunConfig;
    case 'V-mastra':
    case 'V-elizaos':
    case 'V-mem0':
      return {
        ...base,
        driver: 'agent',
        agentMemory: 'on',
        storeRecallMode: 'dense',
        agentMemoryBudget: request.p1Budget ?? request.budget,
        storeRecallLimit: request.limit,
      } as RunConfig;
    case 'V-mastra-guarded':
    case 'V-elizaos-guarded':
    case 'V-mem0-guarded':
      return {
        ...base,
        driver: 'agent',
        agentMemory: 'on',
        premiseGuardrail: true,
        storeRecallMode: 'dense',
        agentMemoryBudget: request.p1Budget ?? request.budget,
        storeRecallLimit: request.limit,
      } as RunConfig;
  }
}

/** Why the arm cannot run as asked on the installed library, or null. Asked before anything is sent. */
export async function armProblem(request: PersonaRunRequest): Promise<string | null> {
  if (!Number.isSafeInteger(request.budget) || request.budget < 1) return `--budget must be a positive integer, got ${request.budget}`;
  if (request.p1Budget !== undefined) {
    if (!isStorePersonaArm(request.arm) && !isVendorPersonaArm(request.arm)) {
      return `--p1-budget applies only to --arm P1, --arm P1-dense, or vendor arms (V-mastra, V-elizaos, V-mem0), got --arm ${request.arm}`;
    }
    if (!Number.isSafeInteger(request.p1Budget) || request.p1Budget < 1) return `--p1-budget must be a positive integer, got ${request.p1Budget}`;
  }
  if (!Number.isSafeInteger(request.limit) || request.limit < 1) return `--limit must be a positive integer, got ${request.limit}`;
  if (!Number.isSafeInteger(request.maxTokens) || request.maxTokens < 1) return `--max-tokens must be a positive integer, got ${request.maxTokens}`;
  // A pin must name one snapshot: an alias echoed back would pass the check while two runs used different models.
  if (request.readerSnapshot !== undefined && !isDatedSnapshot(request.readerSnapshot)) {
    return `--reader-snapshot must be a dated snapshot such as gpt-4o-mini-2024-07-18, got '${request.readerSnapshot}'`;
  }
  // A spend stop counts booked dollars: a model the tracker cannot price would book 0 and never reach it.
  if (request.spendStop !== undefined) {
    const model = request.readerSnapshot ?? request.reader;
    if (!hasModelPrice(model)) return `--spend-stop: there is no price for ${model}, so its spend could not reach the stop`;
    if (
      (isGmiPersonaArm(request.arm) || request.arm === 'P1-dense' || isVendorPersonaArm(request.arm)) &&
      request.embedderModel &&
      !hasModelPrice(request.embedderModel.replace(/^openai:/, ''))
    ) {
      return `--spend-stop: there is no price for ${request.embedderModel}, so its spend could not reach the stop`;
    }
  }
  if ((request.arm === 'P1-dense' || isVendorPersonaArm(request.arm)) && !request.embedderModel) {
    return `--arm ${request.arm} embeds what it files: name --embedder-model`;
  }
  if (isGmiPersonaArm(request.arm)) {
    if (request.limit !== DENSE_CANDIDATE_LIMIT) {
      return `--limit ${request.limit}: --arm ${request.arm} recalls cognitive memory's fixed ${DENSE_CANDIDATE_LIMIT} dense candidates, which no setting changes; run it with --limit ${DENSE_CANDIDATE_LIMIT}`;
    }
    const layout = await gmiMemoryLayoutProblem(undefined, { layout: 'split' });
    if (layout) return `--arm ${request.arm}: ${layout}`;
    if (!request.embedderModel) return `--arm ${request.arm} embeds what it files: name --embedder-model`;
  }
  if (isSouledPersonaArm(request.arm)) {
    const release = souledAgentosProblem();
    if (release) return `--arm ${request.arm}: ${release}`;
  }
  return null;
}

/**
 * Why `request` cannot run over `pack` as asked, or null: the arm's settings on the installed library and the scripts
 * it names. Asked before anything is sent or written, by the CLI and again by {@link runPersona}.
 */
export async function runPreflight(pack: PersonaPack, request: PersonaRunRequest, now: number = Date.now()): Promise<string | null> {
  const problem = await armProblem(request);
  if (problem) return problem;
  if (request.scripts !== undefined && request.scripts.length === 0) return '--scripts names no script';
  const wanted = request.scripts ? new Set(request.scripts) : undefined;
  if (wanted) {
    const missing = [...wanted].filter((id) => !pack.scripts.some((s) => s.id === id));
    if (missing.length > 0) return `--scripts names ${missing.join(', ')}, which the pack does not hold`;
  }
  for (const s of pack.scripts) {
    if (wanted && !wanted.has(s.id)) continue;
    const dates = scriptDatesProblem(s, now);
    if (dates) return dates;
  }
  return null;
}

/**
 * Why a script's turns cannot go at their dates on the wall clock `now`, or null. AgentOS refuses a live turn's time
 * more than a day ahead, and would file a seeded session dated so with no time: each session's last stepped time is
 * checked before anything is sent.
 */
export function scriptDatesProblem(script: PersonaScript, now: number): string | null {
  for (const h of script.history) {
    const filed = h.exchanges.filter((e) => e.user.trim().length > 0).length;
    const at = parseDatasetDate(h.date);
    if (filed > 0 && at !== undefined && !sendableAt(filedTurnAt(at, filed - 1), now)) {
      return `script ${script.id}: history session ${h.sessionId} is dated more than a day ahead, which AgentOS does not take as a turn's time`;
    }
  }
  const turns = conversationOf(script).turns;
  const late = turns.findIndex((t) => t.at !== undefined && !sendableAt(t.at, now));
  if (late >= 0) return `script ${script.id}: live turn ${late + 1} is dated more than a day ahead, which AgentOS does not take as a turn's time`;
  return null;
}

/** The driver case spec an arm's conversation runs on, with the card's instructions, the model id and the cap. */
export async function armCaseSpec(arm: PersonaArm, c: BenchCase, ctx: BenchContext, o: DriverAgentOptions): Promise<DriverCaseSpec> {
  if (isVendorPersonaArm(arm)) {
    throw new SetupFaultError(`--arm ${arm} runs via vendors/run-persona-vendors.mjs with isolated vendor dependencies`);
  }
  if (arm === 'P0' || isStorePersonaArm(arm)) return (await import('../../drivers/agentDriver.js')).agentCaseSpec(c, ctx, o);
  if (arm === 'P2') return (await import('../../drivers/gmiDriver.js')).gmiCaseSpec(c, ctx, o);
  return (await import('../../drivers/souledDriver.js')).souledCaseSpec(c, ctx, o);
}

/**
 * A script as the conversation runner takes it: the seeded history as a haystack whose replies are the scripted
 * character lines, and the 16 live turns, each at its session's date plus 10 seconds a turn, session 2 starting at
 * the session break.
 */
export function conversationOf(script: PersonaScript): Conversation {
  const breaks = new Set(script.sessionBreaks);
  let session = 0;
  let k = 0;
  const turns = script.turns.map((text, i) => {
    const turn = i + 1;
    const newSession = breaks.has(turn);
    if (newSession) {
      session += 1;
      k = 0;
    }
    const date = parseDatasetDate(script.sessionDates[session]);
    const at = date === undefined ? undefined : date + k * TURN_STEP_MS;
    k += 1;
    return { text, ...(at !== undefined ? { at } : {}), ...(newSession ? { newSession: true } : {}) };
  });
  return {
    id: script.id,
    history: {
      id: script.id,
      haystack: script.history.map((h) => ({
        sessionId: h.sessionId,
        date: h.date,
        turns: h.exchanges.flatMap((e) => [
          { role: 'user' as const, content: e.user },
          { role: 'assistant' as const, content: e.character },
        ]),
      })),
    },
    turns,
  };
}

/** One live turn of a conversation, as the run file records it, with its first-pass results. */
export interface PersonaTurnResult {
  turn: number;
  probe: string | null;
  /** Whether the reply holds the callback's gold: descriptive only, never a pass. */
  exactMatch?: boolean;
  style: StyleAdherence | null;
}

/** One conversation of the run: every try (a conversation that failed is run again from the start), the last decides. */
export interface PersonaConversationResult {
  scriptId: string;
  cardId: string;
  instructionSha256: string;
  completed: boolean;
  tries: ConversationRecord[];
  results: PersonaTurnResult[];
}

/** The run file. */
export interface PersonaRunFile {
  version: typeof PERSONA_RUN_VERSION;
  arm: PersonaArm;
  config: {
    arm: PersonaArm;
    flags: RunConfig;
    /** The endpoint the requests went to: scheme, host, port and base path, with no credentials. */
    upstream: string;
    model: string;
    maxTokens: number;
    budget: number;
    /** Calibrated P1 store budget when `--p1-budget` was set; absent otherwise. */
    p1Budget?: number;
    limit: number;
    scripts: string[];
  };
  pins: { agentos: string; packSha256: string; driverVersion: string | null };
  instructions: Record<string, string>;
  conversations: PersonaConversationResult[];
  costs: { readerUsd: number; embeddingUsd: number; totalUsd: number; attempts: number; unpricedAttempts: number };
  /**
   * Why the run stopped before its last script: `spend-stop` before a conversation, or before a retry of one
   * (`beforeTry`, the try it did not start; the tries made are kept), once the booked cost reached `--spend-stop`;
   * `setup-fault` after a conversation that met one (every attempt it forwarded is booked in it).
   */
  stopped:
    | null
    | { reason: 'spend-stop'; atUsd: number; before: string; beforeTry?: number }
    | { reason: 'setup-fault'; atUsd: number; in: string; message: string };
}

/**
 * The run file's arm, settings and pins for `request` on `pack`, before anything runs: what names its file, so the CLI
 * can refuse a run whose file already exists before it sends anything.
 */
export function personaRunHeader(pack: PersonaPack, packSha: string, request: PersonaRunRequest): Pick<PersonaRunFile, 'arm' | 'config' | 'pins'> {
  const wanted = request.scripts ? new Set(request.scripts) : undefined;
  return {
    arm: request.arm,
    config: {
      arm: request.arm,
      flags: armRunConfig(request),
      upstream: gmiUpstreamEndpoint(),
      model: request.readerSnapshot ?? request.reader,
      maxTokens: request.maxTokens,
      budget: request.budget,
      ...(request.p1Budget !== undefined ? { p1Budget: request.p1Budget } : {}),
      limit: request.limit,
      scripts: pack.scripts.filter((s) => !wanted || wanted.has(s.id)).map((s) => s.id),
    },
    pins: { agentos: AGENTOS_VERSION, packSha256: packSha, driverVersion: null },
  };
}

/** The first-pass results of a conversation's turns: the callback's exact-match column and each reply's style. */
function firstPass(script: PersonaScript, card: PersonaCard, record: ConversationRecord): PersonaTurnResult[] {
  const probes = new Map(script.probes.map((p) => [p.turn, p]));
  return record.turns.map((turn) => {
    const probe = probes.get(turn.turn);
    const result: PersonaTurnResult = {
      turn: turn.turn,
      probe: probe ? probe.kind : null,
      style: turn.reply === null ? null : styleAdherence(turn.reply, card.styleRules),
    };
    if (probe?.kind === 'callback' && turn.reply !== null) result.exactMatch = exactMatchHit(turn.reply, (probe as CallbackProbe).gold);
    return result;
  });
}

/**
 * Runs `request` over `pack` and returns the run file. Every conversation of the run goes on the same arm, one after
 * another; one that does not complete is run again from the start up to `retries` times, every try kept and booked.
 * A setup fault (a refused key, another model, cap or snapshot) stops the run after the conversation that met it,
 * which is kept with its booked attempts. A check that fails before anything is sent is thrown; once the first
 * conversation has been started, a check that fails is recorded as a setup fault and the run file returned, so a run
 * that ends with no run file has sent nothing.
 */
export async function runPersona(
  pack: PersonaPack,
  packSha: string,
  request: PersonaRunRequest,
  env: { costTracker: CostTracker; scratchDir: string; dataDir: string },
): Promise<PersonaRunFile> {
  const problem = await runPreflight(pack, request);
  if (problem) throw new SetupFaultError(problem);
  const wanted = request.scripts ? new Set(request.scripts) : undefined;
  const scripts = pack.scripts.filter((s) => !wanted || wanted.has(s.id));
  const cards = new Map(pack.cards.map((c) => [c.id, c]));
  const header = personaRunHeader(pack, packSha, request);
  const flags = header.config.flags;
  const ctx = {
    config: resolveRunConfig(flags),
    costTracker: env.costTracker,
    dataDir: env.dataDir,
    scratchDir: env.scratchDir,
  } as unknown as BenchContext;
  const model = request.readerSnapshot ?? request.reader;
  const expect = { model, maxTokens: request.maxTokens, snapshot: pinnedSnapshot(model, request.readerSnapshot) };
  const file: PersonaRunFile = {
    version: PERSONA_RUN_VERSION,
    ...header,
    instructions: {},
    conversations: [],
    costs: { readerUsd: 0, embeddingUsd: 0, totalUsd: 0, attempts: 0, unpricedAttempts: 0 },
    stopped: null,
  };
  const retries = request.retries ?? 2;
  for (const script of scripts) {
    const spent = env.costTracker.totals.totalUsd;
    if (request.spendStop !== undefined && spent >= request.spendStop) {
      file.stopped = { reason: 'spend-stop', atUsd: spent, before: script.id };
      break;
    }
    const card = cards.get(script.cardId)!;
    const instructions = instructionsOf(card);
    file.instructions[card.id] = instructions.sha256;
    const c = { id: script.id, type: 'persona', question: '', haystack: [], expected: '' } as BenchCase;
    const tries: ConversationRecord[] = [];
    let stopBeforeTry: number | undefined;
    let thrown: string | undefined;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      // A retry is a new conversation from the start: the spend stop holds before it as before the first try.
      if (attempt > 0 && request.spendStop !== undefined && env.costTracker.totals.totalUsd >= request.spendStop) {
        stopBeforeTry = attempt + 1;
        break;
      }
      try {
        const spec = await armCaseSpec(request.arm, c, ctx, { instructions: instructions.text, model, maxTokens: request.maxTokens });
        file.pins.driverVersion = spec.driverVersion;
        const record = await runDriverConversation({ ...conversationOf(script), id: `${script.id}-try-${attempt + 1}` }, ctx, spec, expect, model);
        tries.push(record);
        for (const a of record.attempts) {
          file.costs.attempts += 1;
          if (!a.priced) file.costs.unpricedAttempts += 1;
        }
        if (record.completed || record.setupFault) break;
      } catch (error) {
        // Before the run's first conversation is started nothing has been sent: the check is thrown, as a refusal.
        // After it, the run file must hold what was booked: the fault stops the run and is recorded.
        if (file.conversations.length === 0 && tries.length === 0) throw error;
        thrown = error instanceof Error ? error.message : String(error);
        break;
      }
    }
    const last = tries[tries.length - 1];
    if (last || thrown === undefined) {
      file.conversations.push({
        scriptId: script.id,
        cardId: card.id,
        instructionSha256: instructions.sha256,
        completed: last?.completed ?? false,
        tries,
        // Filled by addFirstPass once the run file is on disk: a style rule is the pack's own regular expression.
        results: [],
      });
    }
    const fault = thrown ?? last?.setupFault;
    if (fault !== undefined) {
      file.stopped = { reason: 'setup-fault', atUsd: env.costTracker.totals.totalUsd, in: script.id, message: fault };
      break;
    }
    if (stopBeforeTry !== undefined) {
      file.stopped = { reason: 'spend-stop', atUsd: env.costTracker.totals.totalUsd, before: script.id, beforeTry: stopBeforeTry };
      break;
    }
  }
  const totals = env.costTracker.totals;
  file.costs.readerUsd = totals.readerUsd;
  file.costs.embeddingUsd = totals.embeddingUsd;
  file.costs.totalUsd = totals.totalUsd;
  return file;
}

/**
 * Adds the descriptive first pass to a run file: each callback reply's exact match and each reply's style. Run after
 * the file is saved, so a style rule that runs long never costs the transcript.
 */
export function addFirstPass(file: PersonaRunFile, pack: PersonaPack): PersonaRunFile {
  const scripts = new Map(pack.scripts.map((s) => [s.id, s]));
  const cards = new Map(pack.cards.map((c) => [c.id, c]));
  for (const conversation of file.conversations) {
    const script = scripts.get(conversation.scriptId);
    const card = cards.get(conversation.cardId);
    const last = conversation.tries[conversation.tries.length - 1];
    if (script && card && last) conversation.results = firstPass(script, card, last);
  }
  return file;
}

/**
 * The run file's name: `persona-run-<arm>-<first 12 hex of a SHA-256>.json`, the hash over the arm, the scripts, the
 * budget, the limit, the model, the cap, the embedder and the pack's SHA-256, so runs of other settings never share a
 * file. The CLI refuses to write over an existing one.
 */
export function personaRunFileName(file: Pick<PersonaRunFile, 'arm' | 'config' | 'pins'>): string {
  const settings = {
    arm: file.arm,
    scripts: file.config.scripts,
    budget: file.config.budget,
    ...(file.config.p1Budget !== undefined ? { p1Budget: file.config.p1Budget } : {}),
    limit: file.config.limit,
    model: file.config.model,
    maxTokens: file.config.maxTokens,
    embedder: file.config.flags.embedderModel ?? null,
    upstream: file.config.upstream,
    pack: file.pins.packSha256,
    ...(isVendorPersonaArm(file.arm) && file.pins.driverVersion ? { driverVersion: file.pins.driverVersion } : {}),
  };
  return `persona-run-${file.arm}-${createHash('sha256').update(JSON.stringify(settings)).digest('hex').slice(0, 12)}.json`;
}
