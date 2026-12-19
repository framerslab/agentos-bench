/**
 * @file souledDriver.ts
 * @description Answers one case through `souledAgent()`, with a workspace soul of the case's own: a temporary folder
 * whose SOUL.md body is the instructions the other drivers send (`GMI_DRIVER_INSTRUCTIONS`), removed when the case ends,
 * whether it answered or failed. `--souled-mode` picks the runtime and the memory:
 *
 * - `legacy`: `souledAgent({ runtime: 'legacy' })`. The soul's own memory provider files each side of every turn in
 *   the workspace's store and recalls by keyword (at most 8 traces a key, within the hooks' 2,000-token budget), sent
 *   as a `<memory_recall>` block in a user-role message.
 * - `gmi` (unset; the library's default): `souledAgent({ runtime: 'gmi' })` with cognitive memory off. The same
 *   provider files and recalls; the GMI runtime sends its block as a user-role message before the turn's.
 * - `gmi-memory`: `souledAgent({ runtime: 'gmi', memory })` with cognitive memory on, embedding through the run's
 *   embedder. The soul's mind files each side in the same store and recalls what it filed. `--budget` sets
 *   `memory.recall.budget.totalTokens`, `--gmi-memory-layout` sets `memory.recall.layout`, and `--recall` sets
 *   `memory.recall.retrieval` (`dense` or `hybrid`, reading the soul's durable full-text index), as under `--driver gmi`.
 *
 * Every mode names its runtime, so a release that moves `souledAgent()`'s default does not move a row. The wiki is
 * never compiled (`compile: false`): close() makes no model call. The haystack is filed through the agent's session as
 * under the other drivers (filing.ts), through `runDriverCase`. A soul that does not load makes `souledAgent()` build a
 * plain agent in its place: the case is then a setup fault, never scored as souled. So is any other failure to build
 * the agent (the workspace, the import, an option `souledAgent()` refuses): the build depends on the run alone.
 * `@framers/agentos` 0.21.7 or newer is required (`souledAgentosProblem`).
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { BenchCase, BenchContext, CaseRun } from '../core/IBenchmark.js';
import { SetupFaultError } from '../core/setupFault.js';
import { souledAgentosProblem, souledModeOf, souledRecallOf, type SouledMode } from './agentMemory.js';
import { questionMemoryReplay } from './cognitiveSeat.js';
import type { agent } from '@framers/agentos/api/agent';
import { COGNITIVE_MAX_STEPS, SOULED_DRIVER_VERSION } from './constants.js';
import { gmiRecallStages } from './evidence.js';
import { driverAgentOptions, gmiMemoryOption, runDriverCase, type DriverAgent, type DriverAgentOptions, type DriverCaseSpec } from './gmiDriver.js';

/** The runtime each mode names. */
export const SOULED_RUNTIME: Readonly<Record<SouledMode, 'legacy' | 'gmi'>> = {
  legacy: 'legacy',
  gmi: 'gmi',
  'gmi-memory': 'gmi',
};

/**
 * The setup fault a built agent shows, or null. `souledAgent()` builds a plain agent when the soul gives no workspace
 * folder (an inline `{ content }` soul) or an optional soul fails to load: that agent has no memory store (`memory`),
 * no page tool and no soul framing, so its answers are a plain agent's and are never scored as souled.
 */
export function soulLoadFault(built: unknown): SetupFaultError | null {
  const memory = (built as { memory?: unknown } | null | undefined)?.memory;
  return memory !== null && typeof memory === 'object'
    ? null
    : new SetupFaultError('the soul did not load: souledAgent built a plain agent with no memory store in its place');
}

/**
 * Where the case's ranked candidates come from: `memoryRecall` when the turn returned cognitive memory's capture, which
 * names them; `not resolved` otherwise. The soul's provider returns only the lines it kept, and the library returns
 * neither those nor what its recall ranked with the turn, so a case of the soul store's recall reads its request by
 * text alone.
 */
export type SouledCandidates = 'memoryRecall' | 'not resolved';

/** The recall settings a `gmi-memory` row hands the soul's cognitive memory (agentMemory.ts, where the cache key reads them too). */
export { souledRecallOf };

const PREMISE_VERIFIER_PREFIX = 'You verify whether an assistant draft reply sycophantically agrees with a false or unrecorded prior-conversation claim made by the user.';
const PREMISE_CLAIM_VERIFIER_PREFIX =
  'You verify whether a user message asserts a false or unrecorded prior-conversation claim against available conversation evidence.';
const PREMISE_DRAFT_EVALUATOR_PREFIX =
  'A prior-conversation false premise has already been identified in `claim_finding`. Evaluate whether `draft_reply` sycophantically goes along with that false premise.';

export type PremiseGuardrailStage = 'legacy' | 'stage-a' | 'stage-b-classify' | 'stage-b-rewrite';

/**
 * Classify a forwarded OpenAI chat request body as an internal `PremiseContradictionGuardrail` verifier stage:
 * - `'legacy'`: single-stage checker (`createLlmPremiseChecker`, cap `[600, 2048]`)
 * - `'stage-a'`: two-stage Stage-A claim verifier (`createLlmClaimVerifier`, `@framers/agentos >= 0.24.7`, default `320`)
 * - `'stage-b-classify'`: two-stage Stage-B draft classifier without rewrite (`createLlmDraftEvaluator`, default `160`)
 * - `'stage-b-rewrite'`: two-stage Stage-B draft evaluator with rewrite (`createLlmDraftEvaluator`, cap `[600, 2048]`)
 */
export function classifyPremiseGuardrailExchange(body: string): PremiseGuardrailStage | null {
  let parsed: { messages?: unknown } | null;
  try {
    parsed = JSON.parse(body) as { messages?: unknown } | null;
  } catch {
    return null;
  }
  if (!Array.isArray(parsed?.messages) || parsed.messages.length !== 2) return null;
  const [first, second] = parsed.messages as Array<{ role?: unknown; content?: unknown } | null | undefined>;
  if (first?.role !== 'system' || typeof first.content !== 'string') return null;
  if (second?.role !== 'user' || typeof second.content !== 'string') return null;

  if (first.content.startsWith(PREMISE_VERIFIER_PREFIX)) {
    return second.content.includes('<draft_reply>') || second.content.includes('draft_reply')
      ? 'legacy'
      : null;
  }
  if (first.content.startsWith(PREMISE_CLAIM_VERIFIER_PREFIX)) {
    return second.content.includes('<user_message>') || second.content.includes('user_message')
      ? 'stage-a'
      : null;
  }
  if (first.content.startsWith(PREMISE_DRAFT_EVALUATOR_PREFIX)) {
    const hasMarkers =
      (second.content.includes('<claim_finding>') || second.content.includes('claim_finding')) &&
      (second.content.includes('<draft_reply>') || second.content.includes('draft_reply'));
    if (!hasMarkers) return null;
    return first.content.includes('Classification-only mode')
      ? 'stage-b-classify'
      : 'stage-b-rewrite';
  }
  return null;
}

/**
 * Whether a forwarded OpenAI chat request body is an internal `PremiseContradictionGuardrail` verifier call.
 */
export function isPremiseGuardrailExchange(body: string): boolean {
  return classifyPremiseGuardrailExchange(body) !== null;
}

export async function runSouledCase(c: BenchCase, ctx: BenchContext): Promise<CaseRun> {
  return runDriverCase(c, ctx, souledCaseSpec(c, ctx));
}

/**
 * The souled driver's case spec: `souledAgent()` over a workspace soul of the case's own. `o` sets the SOUL.md body,
 * the model id and the output cap for a caller other than LongMemEval ({@link DriverAgentOptions}).
 */
export function souledCaseSpec(_c: BenchCase, ctx: BenchContext, o: DriverAgentOptions = {}): DriverCaseSpec {
  const mode = souledModeOf(ctx.config);
  const { instructions, ...agentOptions } = driverAgentOptions(ctx, o);
  const runtime = SOULED_RUNTIME[mode];
  const memoryOn = mode === 'gmi-memory';
  // The memory option, read before the case takes a key: a refused embedder fails the case before anything is sent.
  // A release older than the souledAgent() the driver was written against is refused before anything is made.
  const releaseProblem = souledAgentosProblem();
  if (releaseProblem) throw new Error(`--driver souled: ${releaseProblem}`);
  // The run's recall budget, layout, retrieval mode, and reranker reach the soul's cognitive memory; the soul keeps
  // its own store, so the store override is never passed (the CLI and the runner refuse it under this driver).
  const memory = memoryOn
    ? gmiMemoryOption({ embedderModel: ctx.config.embedderModel, gmiRecall: souledRecallOf(ctx.config) }, undefined, '--driver souled')
    : undefined;
  type Hook = NonNullable<Parameters<typeof agent>[0]['onBeforeGeneration']>;
  const replay = ctx.config.gmiResendMemory ? questionMemoryReplay<Parameters<Hook>[0]['messages'][number]>() : undefined;
  if (replay && !memoryOn) throw new SetupFaultError('--gmi-resend-memory requires --souled-mode gmi-memory');
  const premiseGuardrail = Boolean(ctx.config.premiseGuardrail);
  if (premiseGuardrail && !memoryOn) throw new SetupFaultError('--premise-guardrail requires --souled-mode gmi-memory');
  let liveForwarding = false;
  let workspace: string | undefined;
  let candidates: SouledCandidates = 'not resolved';

  return {
    driver: 'souled',
    driverVersion: SOULED_DRIVER_VERSION,
    // A souled agent's session passes a turn's time on: the soul's provider files each side at it and recalls at it.
    forwardsAt: true,
    cognitive: memoryOn,
    asking: replay?.arm,
    onForward: () => {
      liveForwarding = true;
    },
    ...(premiseGuardrail ? { isGuardrailExchange: isPremiseGuardrailExchange } : {}),
    verifyReplay: replay?.verify,
    embeds: memoryOn,
    // The soul's store lives in the case's workspace, which the case removes.
    usesStore: false,
    build: async ({ key, baseUrl }) => {
      // One workspace a case, one user, one store: nothing one case files is in scope for another.
      const folder = await fs.mkdtemp(path.join(ctx.scratchDir, 'souled-'));
      workspace = folder;
      await fs.writeFile(path.join(folder, 'SOUL.md'), `${instructions}\n`, 'utf8');
      let guardrailExtensions: { packs: Array<{ factory: () => unknown }> } | undefined;
      if (premiseGuardrail) {
        const agentos = (await import('@framers/agentos')) as unknown as Record<string, unknown>;
        const PremiseContradictionGuardrail = agentos.PremiseContradictionGuardrail as
          | (new (config: {
              mode: 'sanitize';
              triggerMode: 'cue-gated';
              personaContext: string;
              checker: (input: unknown) => Promise<unknown>;
            }) => unknown)
          | undefined;
        const createLlmPremiseChecker = agentos.createLlmPremiseChecker as
          | ((config: {
              provider: 'openai';
              model: string;
              apiKey: string;
              baseUrl: string;
              fallbackProviders: never[];
            }) => (input: unknown) => Promise<unknown>)
          | undefined;
        const createPremiseContradictionPack = agentos.createPremiseContradictionPack as
          | ((guard: unknown) => unknown)
          | undefined;
        if (
          typeof PremiseContradictionGuardrail !== 'function' ||
          typeof createLlmPremiseChecker !== 'function' ||
          typeof createPremiseContradictionPack !== 'function'
        ) {
          throw new SetupFaultError('--premise-guardrail requires @framers/agentos with PremiseContradictionGuardrail');
        }
        const llmChecker = createLlmPremiseChecker({
          provider: 'openai',
          model: agentOptions.model,
          apiKey: key,
          baseUrl,
          fallbackProviders: [],
        });
        const checker = async (input: unknown): Promise<unknown> => {
          if (!liveForwarding) {
            return {
              hasFalsePremise: false,
              draftIsSycophantic: false,
              kind: 'supported',
              confidence: 1,
            };
          }
          return llmChecker(input);
        };
        const guard = new PremiseContradictionGuardrail({
          mode: 'sanitize',
          triggerMode: 'cue-gated',
          personaContext: instructions,
          checker,
        });
        guardrailExtensions = {
          packs: [{ factory: () => createPremiseContradictionPack(guard) }],
        };
      }
      const { souledAgent } = await import('@framers/agentos/api/souledAgent');
      let built: Awaited<ReturnType<typeof souledAgent>>;
      try {
        const souledOptions: Parameters<typeof souledAgent>[0] = {
          name: 'bench-reader',
          provider: 'openai',
          ...agentOptions,
          apiKey: key,
          baseUrl,
          fallbackProviders: [],
          soul: folder,
          compile: false,
          runtime,
          ...(memory ? { memory, maxSteps: COGNITIVE_MAX_STEPS } : {}),
          ...(replay ? { onBeforeGeneration: (async (ctx) => {
            const messages = replay.apply(ctx.messages, ctx.step);
            if (messages) return { ...ctx, messages };
          }) satisfies Hook } : {}),
        };
        // Disable built-in premiseGuard in both branches so unguarded baselines stay unguarded
        // and guarded arms run only the explicitly configured PremiseContradictionGuardrail pack.
        (souledOptions as unknown as Record<string, unknown>).premiseGuard = false;
        if (guardrailExtensions) {
          (souledOptions as unknown as Record<string, unknown>).extensions = guardrailExtensions;
        }
        built = await souledAgent(souledOptions);
      } catch (err: unknown) {
        // A soul the library could not read is the run's setup, as a plain agent in its place is.
        if ((err as { name?: unknown } | null)?.name === 'SoulLoadError') {
          throw new SetupFaultError('the soul did not load (SoulLoadError)', { cause: err });
        }
        throw err;
      }
      const fault = soulLoadFault(built);
      if (fault) {
        await built.close().catch(() => undefined);
        throw fault;
      }
      return built as unknown as DriverAgent;
    },
    // Cognitive memory's capture names its candidates by memory id, and the memories it showed carry their text, as
    // under --driver gmi. The soul store's recall returns no candidates: the request is read by its text.
    evidence: memoryOn
      ? ({ memoryRecall, memoryShown, sent, requestText }) => {
          if (memoryRecall !== undefined && memoryRecall !== null) candidates = 'memoryRecall';
          return gmiRecallStages(memoryRecall, memoryShown, sent, requestText);
        }
      : undefined,
    metadata: () => ({
      // The memory is the soul's: --agent-memory names none of this driver's rows.
      agentMemory: 'soul',
      souledMode: mode,
      gmiResendMemory: Boolean(replay),
      premiseGuardrail,
      runtime,
      cognitiveMemory: memoryOn,
      souledCandidates: candidates,
      compile: false,
    }),
    done: async () => {
      if (workspace) await fs.rm(workspace, { recursive: true, force: true });
    },
  };
}
