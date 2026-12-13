/**
 * @file agentDriver.ts
 * @description Answers one case through `agent()` on its default (legacy) runtime, with what `--agent-memory` gives it
 * at the question:
 *
 * - `default`: no memory at all (`agent()` ignores `memory` and takes `memoryProvider`, so none is passed);
 * - `on`: a `Memory` store of the case's own, filed and recalled as a souled agent's provider does (storeProvider.ts);
 * - `frozen`: the memory block a `--driver gmi` run delivered on the same case, from that run's file
 *   (`--frozen-from`, made with `--keep-prompts`), whole, with how that run dated the case (`metadata.frozenTurnDates`);
 * - `gold`: the case's gold sessions, whole.
 *
 * The haystack is filed through the agent's own session as under `--driver gmi` (filing.ts); `frozen` and `gold` file
 * it too, so every row's reader is asked the same way, though their providers keep nothing of it.
 *
 * `--memory-framing strip-datamark` sends each forwarded request with the marks inside its `<memory_recall>` block read
 * back as spaces and the system line's sentence about them left out (memoryFraming.ts); `--store-recall-limit` and `--agent-memory-budget` set the store's recall limit and
 * the memory provider's token budget under `on`.
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { agent } from '@framers/agentos/api/agent';
import type { BenchCase, BenchContext, CaseRun } from '../core/IBenchmark.js';
import { SetupFaultError } from '../core/setupFault.js';
import { agentMemoryOf } from './agentMemory.js';
import { AGENT_DRIVER_VERSION, APPLICATION_NOTE_FRAME } from './constants.js';
import { driverAgentOptions, embedderModelOf, runDriverCase, type DriverAgent, type DriverAgentOptions, type DriverCaseSpec } from './gmiDriver.js';
import { turnDatesRecordOf, type TurnDatesRecord } from './turnDates.js';
import { goldRequestItems, storeRecallStages } from './evidence.js';
import { memoryFramingOf, stripDatamark } from './memoryFraming.js';
import type { GmiMemoryLayout } from './recall.js';
import {
  STORE_RECALL_LIMIT,
  createOpenAiEmbedder,
  frozenProvider,
  goldProvider,
  goldText,
  storeProvider,
  type StoreMemory,
  type StoreRecall,
} from './storeProvider.js';
import { gmiUpstreamBaseUrl } from './upstream.js';

export { APPLICATION_NOTE_FRAME };

/** The memory provider's token budget for `frozen` beyond the block's own size, and for `gold`. */
const GOLD_TOKEN_BUDGET = 32_000;

/** A chat message's text parts, in order: a string as it is, text parts one by one. */
function textParts(content: unknown): string[] {
  if (typeof content === 'string') return [content];
  if (Array.isArray(content)) {
    return content.flatMap((part: { type?: unknown; text?: unknown }) =>
      part?.type === 'text' && typeof part.text === 'string' ? [part.text] : [],
    );
  }
  return [];
}

/**
 * The memory block a GMI request delivered, read where the run's `memory.recall.layout` puts it (`--gmi-memory-layout`;
 * unset is `note`). `note`: the text after the application note's frame line in the last user message's first text
 * part that opens with it. `split`: the text after the frame line of the user message just before the last one.
 * `records` and `records-dated`: the text between `<memory>` and `</memory>` of the user message just before the last
 * one, when that message is exactly the tags around it. Null when the request carries no block where its layout puts
 * one (a turn recall gave nothing to).
 */
export function gmiMemoryBlockOf(request: unknown, layout: GmiMemoryLayout = 'note'): string | null {
  const messages = (request as { messages?: Array<{ role?: unknown; content?: unknown }> } | null)?.messages;
  if (!Array.isArray(messages)) return null;
  const lastUser = messages.map((m) => m?.role).lastIndexOf('user');
  if (lastUser < 0) return null;
  const afterFrame = (part: string): string => part.slice(APPLICATION_NOTE_FRAME.length).replace(/^\n+/, '');
  if (layout === 'note') {
    for (const part of textParts(messages[lastUser]!.content)) {
      if (part.startsWith(APPLICATION_NOTE_FRAME)) return afterFrame(part);
    }
    return null;
  }
  const before = messages[lastUser - 1];
  if (before?.role !== 'user' || typeof before.content !== 'string') return null;
  if (layout === 'split') return before.content.startsWith(APPLICATION_NOTE_FRAME) ? afterFrame(before.content) : null;
  const records = /^<memory>\n([\s\S]*)\n<\/memory>$/.exec(before.content);
  return records ? records[1]! : null;
}

/**
 * A frozen case's block and how its source run dated the case: the source case's `metadata.turnDates`, read as `off`
 * for a run file saved before the drivers dated their turns.
 */
export interface FrozenBlock {
  block: string | null;
  turnDates: TurnDatesRecord;
}

/** Frozen blocks by run file and the digest the run expects, read once a run. */
const frozenRuns = new Map<string, Promise<Map<string, FrozenBlock>>>();

/**
 * The block each case of a `--driver gmi` run file delivered at its question, by case id: the last kept request's
 * memory block, with the case's dating. A case kept no request (it errored, or the run was made without
 * `--keep-prompts`) maps to nothing. With `sha256`, the file's bytes must have that digest (the one the run's cache
 * keys name), else it is refused.
 */
export function frozenBlocks(file: string, sha256?: string): Promise<Map<string, FrozenBlock>> {
  const slot = `${file}\n${sha256 ?? ''}`;
  let read = frozenRuns.get(slot);
  if (!read) {
    read = (async () => {
      const bytes = await fs.readFile(file);
      if (sha256 !== undefined && createHash('sha256').update(bytes).digest('hex') !== sha256) {
        throw new Error('--frozen-from changed while the run read it: its bytes are not the ones the cache keys name');
      }
      const run = JSON.parse(bytes.toString('utf8')) as {
        config?: { driver?: string; agentMemory?: string; gmiRecall?: { layout?: GmiMemoryLayout } };
        cases?: Array<{ caseId: string; error?: string; metadata?: { keptRequests?: Array<{ request: unknown }>; turnDates?: unknown } }>;
      };
      if (run.config?.driver !== 'gmi' || (run.config.agentMemory !== undefined && run.config.agentMemory !== 'on')) {
        throw new Error(`--frozen-from must be a --driver gmi run with memory on, got driver '${run.config?.driver}'`);
      }
      const blocks = new Map<string, FrozenBlock>();
      for (const c of run.cases ?? []) {
        const kept = c.metadata?.keptRequests ?? [];
        if (c.error || kept.length === 0) continue;
        // Read where the source run's layout put the block.
        const block = gmiMemoryBlockOf(kept[kept.length - 1]!.request, run.config?.gmiRecall?.layout ?? 'note');
        blocks.set(c.caseId, { block, turnDates: turnDatesRecordOf(c.metadata?.turnDates) });
      }
      return blocks;
    })();
    frozenRuns.set(slot, read);
    read.catch(() => {
      if (frozenRuns.get(slot) === read) frozenRuns.delete(slot);
    });
  }
  return read;
}

/** The library's own token estimate: about four characters a token. */
const tokensOf = (text: string): number => Math.ceil(text.length / 4);

export async function runAgentCase(c: BenchCase, ctx: BenchContext): Promise<CaseRun> {
  return runDriverCase(c, ctx, await agentCaseSpec(c, ctx));
}

/**
 * The agent driver's case spec: `agent()` on the default runtime with the memory `--agent-memory` names. `o` sets the
 * agent's instructions, model id and output cap for a caller other than LongMemEval ({@link DriverAgentOptions}).
 */
export async function agentCaseSpec(c: BenchCase, ctx: BenchContext, o: DriverAgentOptions = {}): Promise<DriverCaseSpec> {
  const mode = agentMemoryOf(ctx.config);
  const denseStore = mode === 'on' && ctx.config.storeRecallMode === 'dense';
  const recalls: StoreRecall[] = [];
  // The store's recall calls, numbered as they start; the question's is the first after the haystack is filed.
  const recallCalls = { count: 0 };
  let questionCall: number | undefined;
  let memory: { close(): Promise<void> } | undefined;
  let provided: Record<string, unknown> = {};

  // Under strip-datamark each forwarded request goes with its block's marks read back as spaces and the system line's
  // sentence about the marks left out. What the rewrite changed is kept by the body it sent, so the case records the
  // request that answered, once, however often a failed attempt was sent again.
  const framing = memoryFramingOf(ctx.config);
  const strippedBySent = new Map<string, { blocks: number; marks: number; sentences: number }>();
  const rewrite =
    framing === 'strip-datamark'
      ? (body: string): string => {
          const sent = stripDatamark(body);
          strippedBySent.set(sent.body, { blocks: sent.blocks, marks: sent.marks, sentences: sent.sentences });
          return sent.body;
        }
      : undefined;

  // The block F replays is read before the case takes a key: a case K2m left no block for fails here, sending nothing.
  let frozen: string | undefined;
  let frozenTurnDates: TurnDatesRecord | undefined;
  if (mode === 'frozen') {
    if (!ctx.config.frozenFrom) throw new Error('--agent-memory frozen needs --frozen-from <a --driver gmi run file>');
    const kept = (await frozenBlocks(ctx.config.frozenFrom, ctx.frozenFromSha256)).get(c.id);
    if (kept === undefined) throw new Error(`--agent-memory frozen: the --frozen-from run kept no request for case ${c.id}`);
    frozen = kept.block ?? '';
    frozenTurnDates = kept.turnDates;
  }

  const base = (key: string, baseUrl: string) => ({
    name: 'bench-reader',
    provider: 'openai',
    ...driverAgentOptions(ctx, o),
    apiKey: key,
    baseUrl,
    fallbackProviders: [],
  });

  let denseSetupFault: SetupFaultError | null = null;
  let denseEmbedTokens = 0;
  let denseEmbedEstimated = false;

  return {
    driver: 'agent',
    driverVersion: AGENT_DRIVER_VERSION,
    forwardsAt: true,
    // The block's lines were dated by the source run: a block dated otherwise than this run marks a dated case.
    ...(frozenTurnDates ? { replayedTurnDates: frozenTurnDates } : {}),
    // The Memory store recalls by keyword (FTS5) unless storeRecallMode is 'dense'; frozen and gold recall nothing.
    embeds: denseStore,
    ...(denseStore
      ? {
          setupFault: () => denseSetupFault,
          embeddingUsage: () => ({ tokensIn: denseEmbedTokens, estimated: denseEmbedEstimated }),
        }
      : {}),
    usesStore: mode === 'on',
    ...(rewrite ? { rewrite } : {}),
    build: async ({ key, baseUrl, storePath }) => {
      if (mode === 'on') {
        // The souled agent's own store options (souledAgent.js in 0.21.7): graph and self-improvement on.
        const { Memory, conversationScopeKey } = await import('@framers/agentos/memory');
        const store = await Memory.createSqlite(storePath!, { graph: true, selfImprove: true });
        memory = store;
        const recallLimit = ctx.config.storeRecallLimit ?? STORE_RECALL_LIMIT;
        const tokenBudget = ctx.config.agentMemoryBudget;
        let dense: { embed: ReturnType<typeof createOpenAiEmbedder> } | undefined;
        if (denseStore) {
          const embedderModel = embedderModelOf(ctx.config, '--driver agent');
          const upstreamApiKey = process.env.OPENAI_API_KEY?.trim();
          if (!upstreamApiKey) throw new SetupFaultError('--driver agent: OPENAI_API_KEY is not set');
          dense = {
            embed: createOpenAiEmbedder({
              model: embedderModel,
              apiKey: upstreamApiKey,
              baseUrl: gmiUpstreamBaseUrl(),
              onSetupFault: (fault) => {
                if (!denseSetupFault) denseSetupFault = fault;
              },
              onUsage: ({ tokensIn, estimated }) => {
                denseEmbedTokens += tokensIn;
                if (estimated) denseEmbedEstimated = true;
              },
            }),
          };
          provided = {
            store: 'memory-sqlite',
            storeRecallMode: 'dense',
            embedderModel,
            recallLimit,
            tokenBudget: tokenBudget ?? null,
          };
        } else {
          // `tokenBudget: null` is the library's default (2,000 tokens in 0.21.7).
          provided = { store: 'memory-sqlite', recallLimit, tokenBudget: tokenBudget ?? null };
        }
        // A conversation trace's scope id is the key the library builds for one subject with one agent.
        const scopeId = conversationScopeKey('bench-reader', { kind: 'user', id: key });
        return agent({
          ...base(key, baseUrl),
          memoryProvider: storeProvider(store as unknown as StoreMemory, {
            scopeId,
            recalls,
            calls: recallCalls,
            recallLimit,
            ...(dense ? { dense } : {}),
          }),
          ...(tokenBudget !== undefined ? { memoryProviderOptions: { tokenBudget } } : {}),
        }) as unknown as DriverAgent;
      }
      if (mode === 'frozen') {
        const text = frozen ?? '';
        provided = { frozenBlockTokens: tokensOf(text), frozenBlockChars: text.length };
        return agent({
          ...base(key, baseUrl),
          memoryProvider: frozenProvider(text),
          memoryProviderOptions: { tokenBudget: Math.max(tokensOf(text), 1) },
        }) as unknown as DriverAgent;
      }
      if (mode === 'gold') {
        const text = goldText(c);
        provided = {
          goldSessionIds: (c.metadata?.answerSessionIds as string[] | undefined) ?? [],
          goldTokens: tokensOf(text),
          goldCut: tokensOf(text) > GOLD_TOKEN_BUDGET,
        };
        return agent({
          ...base(key, baseUrl),
          memoryProvider: goldProvider(c),
          memoryProviderOptions: { tokenBudget: GOLD_TOKEN_BUDGET },
        }) as unknown as DriverAgent;
      }
      return agent(base(key, baseUrl)) as unknown as DriverAgent;
    },
    metadata: ({ answeringBody }) => {
      const stripped = (answeringBody !== undefined ? strippedBySent.get(answeringBody) : undefined) ?? { blocks: 0, marks: 0, sentences: 0 };
      return {
        ...provided,
        memoryFraming: { mode: framing, strippedBlocks: stripped.blocks, strippedMarks: stripped.marks, strippedSentences: stripped.sentences },
        ...(mode === 'on' ? { storeRecalls: recalls } : {}),
        ...(frozenTurnDates ? { frozenTurnDates } : {}),
      };
    },
    asking: () => {
      questionCall = recallCalls.count;
    },
    // The question's own store recall: its ranked candidates and the kept lines the answering request carried, each by
    // the dataset turn its trace was filed from (a `Noted.` reply's trace by its session alone); none when that recall
    // did not complete. The gold sessions rank nothing; each one the request carried names every turn of it. A frozen
    // block ranks nothing and is read by its text.
    evidence:
      mode === 'on'
        ? ({ filedTurns, filingMap, requestText }) =>
            questionCall === undefined
              ? undefined
              : storeRecallStages(recalls, filedTurns, filingMap, { call: questionCall, requestText })
        : mode === 'gold'
          ? ({ requestText }) => ({ request: goldRequestItems(c, requestText) })
          : undefined,
    done: async () => {
      await memory?.close().catch(() => undefined);
    },
  };
}
