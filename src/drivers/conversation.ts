/**
 * @file conversation.ts
 * @description Runs one scripted multi-turn conversation through a driver's agent, as {@link runDriverCase} runs one
 * LongMemEval case, with the same parts: the replay proxy under a key of the conversation's own, the driver's case
 * spec (`gmiCaseSpec`, `agentCaseSpec`, `souledCaseSpec`), the scratch store and the spec's `done`. The seeded history
 * is filed through the agent's own session with the proxy answering each turn with its scripted reply (filing.ts), so
 * nothing is forwarded; then each live turn is sent at its time and forwarded, its memory writes awaited, and the
 * session's history cleared at each session break while the memory is kept.
 *
 * Every forwarded attempt is booked from the proxy's exchange record (the usage each response reported), in a
 * `finally`, so a turn that fails after a paid tool step or a retry still books what it spent; the usage
 * `session.send` returns is recorded beside it as a cross-check, never as the booking. Every forwarded chat request
 * must name the expected model id and carry the expected output cap, tool steps included, and every answered response
 * the pinned snapshot: a request or a response that does not stops the run (a setup fault), before the turn is
 * recorded.
 */
import path from 'node:path';
import type { BenchCase, BenchContext } from '../core/IBenchmark.js';
import { classifyPremiseGuardrailExchange, type PremiseGuardrailStage } from './souledDriver.js';
import { hasModelPrice } from '../core/CostTracker.js';
import { SetupFaultError } from '../core/setupFault.js';
import { checkReturnedSnapshot } from '../core/snapshots.js';
import { emptyFiling, fileHaystack, type FilingCounts } from './filing.js';
import {
  caseKey,
  embedderModelOf,
  removeStore,
  replayProxy,
  replayRefusalFault,
  safe,
  type DriverAgent,
  type DriverCaseSpec,
  type KeptRequest,
} from './gmiDriver.js';
import type { ForwardedExchange } from './replayProxy.js';
import { planTurnDates, turnDatesAgentosProblem } from './turnDates.js';
import { gmiUpstreamMismatch } from './upstream.js';
import { wireMemoryOf, type WireMemory } from './wireMemory.js';
import { answeringExchange } from './evidence.js';

/** One live turn: the user's words, the time they were said, and whether a session starts with it. */
export interface ConversationTurn {
  text: string;
  /** Unix milliseconds; undefined to send the turn with no time. */
  at?: number;
  /** The session's history is cleared before this turn (a session break); the memory is kept. */
  newSession?: boolean;
}

/** A conversation to run: the seeded history as a case's haystack, then the live turns. */
export interface Conversation {
  id: string;
  /** The seeded history: each session's user lines and the scripted replies the proxy answers them with. */
  history: Pick<BenchCase, 'id' | 'haystack'>;
  turns: readonly ConversationTurn[];
}

/** What every outbound request and every answered response of the conversation must show. */
export interface ConversationExpectations {
  /** The model id every forwarded chat request names. */
  model: string;
  /** The output cap every forwarded chat request carries (`max_tokens` or `max_completion_tokens`). */
  maxTokens: number;
  /** The snapshot every answered response names; undefined when the run pins none. */
  snapshot?: string;
}

/** One forwarded attempt, as booked: its turn, its status, the usage its response reported and what it cost. */
export interface ConversationAttempt {
  turn: number;
  status: number;
  ok: boolean;
  /**
   * Null when the response reported no usage (a refused attempt, a dropped connection): booked at no cost. `priced` is
   * false then, and also when the model has no price row, so an attempt booked at 0 is never read as free.
   */
  promptTokens: number | null;
  completionTokens: number | null;
  priced: boolean;
  usd: number;
}

/** The recall a turn's answering request was assembled from: the candidates recalled and those the block kept. */
export interface TurnCandidates {
  source: 'memoryRecall' | 'storeRecall';
  /**
   * Every candidate the record lists. Under cognitive memory that is the ranked candidates and then a line for each
   * memory the block shows that no leg returned (a graph association, the involuntary memory), so it can pass the
   * recall limit: read `dense` for the candidate cap.
   */
  recalled: number;
  kept: number;
  /**
   * Cognitive memory's candidates that carry a dense rank (`ranks.dense`): the dense leg's share of the ranked list,
   * which the library's fixed dense limit caps. Null for the store, and when the record gives no ranks.
   */
  dense: number | null;
  /**
   * Cognitive memory's ranked candidates that reached prompt assembly (after the retrieval topK cutoff,
   * excluding near-duplicate drops, memory-question reserves, and unranked graph associations).
   * Used for check 2 on hybrid arms, where the dense leg over-fetches before fusion and cutoff.
   */
  fusedCut?: number | null;
  /** The dense leg's own candidate count (`legs[dense].candidates`); null for the store and when the record has none. */
  denseLeg: number | null;
  /** The budget cognitive memory's record says the block was asked for (`budget.requested`); null for the store. */
  budget: number | null;
}

/** What one live turn recorded. */
export interface ConversationTurnRecord {
  turn: number;
  session: number;
  at: number | null;
  /** The reply; null when the turn failed. */
  reply: string | null;
  error?: string;
  /** What `session.send` returned for the turn: a cross-check of the booked attempts, never the booking. */
  sendUsage: { promptTokens: number; completionTokens: number } | null;
  forwardedRequests: number;
  toolCalls: Array<{ name: string; failed: boolean }>;
  returnedModels: Array<string | null>;
  /** The memory the answering request carried, as sent (wireMemory.ts); zeros for a failed turn. */
  wireMemory: WireMemory;
  candidates: TurnCandidates | null;
  memoryWrites: { written: number; skipped: number; failed: number };
  latencyMs: number;
  keptRequests?: KeptRequest[];
}

/** What one conversation recorded. */
export interface ConversationRecord {
  conversationId: string;
  driver: DriverCaseSpec['driver'];
  driverVersion: string;
  /** Every live turn answered. */
  completed: boolean;
  error?: string;
  /**
   * Set when the conversation stopped on a setup fault, which every later conversation would meet too (a refused key,
   * an exhausted quota, a request under another model id or cap, a response naming another snapshot, an agent that
   * could not be built): the run stops. Every attempt forwarded before it is booked in `attempts`.
   */
  setupFault?: string;
  /**
   * Set when closing the agent or the spec's `done` failed after the conversation: recorded, never thrown, so the
   * run keeps the conversation's booked attempts.
   */
  teardownError?: string;
  ingest: FilingCounts;
  turns: ConversationTurnRecord[];
  attempts: ConversationAttempt[];
  /** The forwarded attempts' booked cost. */
  bookedUsd: number;
  /** The embedding estimate, booked once for the conversation. */
  embeddingUsd: number;
  /** What the spec adds once the conversation ends. */
  metadata: Record<string, unknown>;
}

/** The output cap a forwarded request body carries, by either of the fields OpenAI takes; undefined when it has none. */
export function requestOutputCap(body: unknown): number | undefined {
  const request = body as { max_tokens?: unknown; max_completion_tokens?: unknown } | null;
  const cap = request?.max_completion_tokens ?? request?.max_tokens;
  return typeof cap === 'number' ? cap : undefined;
}

/**
 * Why a forwarded request does not go as the conversation expects, or null: it names another model id, or carries no
 * output cap or another one. Read from the body as sent.
 */
export function outboundProblem(
  body: string,
  expect: ConversationExpectations,
  options?: { isGuardrailExchange?: boolean; guardrailStage?: PremiseGuardrailStage | null },
): string | null {
  let parsed: { model?: unknown } | null;
  try {
    parsed = JSON.parse(body) as { model?: unknown } | null;
  } catch {
    return 'a forwarded request whose body does not parse';
  }
  if (parsed?.model !== expect.model) {
    return `a forwarded request named model ${JSON.stringify(parsed?.model ?? null)}, not ${expect.model}`;
  }
  const cap = requestOutputCap(parsed);
  if (options?.isGuardrailExchange) {
    const stage = options.guardrailStage ?? classifyPremiseGuardrailExchange(body);
    const [minCap, maxCap]: [number, number] =
      stage === 'stage-b-classify'
        ? [120, 320]
        : stage === 'stage-a'
          ? [160, 1024]
          : [600, 2048];
    if (cap === undefined || !Number.isInteger(cap) || cap < minCap || cap > maxCap) {
      return `a forwarded guardrail request carried output cap ${cap === undefined ? 'none' : cap}, outside [${minCap}, ${maxCap}]`;
    }
    return null;
  }
  if (cap !== expect.maxTokens) {
    return `a forwarded request carried output cap ${cap === undefined ? 'none' : cap}, not ${expect.maxTokens}`;
  }
  return null;
}

/** The candidate counts a turn's records give: cognitive memory's capture, else the store's last recall of the turn. */
export function candidatesOf(memoryRecall: unknown, storeRecalls: unknown, before: number): TurnCandidates | null {
  const candidates = (memoryRecall as { candidates?: unknown } | null | undefined)?.candidates;
  if (Array.isArray(candidates)) {
    const requested = (memoryRecall as { budget?: { requested?: unknown } }).budget?.requested;
    const ranks = candidates.map((c: { ranks?: unknown } | null) => c?.ranks);
    const ranked = ranks.length > 0 && ranks.every((r) => r !== null && typeof r === 'object');
    const legs = (memoryRecall as { legs?: unknown }).legs;
    const denseLeg = Array.isArray(legs) ? (legs as Array<{ leg?: unknown; candidates?: unknown }>).find((l) => l?.leg === 'dense')?.candidates : undefined;
    const isRanked = (c: { ranks?: unknown } | null): boolean =>
      c?.ranks !== null && typeof c?.ranks === 'object' && Object.keys(c.ranks as object).length > 0;
    const fusedCut = ranked
      ? candidates.filter(
          (
            c: {
              ranks?: unknown;
              reason?: unknown;
              reserve?: unknown;
              outcome?: unknown;
              tokens?: unknown;
              section?: unknown;
            } | null,
          ) =>
            isRanked(c) &&
            c?.reason !== 'dedupe' &&
            c?.reserve !== true &&
            (c?.outcome === 'included' ||
              typeof c?.section === 'string' ||
              (typeof c?.tokens === 'number' && c.tokens > 0)),
        ).length
      : candidates.length === 0
        ? 0
        : null;
    return {
      source: 'memoryRecall',
      recalled: candidates.length,
      kept: candidates.filter((c: { outcome?: unknown }) => c?.outcome === 'included').length,
      dense: ranked ? ranks.filter((r) => typeof (r as { dense?: unknown }).dense === 'number').length : candidates.length === 0 ? 0 : null,
      fusedCut,
      denseLeg: typeof denseLeg === 'number' ? denseLeg : null,
      budget: typeof requested === 'number' ? requested : null,
    };
  }
  if (Array.isArray(storeRecalls) && storeRecalls.length > before) {
    const last = storeRecalls[storeRecalls.length - 1] as { candidates?: Array<{ kept?: unknown }> };
    const list = Array.isArray(last?.candidates) ? last.candidates : [];
    return { source: 'storeRecall', recalled: list.length, kept: list.filter((c) => c?.kept === true).length, dense: null, fusedCut: null, denseLeg: null, budget: null };
  }
  return null;
}

const NO_MEMORY: WireMemory = { encoding: 'o200k_base', blocks: 0, chars: 0, tokens: 0 };

/**
 * Runs `conversation` through `spec`'s agent and returns its record. A turn that fails (its send throws, or its last
 * forwarded attempt was not answered) ends the conversation, marked not completed; every attempt it forwarded is
 * booked. A setup fault (a refused key, an exhausted quota, a request that names another model or cap, a response
 * that names another snapshot) ends it with `setupFault` set, its attempts booked, so the caller stops the run. A
 * check that fails before anything is sent (the driver, the release, the embedder, the upstream) is thrown.
 *
 * @param priceAs - The model id the attempts are priced as (`CostTracker` maps a dated id to its model's row).
 */
export async function runDriverConversation(
  conversation: Conversation,
  ctx: BenchContext,
  spec: DriverCaseSpec,
  expect: ConversationExpectations,
  priceAs: string = expect.model,
): Promise<ConversationRecord> {
  const label = `--driver ${spec.driver}`;
  const priceKnown = hasModelPrice(priceAs);
  // Every turn goes at its time: a driver whose sessions drop it, or a release that would, sends nothing.
  if (!spec.forwardsAt) throw new Error(`${label}: its sessions do not pass a turn's time on (forwardsAt), and a conversation's turns are dated`);
  const datesProblem = turnDatesAgentosProblem('all');
  if (datesProblem) throw new Error(`${label}: ${datesProblem}`);
  const embedderModel = spec.embeds ? embedderModelOf(ctx.config, label) : undefined;
  const mismatch = gmiUpstreamMismatch(ctx.config.gmiUpstream);
  if (mismatch) throw new Error(`${label}: ${mismatch}`);
  const { proxy: proxyStarting } = replayProxy(spec.driver);
  const proxy = await proxyStarting;
  const key = caseKey(conversation.id);
  const script = proxy.script(key, { keep: Boolean(ctx.config.keepPrompts), ...(spec.rewrite ? { rewrite: spec.rewrite } : {}) });
  const storePath = spec.usesStore ? path.join(ctx.scratchDir, `${spec.driver}-${safe(key)}.sqlite`) : undefined;
  const ingest = emptyFiling();
  const record: ConversationRecord = {
    conversationId: conversation.id,
    driver: spec.driver,
    driverVersion: spec.driverVersion,
    completed: false,
    ingest,
    turns: [],
    attempts: [],
    bookedUsd: 0,
    embeddingUsd: 0,
    metadata: {},
  };
  // The attempts already booked, so each forwarded exchange is booked once, whichever path ends the turn.
  let booked = 0;
  let currentTurn = 0;
  const book = (exchanges: readonly ForwardedExchange[]): void => {
    for (const exchange of exchanges.slice(booked)) {
      const usage = exchange.usage;
      const usd = usage
        ? ctx.costTracker.record({
            category: 'reader',
            model: priceAs,
            tokensIn: usage.promptTokens,
            tokensOut: usage.completionTokens,
            tag: `${conversation.id}:turn-${currentTurn}`,
          })
        : 0;
      record.attempts.push({
        turn: currentTurn,
        status: exchange.status,
        ok: exchange.ok,
        promptTokens: usage?.promptTokens ?? null,
        completionTokens: usage?.completionTokens ?? null,
        priced: usage !== null && priceKnown,
        usd,
      });
      record.bookedUsd += usd;
    }
    booked = exchanges.length;
  };
  let liveChars = 0;
  let a: DriverAgent | undefined;
  try {
    try {
      a = await spec.build({ key, baseUrl: proxy.url, storePath });
    } catch (err: unknown) {
      if (err instanceof SetupFaultError) throw err;
      const name = (err as { name?: unknown } | null)?.name;
      throw new SetupFaultError(`${label}: the conversation's agent could not be built (${typeof name === 'string' ? name : 'error'})`, { cause: err });
    }
    const session = a.session(key, { userId: key });
    // The history goes at its sessions' dates (`--turn-dates all`); the plan needs no question date.
    const plan = planTurnDates({ haystack: conversation.history.haystack, questionDate: undefined }, 'filed');
    await fileHaystack(conversation.history as BenchCase, session, script, ingest, {}, plan.sessionAt);
    if (ingest.writes.failed > 0) {
      throw new Error(`${label}: ${ingest.writes.failed} side(s) of the seeded history failed to write to the agent's memory`);
    }
    script.forward();
    spec.onForward?.();
    let sessionNumber = 1;
    for (const [index, turn] of conversation.turns.entries()) {
      currentTurn = index + 1;
      if (turn.newSession && index > 0) {
        session.clear();
        sessionNumber += 1;
      }
      const started = Date.now();
      const before = script.forwardedExchanges().length;
      const modelsBefore = script.models().length;
      const keptBefore = script.kept().length;
      const recallsBefore = (spec.metadata?.({})?.storeRecalls as unknown[] | undefined)?.length ?? 0;
      const turnRecord: ConversationTurnRecord = {
        turn: currentTurn,
        session: sessionNumber,
        at: turn.at ?? null,
        reply: null,
        sendUsage: null,
        forwardedRequests: 0,
        toolCalls: [],
        returnedModels: [],
        wireMemory: NO_MEMORY,
        candidates: null,
        memoryWrites: { written: 0, skipped: 0, failed: 0 },
        latencyMs: 0,
      };
      record.turns.push(turnRecord);
      liveChars += turn.text.length;
      try {
        const result = await (turn.at !== undefined ? session.send(turn.text, { at: turn.at }) : session.send(turn.text));
        const exchanges = script.forwardedExchanges().slice(before);
        turnRecord.forwardedRequests = exchanges.length;
        turnRecord.sendUsage = { promptTokens: result.usage.promptTokens, completionTokens: result.usage.completionTokens };
        turnRecord.toolCalls = (result.toolCalls ?? []).map((call) => ({ name: call.name, failed: call.error !== undefined }));
        // Each request as sent, checked before the turn is recorded: another model id or another cap stops the run.
        for (const exchange of exchanges) {
          const problem = outboundProblem(exchange.body, expect, {
            isGuardrailExchange: spec.isGuardrailExchange?.(exchange.body) ?? false,
          });
          if (problem) throw new SetupFaultError(`${label}: ${problem}`);
        }
        const refused = replayRefusalFault(script.refusals()) ?? spec.setupFault?.() ?? null;
        if (refused) throw refused;
        turnRecord.returnedModels = script.models().slice(modelsBefore);
        for (const model of turnRecord.returnedModels) checkReturnedSnapshot(expect.snapshot, model, 'subject');
        const subjectExchanges = spec.isGuardrailExchange
          ? exchanges.filter((e) => !spec.isGuardrailExchange!(e.body))
          : exchanges;
        const last = subjectExchanges[subjectExchanges.length - 1];
        if (subjectExchanges.length === 0 || !last?.ok) {
          throw new Error(`${label}: turn ${currentTurn} was not answered (its last forwarded attempt failed)`);
        }
        // A last answer that asks for a tool is the step limit, not a reply.
        if (last.calledTools) {
          throw new Error(`${label}: turn ${currentTurn} ended on a tool call (the step limit), with no reply`);
        }
        const written = result.memoryWrite ? await result.memoryWrite : undefined;
        for (const entry of written?.entries ?? []) turnRecord.memoryWrites[entry.outcome] += 1;
        // A side the memory failed to write leaves a later recall short of it: the turn fails.
        if (turnRecord.memoryWrites.failed > 0) {
          throw new Error(`${label}: ${turnRecord.memoryWrites.failed} side(s) of turn ${currentTurn} failed to write to the agent's memory`);
        }
        const answering = answeringExchange(subjectExchanges, result.text)?.body ?? last.body;
        turnRecord.wireMemory = await wireMemoryOf(answering);
        turnRecord.candidates = candidatesOf(result.memoryRecall, spec.metadata?.({})?.storeRecalls, recallsBefore);
        turnRecord.reply = result.text;
      } catch (err: unknown) {
        if (err instanceof SetupFaultError) throw err;
        const refused = replayRefusalFault(script.refusals()) ?? spec.setupFault?.() ?? null;
        if (refused) throw refused;
        // A request that went out under another model or cap, or a response under another snapshot, is checked on a
        // failed turn too: it is a setup fault, never an ordinary failure to retry.
        for (const exchange of script.forwardedExchanges().slice(before)) {
          const problem = outboundProblem(exchange.body, expect, {
            isGuardrailExchange: spec.isGuardrailExchange?.(exchange.body) ?? false,
          });
          if (problem) throw new SetupFaultError(`${label}: ${problem}`);
        }
        turnRecord.returnedModels = script.models().slice(modelsBefore);
        for (const model of turnRecord.returnedModels) checkReturnedSnapshot(expect.snapshot, model, 'subject');
        turnRecord.forwardedRequests = script.forwardedExchanges().length - before;
        turnRecord.error = err instanceof Error ? err.message : String(err);
        record.error = `turn ${currentTurn}: ${turnRecord.error}`;
        return record;
      } finally {
        turnRecord.latencyMs = Date.now() - started;
        // Every attempt of the turn keeps its body under --keep-prompts, a failed turn's too.
        if (ctx.config.keepPrompts) turnRecord.keptRequests = script.kept().slice(keptBefore);
        book(script.forwardedExchanges());
      }
    }
    record.completed = true;
    return record;
  } catch (err: unknown) {
    const fault =
      replayRefusalFault(script.refusals()) ??
      spec.setupFault?.() ??
      (err instanceof SetupFaultError ? err : null);
    if (fault) record.setupFault = fault.message;
    else record.error = err instanceof Error ? err.message : String(err);
    return record;
  } finally {
    // Whatever ended the conversation, every attempt the proxy forwarded is booked, and the embedding cost once:
    // actual provider-reported tokens when the driver records them, else the character-based estimate.
    book(script.forwardedExchanges());
    // `ingest.filedChars` grows as each history turn is filed, so a filing that fails partway books what it embedded.
    if (embedderModel !== undefined) {
      const actual = spec.embeddingUsage?.();
      if (actual !== undefined && actual !== null) {
        if (actual.tokensIn > 0) {
          record.embeddingUsd = ctx.costTracker.record({
            category: 'embedding',
            model: embedderModel,
            tokensIn: actual.tokensIn,
            tokensOut: 0,
            tag: `${conversation.id}:${spec.driver}-embedding${actual.estimated ? '-estimate' : ''}`,
          });
        }
      } else if (ingest.filedChars + liveChars > 0) {
        record.embeddingUsd = ctx.costTracker.record({
          category: 'embedding',
          model: embedderModel,
          tokensIn: Math.ceil((ingest.filedChars * 1.5 + liveChars) / 4),
          tokensOut: 0,
          tag: `${conversation.id}:${spec.driver}-embedding-estimate`,
        });
      }
    }
    const teardown: string[] = [];
    try {
      record.metadata = spec.metadata?.({}) ?? {};
    } catch (err: unknown) {
      teardown.push(`metadata: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      await a?.close();
    } catch (err: unknown) {
      teardown.push(`close: ${err instanceof Error ? err.message : String(err)}`);
    }
    script.done();
    try {
      await spec.done?.();
    } catch (err: unknown) {
      teardown.push(`done: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (storePath) await removeStore(storePath);
    if (teardown.length > 0) record.teardownError = teardown.join('; ');
  }
}
