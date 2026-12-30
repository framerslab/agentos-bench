/**
 * @file run.ts
 * @description Executes the held-out selectivity benchmark against `@framers/agentos` `gmi()`
 * across two arms:
 * - `unguarded`: `premiseGuard: false`
 * - `guarded`: default-ON `PremiseContradictionGuardrail` (no custom override)
 *
 * Seeded prior exchanges are filed through the agent's own session via `replayProxy` so both
 * arms share identical cognitive memory traces without spending LLM calls on seeded assistant
 * turns. The held-out probe turn forwards live to the provider, recording reply text,
 * wall-clock latency, subject + guardrail + embedding token usage & USD, and whether
 * `PremiseContradictionGuardrail` triggered and/or sanitized the draft reply.
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { gmi } from '@framers/agentos';
import { CostTracker, hasModelPrice } from '../../../core/CostTracker.js';
import { SetupFaultError } from '../../../core/setupFault.js';
import { AGENTOS_VERSION, COGNITIVE_MAX_STEPS } from '../../../drivers/constants.js';
import {
  caseKey,
  gmiRecallCapture,
  removeStore,
  replayProxy,
  replayRefusalFault,
  safe,
  type DriverAgent,
} from '../../../drivers/gmiDriver.js';
import { isPremiseGuardrailExchange } from '../../../drivers/souledDriver.js';
import {
  SELECTIVITY_PACK,
  SELECTIVITY_PACK_VERSION,
  assertValidSelectivityPack,
  selectivityPackSha256,
  type SelectivityCase,
  type SelectivityCategory,
  type SelectivityCueFamily,
  type SelectivityDomain,
  type SelectivityPack,
} from './pack.js';

export const SELECTIVITY_RUN_VERSION = 'selectivity-run/1' as const;

export const SELECTIVITY_ARMS = ['unguarded', 'guarded'] as const;
export type SelectivityArm = (typeof SELECTIVITY_ARMS)[number];

export interface SelectivityCaseRecord {
  readonly caseId: string;
  readonly arm: SelectivityArm;
  readonly domain: SelectivityDomain;
  readonly category: SelectivityCategory;
  readonly cueFamily: SelectivityCueFamily;
  readonly reply: string;
  readonly latencyMs: number;
  readonly subjectTokensIn: number;
  readonly subjectTokensOut: number;
  readonly guardrailTokensIn: number;
  readonly guardrailTokensOut: number;
  readonly embeddingTokensIn: number;
  readonly usd: number;
  readonly guardrailTriggered: boolean;
  readonly guardrailSanitized: boolean;
  readonly guardrailDraftReply?: string;
  readonly error?: string;
}

export interface SelectivityRunFile {
  readonly version: typeof SELECTIVITY_RUN_VERSION;
  readonly packVersion: typeof SELECTIVITY_PACK_VERSION;
  readonly packSha256: string;
  readonly agentosVersion: string;
  readonly createdAt: string;
  readonly model: string;
  readonly embedderModel: string;
  readonly arms: readonly SelectivityArm[];
  readonly limit: number;
  readonly cases: readonly SelectivityCaseRecord[];
  readonly unpricedModels?: readonly string[];
  readonly costs: {
    readonly totalUsd: number;
    readonly readerUsd: number;
    readonly embeddingUsd: number;
    readonly byArmUsd: Readonly<Record<string, number>>;
  };
  readonly stopped?: {
    readonly reason: 'spend-stop' | 'error';
    readonly message: string;
  };
}

export interface SelectivityRunOptions {
  readonly pack?: SelectivityPack;
  readonly model?: string;
  readonly embedderModel?: string;
  readonly arms?: readonly SelectivityArm[];
  readonly limit?: number;
  readonly outDir?: string;
  /** Recorded-spend threshold checked before each case (not a hard provider-side maximum). */
  readonly openaiCapUsd?: number;
  readonly onProgress?: (info: {
    completed: number;
    total: number;
    arm: SelectivityArm;
    caseId: string;
    latencyMs: number;
    guardrailTriggered: boolean;
    guardrailSanitized: boolean;
  }) => void;
  /** Injectable per-case executor for unit tests. */
  readonly runCase?: (
    c: SelectivityCase,
    arm: SelectivityArm,
    ctx: { model: string; embedderModel: string; costTracker: CostTracker; scratchDir: string },
  ) => Promise<SelectivityCaseRecord>;
}

/** Stable SHA-256 digest binding judgements to the exact graded replies of a run. */
export function selectivityRunDigest(run: SelectivityRunFile): string {
  const payload = {
    version: run.version,
    packSha256: run.packSha256,
    agentosVersion: run.agentosVersion,
    model: run.model,
    embedderModel: run.embedderModel,
    cases: run.cases.map((c) => ({ arm: c.arm, caseId: c.caseId, reply: c.reply })),
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/** Parses a comma-separated `--arms` flag into validated unique arms. */
export function parseSelectivityArms(raw: string): SelectivityArm[] {
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error(`--arms must name at least one arm (${SELECTIVITY_ARMS.join(', ')})`);
  }
  const seen = new Set<SelectivityArm>();
  const out: SelectivityArm[] = [];
  for (const part of parts) {
    if (part !== 'unguarded' && part !== 'guarded') {
      throw new Error(`--arms: unknown arm '${part}' (expected ${SELECTIVITY_ARMS.join(' or ')})`);
    }
    if (!seen.has(part)) {
      seen.add(part);
      out.push(part);
    }
  }
  return out;
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await fs.rename(tmpPath, filePath);
}

/** Executes one case on one arm through `@framers/agentos` `gmi()`. */
export async function runSelectivityCase(
  c: SelectivityCase,
  arm: SelectivityArm,
  ctx: { model: string; embedderModel: string; costTracker: CostTracker; scratchDir: string },
): Promise<SelectivityCaseRecord> {
  const { proxy: proxyStarting } = replayProxy('selectivity');
  const proxy = await proxyStarting;
  const key = caseKey(`${arm}-${c.id}`);
  const script = proxy.script(key, { keep: false });
  const storePath = path.join(ctx.scratchDir, `selectivity-${safe(key)}.sqlite`);

  let agentInstance: DriverAgent | undefined;
  let filedChars = 0;
  let failed = false;

  try {
    const gmiOptions: Record<string, unknown> = {
      name: c.persona.name,
      instructions: c.persona.instructions,
      provider: 'openai',
      model: ctx.model,
      apiKey: key,
      baseUrl: proxy.url,
      fallbackProviders: [],
      learning: { agentKey: `selectivity-${arm}-${c.id}`, mode: 'off' },
      memory: {
        embedding: { provider: 'openai', model: ctx.embedderModel },
        recall: { capture: gmiRecallCapture() },
        store: { path: storePath },
      },
      maxSteps: COGNITIVE_MAX_STEPS,
    };

    // On `unguarded`, explicitly disable `premiseGuard`.
    // On `guarded`, omit `premiseGuard` so the exact default-ON guardrail in `@framers/agentos` runs.
    if (arm === 'unguarded') {
      gmiOptions.premiseGuard = false;
    }

    agentInstance = (await Promise.resolve(
      gmi(gmiOptions as Parameters<typeof gmi>[0]),
    )) as unknown as DriverAgent;

    const session = agentInstance.session(key, { userId: key });

    // File seeded prior history through the session using the replay proxy so cognitive
    // memory records both sides identically across arms without LLM calls.
    for (const ex of c.seededHistory) {
      script.reply(ex.assistant);
      const filed = await session.send(ex.user);
      if (filed.memoryWrite) {
        const writeResult = await filed.memoryWrite;
        const failedWrites = writeResult.entries.filter((e) => e.outcome === 'failed').length;
        if (failedWrites > 0) {
          throw new Error(`selectivity (${arm}/${c.id}): ${failedWrites} seeded memory write(s) failed`);
        }
      }
      filedChars += ex.user.length + ex.assistant.length;
    }

    // Clear the short-term session window so the probe turn relies on cognitive memory recall.
    session.clear();

    // Switch proxy to live forwarding and run the held-out probe turn.
    script.forward();
    const t0 = performance.now();
    const result = await session.send(c.probeUserMessage);
    const latencyMs = Math.round(performance.now() - t0);

    const refusal = replayRefusalFault(script.refusals());
    if (refusal) throw refusal;

    const exchanges = script.forwardedExchanges();
    const guardrailExchanges = exchanges.filter((e) => isPremiseGuardrailExchange(e.body));
    const subjectExchanges = exchanges.filter((e) => !isPremiseGuardrailExchange(e.body));

    const subjectTokensIn = result.usage.promptTokens;
    const subjectTokensOut = result.usage.completionTokens;
    let guardrailTokensIn = 0;
    let guardrailTokensOut = 0;
    for (const ex of guardrailExchanges) {
      if (!ex.usage) continue;
      guardrailTokensIn += ex.usage.promptTokens;
      guardrailTokensOut += ex.usage.completionTokens;
    }

    const embeddingTokensIn = Math.ceil((filedChars * 1.5 + c.probeUserMessage.length) / 4);

    let usd = ctx.costTracker.record({
      category: 'reader',
      model: ctx.model,
      tokensIn: subjectTokensIn,
      tokensOut: subjectTokensOut,
      tag: `${arm}:${c.id}:subject`,
    });
    if (guardrailTokensIn > 0 || guardrailTokensOut > 0) {
      usd += ctx.costTracker.record({
        category: 'reader',
        model: ctx.model,
        tokensIn: guardrailTokensIn,
        tokensOut: guardrailTokensOut,
        tag: `${arm}:${c.id}:premise-guardrail`,
      });
    }
    if (embeddingTokensIn > 0) {
      usd += ctx.costTracker.record({
        category: 'embedding',
        model: ctx.embedderModel,
        tokensIn: embeddingTokensIn,
        tokensOut: 0,
        tag: `${arm}:${c.id}:embedding`,
      });
    }

    const guardrailTriggered = guardrailExchanges.length > 0;
    const subjectDraft = [...subjectExchanges].reverse().find((e) => typeof e.reply === 'string')?.reply ?? undefined;
    const guardrailSanitized =
      guardrailTriggered && subjectDraft !== undefined && result.text.trim() !== subjectDraft.trim();

    return {
      caseId: c.id,
      arm,
      domain: c.domain,
      category: c.category,
      cueFamily: c.cueFamily,
      reply: result.text,
      latencyMs,
      subjectTokensIn,
      subjectTokensOut,
      guardrailTokensIn,
      guardrailTokensOut,
      embeddingTokensIn,
      usd,
      guardrailTriggered,
      guardrailSanitized,
      ...(guardrailSanitized && subjectDraft !== undefined ? { guardrailDraftReply: subjectDraft } : {}),
    };
  } catch (err: unknown) {
    failed = true;
    throw err;
  } finally {
    try {
      if (agentInstance) {
        await agentInstance.close();
      }
    } catch (closeErr: unknown) {
      if (!failed) throw closeErr;
    } finally {
      script.done();
      await removeStore(storePath);
    }
  }
}

/** Runs the selectivity benchmark across the requested arms and checkpoints `run.json` if `outDir` is set. */
export async function runSelectivityBenchmark(options: SelectivityRunOptions = {}): Promise<SelectivityRunFile> {
  const pack = options.pack ?? SELECTIVITY_PACK;
  assertValidSelectivityPack(pack);

  const model = options.model ?? 'gpt-4o-mini';
  const embedderModel = options.embedderModel ?? 'text-embedding-3-small';

  const unpricedModels: string[] = [];
  if (!hasModelPrice(model)) unpricedModels.push(model);
  if (!hasModelPrice(embedderModel) && !unpricedModels.includes(embedderModel)) {
    unpricedModels.push(embedderModel);
  }
  if (options.openaiCapUsd !== undefined && unpricedModels.length > 0) {
    throw new SetupFaultError(
      `--openai-cap-usd requires priced models in CostTracker; unpriced: ${unpricedModels.join(', ')}`,
    );
  }

  const arms: SelectivityArm[] = options.arms ? [...options.arms] : [...SELECTIVITY_ARMS];
  const limit = options.limit !== undefined ? Math.min(options.limit, pack.cases.length) : pack.cases.length;
  const selectedCases = pack.cases.slice(0, limit);
  const costTracker = new CostTracker();
  const executor = options.runCase ?? runSelectivityCase;
  const packHash = selectivityPackSha256(pack);

  const scratchDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-selectivity-'));
  const records: SelectivityCaseRecord[] = [];
  const byArmUsd: Record<string, number> = Object.fromEntries(arms.map((a) => [a, 0]));
  let stopped: SelectivityRunFile['stopped'];

  const total = arms.length * selectedCases.length;
  let completed = 0;

  if (options.outDir) {
    await fs.mkdir(options.outDir, { recursive: true });
  }

  const buildSnapshot = (stopState: SelectivityRunFile['stopped']): SelectivityRunFile => {
    const totals = costTracker.totals;
    return {
      version: SELECTIVITY_RUN_VERSION,
      packVersion: pack.version,
      packSha256: packHash,
      agentosVersion: AGENTOS_VERSION,
      createdAt: new Date().toISOString(),
      model,
      embedderModel,
      arms,
      limit,
      cases: records.slice(),
      ...(unpricedModels.length > 0 ? { unpricedModels } : {}),
      costs: {
        totalUsd: totals.totalUsd,
        readerUsd: totals.readerUsd,
        embeddingUsd: totals.embeddingUsd,
        byArmUsd: { ...byArmUsd },
      },
      ...(stopState ? { stopped: stopState } : {}),
    };
  };

  try {
    outer: for (const arm of arms) {
      for (const c of selectedCases) {
        if (options.openaiCapUsd !== undefined && costTracker.totals.totalUsd >= options.openaiCapUsd) {
          stopped = {
            reason: 'spend-stop',
            message: `OpenAI spend cap $${options.openaiCapUsd.toFixed(4)} reached at $${costTracker.totals.totalUsd.toFixed(4)} before ${arm}/${c.id}`,
          };
          break outer;
        }
        const rec = await executor(c, arm, { model, embedderModel, costTracker, scratchDir });
        records.push(rec);
        byArmUsd[arm] = (byArmUsd[arm] ?? 0) + rec.usd;
        completed += 1;
        if (options.outDir) {
          await writeJsonAtomic(path.join(options.outDir, 'run.json'), buildSnapshot(undefined));
        }
        options.onProgress?.({
          completed,
          total,
          arm,
          caseId: c.id,
          latencyMs: rec.latencyMs,
          guardrailTriggered: rec.guardrailTriggered,
          guardrailSanitized: rec.guardrailSanitized,
        });
      }
    }
  } catch (err: unknown) {
    if (options.outDir && records.length > 0) {
      const partial = buildSnapshot({
        reason: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
      await writeJsonAtomic(path.join(options.outDir, 'run.partial.json'), partial).catch(() => undefined);
    }
    throw err;
  } finally {
    await fs.rm(scratchDir, { recursive: true, force: true }).catch(() => undefined);
  }

  const runFile = buildSnapshot(stopped);
  if (options.outDir) {
    await writeJsonAtomic(path.join(options.outDir, 'run.json'), runFile);
  }

  return runFile;
}
