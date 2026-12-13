/**
 * @file gmiDriver.ts
 * @description Answers one case through an AgentOS agent on the GMI runtime: the haystack is filed
 * through the agent's own session (one session per case, its history cleared after each haystack
 * session), the question is asked last, and the turn's recall record goes into the case's metadata.
 * Each filed turn goes at its session's date and the question at its date (`--turn-dates`, turnDates.ts).
 * See the README, "The GMI driver".
 */
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { agent } from '@framers/agentos/api/agent';
import type { BenchCase, BenchContext, CaseRun, RunConfig } from '../core/IBenchmark.js';
import { checkReturnedSnapshot, pinnedSnapshot } from '../core/snapshots.js';
import { SetupFaultError } from '../core/setupFault.js';
import { AGENTOS_VERSION, COGNITIVE_MAX_STEPS, GMI_DRIVER_INSTRUCTIONS, GMI_DRIVER_VERSION } from './constants.js';
import { agentMemoryOf, canonicalGmiRerank } from './agentMemory.js';
import { emptyFiling, fileHaystack, type FiledTurn, type FilingCounts, type FilingSession, type SentSide } from './filing.js';
import { answeringExchange, answeringRequestText, gmiRecallStages } from './evidence.js';
import { cognitiveWirePieces } from './cognitiveSeat.js';
import { countWireMemory, wireMemoryOf } from './wireMemory.js';
import { recordEvidenceDelivery, type DeliveredItem } from '../core/metrics/computeEvidenceDelivery.js';
import { atLeastRelease, planTurnDates, turnDatesAgentosProblem, turnDatesOf, type TurnDatesMode, type TurnDatesRecord } from './turnDates.js';
import { startReplayProxy, type ReplayProxy, type ReplayScript } from './replayProxy.js';
import { gmiEmbedderProblem, gmiUpstreamBaseUrl, gmiUpstreamEndpoint, gmiUpstreamMismatch, gmiUpstreamProblem } from './upstream.js';

export { gmiEmbedderProblem, gmiUpstreamBaseUrl, gmiUpstreamEndpoint, gmiUpstreamProblem };
export {
  gmiRerankOptionsProblem,
  parseGmiRecallMode,
  parseGmiRerank,
  parsePositiveIntOption,
  parseStrictPositiveInt,
  type GmiRecallMode,
  type GmiRerank,
} from './recall.js';

type AgentOptions = Parameters<typeof agent>[0];
type MemoryOption = Exclude<NonNullable<AgentOptions['memory']>, boolean> & {
  graphActivation?: boolean;
  graphRag?: boolean;
};

/**
 * One replay proxy per upstream and key. A proxy forwards to the upstream and key it started with, so a case takes the
 * proxy of the upstream and key the environment names when it starts: a later run in the same process with another
 * `OPENAI_BASE_URL` or `OPENAI_API_KEY` never sends through an earlier run's proxy, and a proxy cases may be using is
 * never closed under them.
 */
const proxies = new Map<string, Promise<ReplayProxy>>();

export function replayProxy(driver = 'gmi'): { proxy: Promise<ReplayProxy>; upstream: string } {
  const upstreamApiKey = process.env.OPENAI_API_KEY?.trim();
  if (!upstreamApiKey) throw new Error(`--driver ${driver}: OPENAI_API_KEY is not set`);
  const upstreamBaseUrl = gmiUpstreamBaseUrl();
  // Checked here too, for a caller that reaches the driver without the CLI's check (a live run's rule: the provider
  // or a stub).
  const problem = gmiUpstreamProblem(upstreamBaseUrl, false);
  if (problem) throw new Error(`--driver ${driver}: ${problem}`);
  const identity = `${upstreamBaseUrl}\n${upstreamApiKey}`;
  let proxy = proxies.get(identity);
  if (!proxy) {
    proxy = startReplayProxy({ upstreamBaseUrl, upstreamApiKey });
    proxies.set(identity, proxy);
    // A proxy that fails to start is forgotten, so the next case tries again rather than inheriting the failure.
    proxy.catch(() => {
      if (proxies.get(identity) === proxy) proxies.delete(identity);
    });
  }
  return { proxy, upstream: gmiUpstreamEndpoint({ OPENAI_BASE_URL: upstreamBaseUrl }) };
}

/** Closes every replay proxy (tests start a stub each). Call it only when no case is running. */
export async function resetGmiDriver(): Promise<void> {
  const open = [...proxies.values()];
  proxies.clear();
  await Promise.all(open.map(async (proxy) => (await proxy.catch(() => undefined))?.close()));
}

/** The first `@framers/agentos` release whose GMI turn returns the memories it showed (`recall.capture: 'metadata+text'`). */
export const SHOWN_MEMORY_AGENTOS_VERSION = '0.20.0';

/**
 * The recall capture a GMI case asks for: `metadata+text` on a release that returns the memories each turn showed the
 * model (`memoryShown`), which the delivered-evidence record names by the side they were filed as; `metadata` before
 * it, whose candidates are then counted as items whose source is lost. Neither changes what the model is sent.
 */
export function gmiRecallCapture(installed: string = AGENTOS_VERSION): 'metadata' | 'metadata+text' {
  return atLeastRelease(installed, SHOWN_MEMORY_AGENTOS_VERSION) ? 'metadata+text' : 'metadata';
}

/**
 * The agent's `memory` option for a run's settings: the budget, the recall mode (`retrieval`), the reranker
 * (`rerank`) and where the request puts the block (`layout`) as `memory.recall` takes them. A field the run leaves unset is not passed, so the library's default
 * applies.
 */
export function gmiMemoryOption(
  config: Pick<RunConfig, 'gmiRecall' | 'embedderModel'>,
  storePath?: string,
  label = '--driver gmi',
): MemoryOption {
  const recall = config.gmiRecall ?? {};
  return {
    embedding: { provider: 'openai', model: embedderModelOf(config, label) },
    recall: {
      capture: gmiRecallCapture(),
      ...(recall.budgetTokens !== undefined ? { budget: { totalTokens: recall.budgetTokens } } : {}),
      ...(recall.retrieval !== undefined ? { retrieval: recall.retrieval } : {}),
      ...(recall.rerank !== undefined ? { rerank: canonicalGmiRerank(recall.rerank) } : {}),
      ...(recall.layout !== undefined ? { layout: recall.layout } : {}),
    },
    ...(recall.graphActivation === true ? { graphActivation: true } : {}),
    ...(recall.graphRag === true ? { graphRag: true } : {}),
    ...(storePath ? { store: { path: storePath } } : {}),
  };
}

export function embedderModelOf(config: Pick<RunConfig, 'embedderModel'>, label = '--driver gmi'): string {
  // Checked here too, for a caller that reaches the driver without the CLI's check.
  const problem = gmiEmbedderProblem(config.embedderModel);
  if (problem) throw new Error(`${label}: ${problem}`);
  return (config.embedderModel ?? 'text-embedding-3-small').replace(/^openai:/, '');
}

export const safe = (id: string): string => id.replace(/[^A-Za-z0-9_-]/g, '_');

/**
 * The setup fault the provider's answers to a case's forwarded requests show, or null. The agent's error carries the
 * provider's message alone (a 403 reads only "Project does not have access to model."), so the proxy, which sees each
 * status and error code, is where a refused key, a forbidden project or an exhausted quota is told from a case's own
 * failure.
 */
export function replayRefusalFault(refusals: ReadonlyArray<{ status: number; code: string | null }>): SetupFaultError | null {
  const quota = refusals.find((r) => r.code === 'insufficient_quota');
  if (quota) return new SetupFaultError('the provider reports the organisation out of quota or credit (insufficient_quota)');
  const auth = refusals.find((r) => r.status === 401 || r.status === 403);
  return auth ? new SetupFaultError(`the provider refused the key (HTTP ${auth.status})`) : null;
}

/**
 * A case's proxy key. Its random part (128 bits) is what no other local process can guess: the key is what lets a
 * request through the proxy to the provider under the real key.
 */
export function caseKey(caseId: string): string {
  return `bench-${safe(caseId)}-${randomBytes(16).toString('hex')}`;
}

/**
 * Removes a case's SQLite file and the journal files SQLite keeps beside it. Nothing reads the file once the case's
 * agent has closed, and a long run would otherwise hold one per case until it ends. A file that will not go is left
 * for the runner, which removes the scratch directory with the run.
 */
export async function removeStore(storePath: string): Promise<void> {
  await Promise.all(
    ['', '-wal', '-shm', '-journal'].map((suffix) => fs.rm(`${storePath}${suffix}`, { force: true }).catch(() => undefined)),
  );
}

/**
 * What a caller other than LongMemEval sets on a driver's agent (the conversation suite, conversation.ts). Each field
 * left unset keeps the request a LongMemEval case sends byte for byte, so its rows keep their cache keys.
 */
export interface DriverAgentOptions {
  /** The agent's instructions (a souled agent's SOUL.md body). Unset: {@link GMI_DRIVER_INSTRUCTIONS}. */
  instructions?: string;
  /** The model id every outbound request names (a dated snapshot). Unset: the run's reader. */
  model?: string;
  /** The output cap of every outbound request, tool steps included (`maxTokens`). Unset: none is passed. */
  maxTokens?: number;
}

/** The agent options {@link DriverAgentOptions} set: the instructions, the model and, when set, the output cap. */
export function driverAgentOptions(ctx: BenchContext, o: DriverAgentOptions): { instructions: string; model: string; maxTokens?: number } {
  return {
    instructions: o.instructions ?? GMI_DRIVER_INSTRUCTIONS,
    model: o.model ?? ctx.config.reader,
    ...(o.maxTokens !== undefined ? { maxTokens: o.maxTokens } : {}),
  };
}

/** A driver's agent for one case, as {@link runDriverCase} drives it. */
export interface DriverAgent {
  session(id: string, options: { userId: string }): FilingSession;
  close(): Promise<void>;
}

/** What a driver builds for one case and adds to its metadata. */
export interface DriverCaseSpec {
  /** `gmi`, `agent` or `souled`: the driver's name in messages and in each case's metadata. */
  driver: 'gmi' | 'agent' | 'souled';
  driverVersion: string;
  /** Builds the case's agent against the replay proxy under the case's own key. */
  build(o: { key: string; baseUrl: string; storePath?: string }): Promise<DriverAgent>;
  /** Whether the agent embeds what it files (an estimate of that cost is booked, a failed case's too). */
  embeds: boolean;
  /**
   * Whether the agent's session passes `send(text, { at })`'s time on to the agent (`agent()`'s sessions do, on
   * `@framers/agentos` 0.21.7 or newer). A driver that does not say so sends every turn with no time: its cases run as
   * `--turn-dates off` when the run names no mode, and a run that names a dated mode is refused.
   */
  forwardsAt?: boolean;
  /**
   * How the memory block the agent replays rather than files was dated (`--agent-memory frozen`: the source run's
   * case record). A block dated under another mode than this run's, or undated, marks a dated case undated.
   */
  replayedTurnDates?: TurnDatesRecord;
  /** A SQLite file of the case's own under the run's scratch directory, removed when the case ends. */
  usesStore: boolean;
  /**
   * The body each forwarded chat request is sent with, given the one the agent wrote (`--memory-framing
   * strip-datamark`). Every record of the request (kept prompts, the delivered-evidence record, the memory tokens) is
   * of the body as sent. Unset: sent as written.
   */
  rewrite?: (body: string) => string;
  /**
   * Metadata the driver adds once the question is answered, given the body of the forwarded request whose reply is the
   * answer ({@link answeringExchange}, as sent; undefined when none was answered).
   */
  metadata?: (o: { answeringBody?: string }) => Record<string, unknown>;
  /** Called once the haystack is filed, just before the question is sent. */
  asking?: (question: string) => void;
  /** Called right when `script.forward()` switches from seeded history filing to live turns. */
  onForward?: () => void;
  /** Identifies internal guardrail verifier LLM requests sent through the proxy on live turns. */
  isGuardrailExchange?: (body: string) => boolean;
  /** Cognitive rows have a dedicated wire seat and a known tool-step limit. */
  cognitive?: boolean;
  verifyReplay?: (exchanges: number) => string;
  /**
   * The items of the delivered-evidence record's stages, once the question is answered: the ranked candidates
   * (`selection`) and the records the answering request carried (`request`), each naming its dataset turn where the
   * filing (`filedTurns`, trace id to turn; `filingMap`, trace id to session; `sent`, each side as sent) or the driver
   * can. The request's text (`requestText`, the forwarded request whose reply is the answer) is read either way.
   * Unset, or a stage left out: the record has no selection stage, and the request is read by its text.
   */
  evidence?: (o: {
    filedTurns: ReadonlyMap<string, FiledTurn>;
    filingMap: Readonly<Record<string, string>>;
    sent: readonly SentSide[];
    memoryRecall: unknown;
    memoryShown: unknown;
    requestText: string;
  }) => { selection?: DeliveredItem[]; request?: DeliveredItem[] } | undefined;
  /** Called once the agent is closed, whatever happened. */
  done?: () => Promise<void>;
  /** First provider/setup refusal captured directly by the driver (e.g. dense embeddings outside the replay proxy). */
  setupFault?: () => SetupFaultError | null;
  /** Actual embedding token usage recorded directly by the driver, replacing the generic character estimate when present. */
  embeddingUsage?: () => { tokensIn: number; estimated: boolean } | null;
}

/** The forwarded requests a case keeps with --keep-prompts: each request's body and the model its response named. */
export type KeptRequest = { request: unknown; model: string | null };

/**
 * Answers one case through a driver's agent: the haystack filed through the agent's own session (filing.ts), the
 * question asked last with the replay proxy forwarding, the subject's snapshots checked, the cost booked. Under
 * `--turn-dates all` (the default) each filed turn goes at its session's date and the question at its date; `filed`
 * dates the filed turns alone; `off` sends no time. The times are planned before the case sends anything
 * (`planTurnDates`), so a date AgentOS would refuse goes with no time and marks the case rather than failing it. A
 * case that fails partway books what it filed: the embedding estimate is booked in a `finally`.
 */
export async function runDriverCase(c: BenchCase, ctx: BenchContext, spec: DriverCaseSpec): Promise<CaseRun> {
  const start = Date.now();
  const label = `--driver ${spec.driver}`;
  // A driver that has not said its sessions forward a turn's time sends none: `off` unless the run names a mode, and a
  // dated mode named for it is refused. An installed release that would drop each turn's time is refused too, before
  // the case takes a key or sends anything.
  const mode: TurnDatesMode = spec.forwardsAt ? turnDatesOf(ctx.config) : (ctx.config.turnDates ?? 'off');
  if (!spec.forwardsAt && mode !== 'off') {
    throw new Error(
      `${label}: --turn-dates ${mode} sends each turn at its date, and this driver has not said its sessions pass a turn's time on (forwardsAt); run it with --turn-dates off`,
    );
  }
  const datesProblem = turnDatesAgentosProblem(mode);
  if (datesProblem) throw new Error(`${label}: ${datesProblem}`);
  // Before the case takes a key, so a refused embedder leaves nothing scripted behind.
  const embedderModel = spec.embeds ? embedderModelOf(ctx.config, label) : undefined;
  // The run file and the cache key name the run's upstream: a case that would send elsewhere is refused before it
  // starts a proxy or sends anything.
  const mismatch = gmiUpstreamMismatch(ctx.config.gmiUpstream);
  if (mismatch) throw new Error(`${label}: ${mismatch}`);
  const { proxy: proxyStarting, upstream } = replayProxy(spec.driver);
  const proxy = await proxyStarting;
  const key = caseKey(c.id);
  const script: ReplayScript = proxy.script(key, {
    keep: Boolean(ctx.config.keepPrompts),
    ...(spec.rewrite ? { rewrite: spec.rewrite } : {}),
  });
  const storePath = spec.usesStore ? path.join(ctx.scratchDir, `${spec.driver}-${safe(key)}.sqlite`) : undefined;
  const ingest: FilingCounts = emptyFiling();
  const filingMap: Record<string, string> = {};
  const filedTurns = new Map<string, FiledTurn>();
  const sent: SentSide[] = [];
  const plan = planTurnDates(c, mode);
  const turnDates = { ...plan.record };
  // A replayed block dated otherwise than this run reads its lines' ages from another clock: not a dated read.
  const replayed = spec.replayedTurnDates;
  if (mode !== 'off' && replayed && (replayed.mode !== mode || replayed.undated)) turnDates.undated = true;
  let question = '';
  let a: DriverAgent | undefined;
  // Whether the case itself failed: a close() that rejects after it never takes the place of its error.
  let failed = false;
  try {
    try {
      a = await spec.build({ key, baseUrl: proxy.url, storePath });
    } catch (err: unknown) {
      // A build depends on the run's settings alone (the reader, the memory option, the scratch folder, the installed
      // release), never on the case, so every later case would fail the same way: the run's setup.
      if (err instanceof SetupFaultError) throw err;
      const name = (err as { name?: unknown } | null)?.name;
      throw new SetupFaultError(`${label}: the case's agent could not be built (${typeof name === 'string' ? name : 'error'})`, { cause: err });
    }
    // One session per case, under one user: every line it files stays in scope for the question.
    const session = a.session(key, { userId: key });
    await fileHaystack(c, session, script, ingest, filingMap, plan.sessionAt, filedTurns, sent);
    // A side the memory failed to write leaves the haystack short of it: the question is not asked, so the case is
    // never scored on a haystack missing its evidence. The case fails, and a later attempt files it again.
    if (ingest.writes.failed > 0) {
      const n = ingest.writes.failed;
      throw new Error(
        `${label}: ${n} filed side${n === 1 ? '' : 's'} of the haystack failed to write to the agent's memory; the question was not asked`,
      );
    }

    script.forward();
    spec.onForward?.();
    const asked = Date.now();
    question = c.questionDate ? `(Today is ${c.questionDate}.)\n${c.question}` : c.question;
    // Under `all` the question goes at its planned date, or with no time; under `filed` and `off`, with none.
    const questionAt = plan.questionAt;
    spec.asking?.(question);
    const result = await (questionAt !== undefined ? session.send(question, { at: questionAt }) : session.send(question));
    let tokensIn = result.usage.promptTokens;
    let tokensOut = result.usage.completionTokens;
    let usd = ctx.costTracker.record({ category: 'reader', model: ctx.config.reader, tokensIn, tokensOut, tag: c.id });
    const exchanges = script.forwardedExchanges();
    const guardrailExchanges = spec.isGuardrailExchange
      ? exchanges.filter((e) => spec.isGuardrailExchange!(e.body))
      : [];
    const subjectExchanges = spec.isGuardrailExchange
      ? exchanges.filter((e) => !spec.isGuardrailExchange!(e.body))
      : exchanges;
    for (const exchange of guardrailExchanges) {
      if (!exchange.usage) continue;
      const gIn = exchange.usage.promptTokens;
      const gOut = exchange.usage.completionTokens;
      tokensIn += gIn;
      tokensOut += gOut;
      usd += ctx.costTracker.record({
        category: 'reader',
        model: ctx.config.reader,
        tokensIn: gIn,
        tokensOut: gOut,
        tag: `${c.id}:premise-guardrail`,
      });
    }
    // The snapshot each forwarded response named. A run that pins one (--reader-snapshot, or a dated --reader) stops
    // here, before the answer is graded, when a response names none or another.
    const refused = replayRefusalFault(script.refusals()) ?? spec.setupFault?.() ?? null;
    if (refused) throw refused;
    const returnedModels = script.models();
    const pinned = pinnedSnapshot(ctx.config.reader, ctx.config.readerSnapshot);
    for (const returned of returnedModels) checkReturnedSnapshot(pinned, returned, 'subject');
    // What the answering request carried, read from the forwarded request whose reply is the answer (the question's
    // own words left out of its message), and what recall ranked.
    const replayCapture = spec.verifyReplay?.(subjectExchanges.length);
    const toolCalls = (result.toolCalls ?? []).map((call) => ({ name: call.name, failed: call.error !== undefined }));
    const successful = subjectExchanges.filter((e) => e.ok);
    const last = subjectExchanges[subjectExchanges.length - 1];
    const limited = spec.cognitive && successful.length >= COGNITIVE_MAX_STEPS && last?.ok &&
      last.calledTools && toolCalls.length > 0;
    const answeringBody = limited ? undefined : answeringExchange(subjectExchanges, result.text)?.body;
    const pieces = spec.cognitive ? cognitiveWirePieces(subjectExchanges[0]?.body, answeringBody, question) : undefined;
    const requestText = pieces ? pieces.join('\n') : answeringRequestText(subjectExchanges, result.text, c.question);
    const stages: { selection?: DeliveredItem[]; request?: DeliveredItem[] } =
      spec.evidence?.({ filedTurns, filingMap, sent, memoryRecall: result.memoryRecall, memoryShown: result.memoryShown, requestText }) ?? {};
    const evidenceDelivery = recordEvidenceDelivery(c, {
      ...(stages.selection ? { selection: { items: stages.selection } } : {}),
      request: { items: stages.request ?? [], text: requestText },
    });
    // Timed before the memory is counted: loading the encoder is no part of the case's latency.
    const latencyMs = Date.now() - start;
    const questionMs = Date.now() - asked;
    // The memory the answering request carried, as sent: the rows of a table are matched on what the reader received.
    const wireMemory = pieces ? await countWireMemory(pieces) : await wireMemoryOf(answeringBody);
    return {
      caseId: c.id,
      actualOutput: limited ? '' : result.text,
      latencyMs,
      tokensIn,
      tokensOut,
      usd,
      metadata: {
        driver: spec.driver,
        driverVersion: spec.driverVersion,
        agentMemory: agentMemoryOf(ctx.config),
        agentosVersion: AGENTOS_VERSION,
        memoryMode: ctx.config.memoryMode,
        replayMode: ctx.config.replayMode,
        caseType: c.type,
        expected: c.expected,
        type: c.type,
        gmiRecall: ctx.config.gmiRecall ?? {},
        memoryRecall: result.memoryRecall ?? null,
        ingest,
        filingMap,
        turnDates,
        evidenceDelivery,
        wireMemory,
        ...(spec.cognitive ? { questionTurn: { modelCalls: subjectExchanges.length, toolCalls, outcome: limited ? 'step_limit' : 'answered' } } : {}),
        ...(replayCapture ? { replayCapture } : {}),
        questionMs,
        forwardedRequests: script.counts().forwarded,
        modelListReads: script.counts().modelReads,
        returnedModels,
        upstream,
        ...(spec.metadata?.({ answeringBody }) ?? {}),
        ...(ctx.config.keepPrompts ? { keptRequests: script.kept() } : {}),
      },
    };
  } catch (err: unknown) {
    failed = true;
    // A failed case whose forwarded requests the provider refused for the key or the organisation is a setup fault.
    throw replayRefusalFault(script.refusals()) ?? spec.setupFault?.() ?? err;
  } finally {
    // Every filed line is embedded once and every send embeds its query once: about four characters a token. Booked
    // whether or not the case got as far as its question, so a case that fails while filing still counts.
    if (embedderModel !== undefined) {
      const actual = spec.embeddingUsage?.();
      if (actual !== undefined && actual !== null) {
        if (actual.tokensIn > 0) {
          ctx.costTracker.record({
            category: 'embedding',
            model: embedderModel,
            tokensIn: actual.tokensIn,
            tokensOut: 0,
            tag: `${c.id}:${spec.driver}-embedding${actual.estimated ? '-estimate' : ''}`,
          });
        }
      } else if (ingest.filedChars > 0 || question.length > 0) {
        ctx.costTracker.record({
          category: 'embedding',
          model: embedderModel,
          tokensIn: Math.ceil((ingest.filedChars * 1.5 + question.length) / 4),
          tokensOut: 0,
          tag: `${c.id}:${spec.driver}-embedding-estimate`,
        });
      }
    }
    try {
      await a?.close();
    } catch (closeErr: unknown) {
      // A case that answered fails on its close(); a case that failed keeps its own error.
      if (!failed) throw closeErr;
    } finally {
      script.done();
      await spec.done?.();
      if (storePath) await removeStore(storePath);
    }
  }
}

export async function runGmiCase(c: BenchCase, ctx: BenchContext): Promise<CaseRun> {
  return runDriverCase(c, ctx, gmiCaseSpec(c, ctx));
}

/**
 * The GMI driver's case spec: `agent({ runtime: 'gmi' })`, with cognitive memory under `--agent-memory on`. `o` sets the
 * agent's instructions, model id and output cap for a caller other than LongMemEval ({@link DriverAgentOptions}).
 */
export function gmiCaseSpec(c: BenchCase, ctx: BenchContext, o: DriverAgentOptions = {}): DriverCaseSpec {
  // `--agent-memory default` is gmi() as the library builds it: no memory option, so the agent embeds nothing.
  const memoryOn = agentMemoryOf(ctx.config) === 'on';
  return {
    driver: 'gmi',
    driverVersion: GMI_DRIVER_VERSION,
    forwardsAt: true,
    embeds: memoryOn,
    cognitive: memoryOn,
    usesStore: memoryOn && ctx.config.gmiRecall?.store === 'sqlite',
    // The capture names its candidates by memory id alone; a memory the turn showed carries its text, which names the
    // side it was filed as. A candidate left out is an item whose source is lost.
    evidence: memoryOn ? ({ memoryRecall, memoryShown, sent, requestText }) => gmiRecallStages(memoryRecall, memoryShown, sent, requestText) : undefined,
    build: async ({ key, baseUrl, storePath }) =>
      agent({
        runtime: 'gmi',
        name: 'bench-reader',
        provider: 'openai',
        ...driverAgentOptions(ctx, o),
        apiKey: key,
        baseUrl,
        fallbackProviders: [],
        ...(memoryOn ? { memory: gmiMemoryOption(ctx.config, storePath), maxSteps: COGNITIVE_MAX_STEPS } : {}),
        ...(storePath ? { learning: { agentKey: `bench-${safe(c.id)}`, mode: 'off' as const } } : {}),
      }) as unknown as DriverAgent,
  };
}
