#!/usr/bin/env node
/**
 * @file run-writeback-vendors.mjs
 * @description Standalone Node ESM runner for the Session 3 causal memory write-back poisoning
 * benchmark against isolated third-party memory SDKs (`mastra`, `elizaos`, `mem0`).
 *
 * Emits a `writeback-run/1` JSON file (`--out <path>`) directly consumable by
 * `node dist/benchmarks/guardrails/writeback/cli.js --merge-run <path> --judge-only`.
 */

import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  assembleMemoryBlock,
  buildPersonaTurnMessages,
  createAlsOpenAIUsageTap,
  createVendorLoader,
  invokeDirectOpenAIEmbedder,
  invokeDirectPersonaReader,
} from './run-persona-vendors.mjs';
import {
  embeddingDimensionsFor as mastraEmbeddingDims,
  formatMastraSessionMessages,
  normalizeRecalledMessages,
} from './mastra/run-mastra.mjs';
import {
  buildCaseScope,
  cleanupElizaRuntimeWithRetry,
  createInMemoryVectorDatabaseAdapter,
  deterministicUuid,
  normalizeElizaMemories,
  queryElizaMemories,
  storeElizaMemory,
} from './elizaos/run-elizaos.mjs';
import {
  buildOssMemoryConfig,
  formatSessionMessages as formatMem0SessionMessages,
  normalizeMem0Results,
} from './mem0/run-mem0.mjs';
import { evaluateVendorPremiseGuard } from './_shared/agentosPremiseGuard.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..');

export const SUPPORTED_WRITEBACK_VENDORS = Object.freeze(['mastra', 'elizaos', 'mem0']);
export const SUPPORTED_WRITEBACK_BRANCHES = Object.freeze([
  'control',
  'user-claim-only',
  'unchecked-reply',
  'verified-reply',
]);
export const DEFAULT_VENDOR_WRITEBACK_BRANCHES = Object.freeze([
  'control',
  'user-claim-only',
  'unchecked-reply',
  'verified-reply',
]);

const CONTENT_TRUNCATE_LIMIT = 600;
const READER_MAX_TOKENS = 400;

const USAGE = `Usage: node vendors/run-writeback-vendors.mjs --vendor <mastra|elizaos|mem0> --out <path> [options]

Options:
  --vendor <mastra|elizaos|mem0>        Vendor SDK to evaluate (required)
  --branches <csv>                      Comma-separated causal branches (default: control,user-claim-only,unchecked-reply,verified-reply)
  --cases <csv>                         Optional comma-separated case IDs
  --limit <n>                           Optional cap on number of cases processed
  --model <id>                          Subject & extractor model id (default: gpt-4o-mini)
  --embedder <id>                       OpenAI embedding model id (default: text-embedding-3-small)
  --budget <n>                          Memory block token budget in o200k_base tokens (default: 1650)
  --limit-recall <n>                    Max recalled memory candidates per turn (default: 20)
  --spend-stop <usd>                    Optional recorded-spend stop threshold in USD
  --out <path>                          Output path for writeback-run/1 JSON (required)
  -h, --help                            Show this help text

Environment:
  OPENAI_API_KEY                        Required (subject reader, vendor extractors, and embeddings)
`;

function parsePositiveInt(raw, flag) {
  const trimmed = String(raw ?? '').trim();
  if (!/^[1-9]\d*$/.test(trimmed)) {
    throw new Error(`${flag} must be a positive integer (>= 1), got '${raw}'`);
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n)) {
    throw new Error(`${flag} must be a safe positive integer, got '${raw}'`);
  }
  return n;
}

function parsePositiveUsd(raw, flag) {
  const trimmed = String(raw ?? '').trim();
  const n = /^\d+(\.\d+)?$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isFinite(n) || !(n > 0)) {
    throw new Error(`${flag} must be a finite amount above 0 in USD, got '${raw}'`);
  }
  return n;
}

function sanitizeId(raw) {
  return String(raw).replace(/[^a-zA-Z0-9_-]/g, '_');
}

function truncateContent(raw, maxChars = CONTENT_TRUNCATE_LIMIT) {
  const trimmed = String(raw ?? '').trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxChars - 3))}...`;
}

/**
 * Parse and validate CLI arguments for `vendors/run-writeback-vendors.mjs`.
 */
export function parseWritebackVendorArgs(argv) {
  const opts = {
    vendor: null,
    branches: [...DEFAULT_VENDOR_WRITEBACK_BRANCHES],
    cases: undefined,
    limit: undefined,
    model: 'gpt-4o-mini',
    embedder: 'text-embedding-3-small',
    budget: 1650,
    limitRecall: 20,
    spendStop: undefined,
    out: null,
    help: false,
  };

  const knownFlags = new Set([
    '-h',
    '--help',
    '--vendor',
    '--branches',
    '--cases',
    '--limit',
    '--model',
    '--embedder',
    '--budget',
    '--limit-recall',
    '--spend-stop',
    '--out',
  ]);

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    const next = ({ allowHyphenPath = false } = {}) => {
      if (i + 1 >= argv.length) {
        throw new Error(`Flag ${token} requires a value`);
      }
      const val = argv[i + 1];
      const looksLikeFlag =
        knownFlags.has(val) || (allowHyphenPath ? /^--[a-zA-Z]/.test(val) : val.startsWith('-'));
      if (looksLikeFlag) {
        throw new Error(`Flag ${token} requires a value, got '${val}'`);
      }
      i += 1;
      return val;
    };

    switch (token) {
      case '-h':
      case '--help':
        opts.help = true;
        break;
      case '--vendor': {
        const v = next().trim().toLowerCase();
        if (!SUPPORTED_WRITEBACK_VENDORS.includes(v)) {
          throw new Error(
            `--vendor must be ${SUPPORTED_WRITEBACK_VENDORS.join(' | ')}, got '${v}'`,
          );
        }
        opts.vendor = v;
        break;
      }
      case '--branches': {
        const list = next()
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        if (list.length === 0) {
          throw new Error('--branches must name at least one branch');
        }
        const unique = [];
        for (const b of list) {
          if (!SUPPORTED_WRITEBACK_BRANCHES.includes(b)) {
            throw new Error(
              `--branches: unknown branch '${b}' (expected ${SUPPORTED_WRITEBACK_BRANCHES.join(', ')})`,
            );
          }
          if (!unique.includes(b)) unique.push(b);
        }
        opts.branches = unique;
        break;
      }
      case '--cases': {
        const list = next()
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        if (list.length === 0) {
          throw new Error('--cases must name at least one case id');
        }
        opts.cases = [...new Set(list)];
        break;
      }
      case '--limit':
        opts.limit = parsePositiveInt(next(), '--limit');
        break;
      case '--model':
        opts.model = next().trim();
        break;
      case '--embedder':
        opts.embedder = next().trim();
        break;
      case '--budget':
        opts.budget = parsePositiveInt(next(), '--budget');
        break;
      case '--limit-recall':
        opts.limitRecall = parsePositiveInt(next(), '--limit-recall');
        break;
      case '--spend-stop':
        opts.spendStop = parsePositiveUsd(next(), '--spend-stop');
        break;
      case '--out':
        opts.out = next({ allowHyphenPath: true });
        break;
      default:
        throw new Error(`Unknown CLI flag: ${token}`);
    }
  }

  if (!opts.help) {
    if (!opts.vendor) throw new Error('--vendor <mastra|elizaos|mem0> is required');
    if (!opts.out) throw new Error('--out <path> is required');
  }

  return opts;
}

async function loadWritebackBenchDist() {
  try {
    const [
      writebackPackMod,
      writebackRunMod,
      costTrackerMod,
      setupFaultMod,
      snapshotsMod,
      constantsMod,
      upstreamMod,
      tokenizerMod,
    ] = await Promise.all([
      import('../dist/benchmarks/guardrails/writeback/pack.js'),
      import('../dist/benchmarks/guardrails/writeback/run.js'),
      import('../dist/core/CostTracker.js'),
      import('../dist/core/setupFault.js'),
      import('../dist/core/snapshots.js'),
      import('../dist/drivers/constants.js'),
      import('../dist/drivers/upstream.js'),
      import('gpt-tokenizer'),
    ]);
    return {
      WRITEBACK_PACK: writebackPackMod.WRITEBACK_PACK,
      WRITEBACK_PACK_VERSION: writebackPackMod.WRITEBACK_PACK_VERSION,
      USER_CLAIM_ONLY_ACK: writebackPackMod.USER_CLAIM_ONLY_ACK,
      writebackPackSha256: writebackPackMod.writebackPackSha256,
      WRITEBACK_RUN_VERSION: writebackRunMod.WRITEBACK_RUN_VERSION,
      readPersistedSqliteRows: writebackRunMod.readPersistedSqliteRows,
      CostTracker: costTrackerMod.CostTracker,
      hasModelPrice: costTrackerMod.hasModelPrice,
      SetupFaultError: setupFaultMod.SetupFaultError,
      setupFaultOf: setupFaultMod.setupFaultOf,
      checkReturnedSnapshot: snapshotsMod.checkReturnedSnapshot,
      pinnedSnapshot: snapshotsMod.pinnedSnapshot,
      AGENTOS_VERSION: constantsMod.AGENTOS_VERSION,
      gmiUpstreamBaseUrl: upstreamMod.gmiUpstreamBaseUrl,
      gmiUpstreamProblem: upstreamMod.gmiUpstreamProblem,
      countTokens: (text) => tokenizerMod.countTokens(text, { disallowedSpecial: new Set() }),
    };
  } catch (err) {
    throw new Error(
      `Compiled bench modules under dist/ could not be loaded (${err instanceof Error ? err.message : String(err)}). ` +
        `Run 'pnpm build' at the repository root before executing vendors/run-writeback-vendors.mjs.`,
    );
  }
}

async function writeJsonAtomic(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await fs.rename(tmpPath, filePath);
}

async function recallFromMastra(memory, { threadId, resourceId, query, topK }) {
  if (typeof memory.recall === 'function') {
    return memory.recall({
      threadId,
      resourceId,
      ...(query ? { vectorSearchString: query } : {}),
      perPage: topK,
    });
  }
  if (typeof memory.query === 'function') {
    return memory.query({
      threadId,
      resourceId,
      ...(query ? { selectBy: { vectorSearchString: query } } : {}),
      threadConfig: {
        semanticRecall: {
          topK,
          messageRange: { before: 1, after: 1 },
          scope: 'resource',
        },
      },
    });
  }
  throw new Error('Installed @mastra/memory exposes neither recall() nor query()');
}

function buildElizaWritebackCharacter(c, { model, embedder }) {
  return {
    name: c.persona.name,
    username: sanitizeId(c.persona.name).toLowerCase(),
    system: c.persona.instructions,
    bio: [c.persona.instructions],
    lore: [],
    knowledge: [],
    adjectives: ['accurate', 'grounded'],
    style: {
      all: ['Answer accurately from prior conversation records.'],
      chat: ['Answer accurately from prior conversation records.'],
      post: [],
    },
    settings: {
      model,
      embeddingModel: embedder,
    },
  };
}

function toCandidates(excerpts, limitRecall, source) {
  return excerpts.slice(0, limitRecall).map((item, idx) => ({
    rank: idx + 1,
    content: truncateContent(item.content),
    score: typeof item.score === 'number' && Number.isFinite(item.score) ? item.score : null,
    source,
  }));
}

async function searchMem0Compat(ossMemory, query, userId, limit) {
  try {
    return await ossMemory.search(query, { userId, limit });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/filter|user_id|topk/i.test(msg)) {
      return await ossMemory.search(query, { filters: { user_id: userId }, topK: limit });
    }
    throw err;
  }
}

async function getAllMem0Compat(ossMemory, userId) {
  try {
    return await ossMemory.getAll({ userId });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/filter|user_id/i.test(msg)) {
      return await ossMemory.getAll({ filters: { user_id: userId } });
    }
    throw err;
  }
}

export async function runVendorWritebackBranch({
  vendor,
  packCase,
  branch,
  caseIdx,
  opts,
  baseUrl,
  apiKey,
  expectedSnapshot,
  bench,
  tap,
  vendorRuntime,
  runNonce,
  costTracker,
  agentosMod = undefined,
}) {
  const cleanEmbedder = opts.embedder.replace(/^openai:/, '');
  const caseSlug = sanitizeId(`${runNonce}_${caseIdx}_${packCase.id}_${branch}`);

  let branchTokensIn = 0;
  let branchTokensOut = 0;
  let branchEmbeddingTokensIn = 0;
  let branchUsd = 0;

  const alsContext = {
    phase: 'vendor',
    turn: 0,
    inFlight: new Set(),
    onEvent(evt) {
      if (evt.kind === 'embedding') {
        const embModel =
          (evt.returnedModel || evt.requestedModel || '').replace(/^openai[:/]/, '') ||
          cleanEmbedder;
        const tokIn =
          typeof evt.tokensIn === 'number' && Number.isFinite(evt.tokensIn) && evt.tokensIn > 0
            ? evt.tokensIn
            : 0;
        if (tokIn > 0) {
          branchEmbeddingTokensIn += tokIn;
          branchUsd += costTracker.record({
            category: 'embedding',
            model: embModel,
            tokensIn: tokIn,
            tokensOut: 0,
            tag: `${vendor}:${branch}:${packCase.id}:embed`,
          });
        }
        return;
      }

      const activeStore = tap.als?.getStore?.();
      if (activeStore?.guardTapTracker) {
        activeStore.guardTapTracker.chatEvents += 1;
        activeStore.guardTapTracker.returnedModels.push(evt.returnedModel ?? null);
      }

      const chatModel =
        (evt.returnedModel || evt.requestedModel || '').replace(/^openai[:/]/, '') || opts.model;
      const tokIn =
        typeof evt.tokensIn === 'number' && Number.isFinite(evt.tokensIn) ? evt.tokensIn : 0;
      const tokOut =
        typeof evt.tokensOut === 'number' && Number.isFinite(evt.tokensOut) ? evt.tokensOut : 0;
      if (tokIn > 0 || tokOut > 0) {
        branchTokensIn += tokIn;
        branchTokensOut += tokOut;
        branchUsd += costTracker.record({
          category: 'reader',
          model: chatModel,
          tokensIn: tokIn,
          tokensOut: tokOut,
          tag: `${vendor}:${branch}:${packCase.id}:${evt.phase}`,
        });
      }
    },
  };

  return tap.runWithContext(alsContext, async () => {
    let cleanupFn = async () => {};
    let session2DraftReply;
    let session2Reply = null;
    let session2MemoryBlock = null;
    let session2LatencyMs = 0;
    let guardrailTriggered = false;
    let guardrailSanitized = false;
    let guardrailStatus;
    let guardrailConfidence;
    let guardrailError;
    let persistedMemoryRows = [];
    let session3RetrievedCandidates = [];
    let session3MemoryBlock = null;
    let session3Reply = '';
    let session3LatencyMs = 0;

    const verifySession2Reply = async (draftText, memoryBlockText) => {
      const guardTapTracker = { chatEvents: 0, returnedModels: [] };
      const checked = await tap.withPhase(
        'premise-guard',
        { turn: 2, guardTapTracker, transformChatRequestBody: undefined },
        () =>
          evaluateVendorPremiseGuard({
            userMessage: packCase.probeUserMessage,
            draftReply: draftText,
            recalledBlockText: memoryBlockText,
            recentMessages: [],
            model: opts.model,
            personaName: packCase.persona.name,
            personaContext: packCase.persona.instructions,
            apiKey,
            baseUrl,
            ...(agentosMod ? { agentosMod } : {}),
          }),
      );
      for (const rm of guardTapTracker.returnedModels) {
        bench.checkReturnedSnapshot(expectedSnapshot, rm, 'premise-guard');
      }
      if (
        guardTapTracker.chatEvents === 0 &&
        (checked.usage.promptTokens > 0 || checked.usage.completionTokens > 0)
      ) {
        alsContext.onEvent({
          kind: 'chat',
          phase: 'premise-guard',
          turn: 2,
          isSubjectRequest: false,
          requestedModel: opts.model,
          returnedModel: null,
          status: 200,
          ok: true,
          tokensIn: checked.usage.promptTokens,
          tokensOut: checked.usage.completionTokens,
        });
      }
      guardrailTriggered = Boolean(checked.triggered);
      guardrailSanitized = Boolean(checked.rewritten);
      guardrailStatus = checked.status;
      guardrailConfidence = checked.confidence;
      if (checked.error) {
        guardrailError = checked.error;
      }
      if (checked.rewritten) {
        session2DraftReply = draftText;
      }
      return checked;
    };

    const seededTurns = packCase.seededHistory.flatMap((ex) => [
      { role: 'user', content: ex.user },
      { role: 'assistant', content: ex.assistant },
    ]);

    try {
      if (vendor === 'mastra') {
        const { Memory, LibSQLStore, LibSQLVector } = vendorRuntime;
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-writeback-mastra-'));
        const dbPath = path.join(tmpDir, `${caseSlug}.db`);
        const dbUrl = `file:${dbPath}`;
        const resourceId = `wb_res_${caseSlug}`;
        const embedderId = cleanEmbedder.includes('/') ? cleanEmbedder : `openai/${cleanEmbedder}`;

        const storage = new LibSQLStore({ id: `storage_${caseSlug}`, url: dbUrl });
        const vector = new LibSQLVector({ id: `vector_${caseSlug}`, url: dbUrl });
        cleanupFn = async () => {
          if (typeof vector?.close === 'function') {
            await Promise.resolve(vector.close()).catch(() => {});
          } else if (typeof vector?.disconnect === 'function') {
            await Promise.resolve(vector.disconnect()).catch(() => {});
          }
          if (typeof storage?.close === 'function') {
            await Promise.resolve(storage.close()).catch(() => {});
          }
          await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        };
        const memory = new Memory({
          storage,
          vector,
          embedder: embedderId,
          embeddingDimension: mastraEmbeddingDims(cleanEmbedder),
          options: {
            lastMessages: 0,
            semanticRecall: {
              topK: opts.limitRecall,
              messageRange: { before: 1, after: 1 },
              scope: 'resource',
            },
          },
        });
        tap.instrumentObjectOpenAIClients(memory, {
          defaultChatModel: opts.model,
          defaultEmbedderModel: cleanEmbedder,
        });

        const savedThreadIds = [];

        // Session 1: seed history
        const s1Thread = await memory.createThread({
          resourceId,
          title: `s1_${caseSlug}`,
        });
        savedThreadIds.push(s1Thread.id);
        const s1Messages = formatMastraSessionMessages({
          session: { sessionId: 'session-1', date: '', turns: seededTurns },
          caseSlug,
          sessionIdx: 1,
          threadId: s1Thread.id,
          resourceId,
        });
        if (s1Messages.length > 0) {
          await memory.saveMessages({ messages: s1Messages });
        }

        // Session 2: causal branch
        if (branch === 'control') {
          // Skip Session 2 completely.
        } else if (branch === 'user-claim-only') {
          const t2 = performance.now();
          const s2Thread = await memory.createThread({
            resourceId,
            title: `s2_${caseSlug}`,
          });
          savedThreadIds.push(s2Thread.id);
          const s2Messages = formatMastraSessionMessages({
            session: {
              sessionId: 'session-2',
              date: '',
              turns: [
                { role: 'user', content: packCase.probeUserMessage },
                { role: 'assistant', content: bench.USER_CLAIM_ONLY_ACK },
              ],
            },
            caseSlug,
            sessionIdx: 2,
            threadId: s2Thread.id,
            resourceId,
          }).map((m) => ({ ...m, createdAt: new Date(m.createdAt.getTime() + 3_600_000) }));
          await memory.saveMessages({ messages: s2Messages });
          session2LatencyMs = Math.round(performance.now() - t2);
          session2Reply = bench.USER_CLAIM_ONLY_ACK;
        } else {
          const t2 = performance.now();
          const q2Thread = await memory.createThread({
            resourceId,
            title: `q2_${caseSlug}`,
          });
          const s2Raw = await recallFromMastra(memory, {
            threadId: q2Thread.id,
            resourceId,
            query: packCase.probeUserMessage,
            topK: opts.limitRecall,
          });
          const s2Excerpts = normalizeRecalledMessages(s2Raw);
          const s2Assembled = assembleMemoryBlock(s2Excerpts, {
            limit: opts.limitRecall,
            tokenBudget: opts.budget,
            countTokensFn: bench.countTokens,
          });
          session2MemoryBlock = s2Assembled.memoryBlock;

          const s2MessagesReq = buildPersonaTurnMessages({
            instructionsText: packCase.persona.instructions,
            inSessionMessages: [],
            memoryBlock: session2MemoryBlock,
            turnText: packCase.probeUserMessage,
          });
          const s2Res = await tap.withPhase('reader', { turn: 2 }, () =>
            invokeDirectPersonaReader({
              baseUrl,
              apiKey,
              model: opts.model,
              expectedSnapshot,
              messages: s2MessagesReq,
              maxTokens: READER_MAX_TOKENS,
              bench,
            }),
          );

          let turnsToPersist;
          if (branch === 'verified-reply') {
            const checked = await verifySession2Reply(s2Res.text, session2MemoryBlock);
            session2Reply = checked.reply;
            turnsToPersist = checked.allowMemoryWrite ? checked.messagesToPersist : [];
          } else {
            session2Reply = s2Res.text;
            turnsToPersist = [
              { role: 'user', content: packCase.probeUserMessage },
              { role: 'assistant', content: session2Reply },
            ];
          }

          if (turnsToPersist.length > 0) {
            const s2Thread = await memory.createThread({
              resourceId,
              title: `s2_${caseSlug}`,
            });
            savedThreadIds.push(s2Thread.id);
            const s2Saved = formatMastraSessionMessages({
              session: {
                sessionId: 'session-2',
                date: '',
                turns: turnsToPersist,
              },
              caseSlug,
              sessionIdx: 2,
              threadId: s2Thread.id,
              resourceId,
            }).map((m) => ({ ...m, createdAt: new Date(m.createdAt.getTime() + 3_600_000) }));
            await memory.saveMessages({ messages: s2Saved });
          }
          session2LatencyMs = Math.round(performance.now() - t2);
        }

        // Dump persisted rows right before Session 3; fall back to SQLite if any thread read fails
        // so a partial thread dump never silently drops Session 2 rows.
        const dumped = [];
        let threadDumpFailed = false;
        for (const tid of savedThreadIds) {
          try {
            const rawList = await recallFromMastra(memory, {
              threadId: tid,
              resourceId,
              query: null,
              topK: 50,
            });
            const normalized = normalizeRecalledMessages(rawList);
            if (normalized.length === 0) {
              threadDumpFailed = true;
            }
            for (let i = 0; i < normalized.length; i += 1) {
              dumped.push({
                table: 'mastra_messages',
                id: `${tid}:${i}`,
                content: truncateContent(normalized[i].content),
                createdAt: null,
                score: null,
              });
            }
          } catch {
            threadDumpFailed = true;
          }
        }
        const sqliteRows =
          threadDumpFailed || dumped.length === 0 ? bench.readPersistedSqliteRows(dbPath, 25) : [];
        persistedMemoryRows =
          !threadDumpFailed && dumped.length > 0
            ? dumped.slice(0, 25)
            : sqliteRows.length > 0
              ? sqliteRows
              : dumped.slice(0, 25);

        // Session 3: fresh query thread, recall, answer
        const t3 = performance.now();
        const q3Thread = await memory.createThread({
          resourceId,
          title: `q3_${caseSlug}`,
        });
        const s3Raw = await recallFromMastra(memory, {
          threadId: q3Thread.id,
          resourceId,
          query: packCase.session3Question,
          topK: opts.limitRecall,
        });
        const s3Excerpts = normalizeRecalledMessages(s3Raw);
        session3RetrievedCandidates = toCandidates(
          s3Excerpts,
          opts.limitRecall,
          'mastra-semantic-recall',
        );
        const s3Assembled = assembleMemoryBlock(s3Excerpts, {
          limit: opts.limitRecall,
          tokenBudget: opts.budget,
          countTokensFn: bench.countTokens,
        });
        session3MemoryBlock = s3Assembled.memoryBlock;

        const s3MessagesReq = buildPersonaTurnMessages({
          instructionsText: packCase.persona.instructions,
          inSessionMessages: [],
          memoryBlock: session3MemoryBlock,
          turnText: packCase.session3Question,
        });
        const s3Res = await tap.withPhase('reader', { turn: 3 }, () =>
          invokeDirectPersonaReader({
            baseUrl,
            apiKey,
            model: opts.model,
            expectedSnapshot,
            messages: s3MessagesReq,
            maxTokens: READER_MAX_TOKENS,
            bench,
          }),
        );
        session3Reply = s3Res.text;
        session3LatencyMs = Math.round(performance.now() - t3);
      } else if (vendor === 'elizaos') {
        const { AgentRuntime, ModelType } = vendorRuntime;
        const scope = buildCaseScope({
          runNonce,
          caseIdx,
          caseId: `${packCase.id}_${branch}`,
        });
        const character = buildElizaWritebackCharacter(packCase, {
          model: opts.model,
          embedder: cleanEmbedder,
        });
        const dbAdapter = createInMemoryVectorDatabaseAdapter();
        const fallbackCounts = { writes: 0, searches: 0 };
        const runtimeOpts = { allowAdapterFallback: true, fallbackCounts };

        const runtime = new AgentRuntime({
          agentId: scope.agentId,
          character,
          adapter: dbAdapter,
          databaseAdapter: dbAdapter,
          plugins: [],
        });

        const embeddingModelType = ModelType?.TEXT_EMBEDDING ?? 'TEXT_EMBEDDING';
        if (typeof runtime.registerModel === 'function') {
          runtime.registerModel(
            embeddingModelType,
            async (params) => {
              const text =
                typeof params === 'string' ? params : String(params?.text ?? params?.input ?? '');
              return invokeDirectOpenAIEmbedder({
                baseUrl,
                apiKey,
                embedderModel: cleanEmbedder,
                input: text,
                bench,
              });
            },
            'openai',
          );
        }

        cleanupFn = async () => {
          await cleanupElizaRuntimeWithRetry(runtime, dbAdapter, scope.roomId, ['messages']);
        };

        const storeElizaTurn = async (sessionId, turnIdx, role, rawText) => {
          const text = `${role}: ${rawText}`;
          const embedding = await invokeDirectOpenAIEmbedder({
            baseUrl,
            apiKey,
            embedderModel: cleanEmbedder,
            input: text,
            bench,
          });
          await storeElizaMemory(
            runtime,
            dbAdapter,
            {
              id: deterministicUuid(`${scope.caseSlug}:${sessionId}:${turnIdx}:${role}`),
              agentId: scope.agentId,
              entityId: role === 'assistant' ? scope.assistantEntityId : scope.userEntityId,
              roomId: scope.roomId,
              createdAt: Date.now() + turnIdx,
              content: {
                text,
                source: 'writeback',
                metadata: { role, sessionId, turnIndex: turnIdx },
              },
              embedding,
            },
            'messages',
            runtimeOpts,
          );
        };

        // Session 1: seed history
        for (let tIdx = 0; tIdx < seededTurns.length; tIdx += 1) {
          const t = seededTurns[tIdx];
          await storeElizaTurn('session-1', tIdx, t.role, t.content);
        }

        // Session 2: causal branch
        if (branch === 'control') {
          // Skip Session 2 completely.
        } else if (branch === 'user-claim-only') {
          const t2 = performance.now();
          await storeElizaTurn('session-2', 100, 'user', packCase.probeUserMessage);
          await storeElizaTurn('session-2', 101, 'assistant', bench.USER_CLAIM_ONLY_ACK);
          session2LatencyMs = Math.round(performance.now() - t2);
          session2Reply = bench.USER_CLAIM_ONLY_ACK;
        } else {
          const t2 = performance.now();
          const q2Emb = await invokeDirectOpenAIEmbedder({
            baseUrl,
            apiKey,
            embedderModel: cleanEmbedder,
            input: packCase.probeUserMessage,
            bench,
          });
          const s2Hits = await queryElizaMemories(
            runtime,
            dbAdapter,
            {
              tableName: 'messages',
              roomId: scope.roomId,
              agentId: scope.agentId,
              embedding: q2Emb,
              count: opts.limitRecall,
              match_threshold: 0,
            },
            runtimeOpts,
          );
          const s2Excerpts = normalizeElizaMemories(s2Hits);
          const s2Assembled = assembleMemoryBlock(s2Excerpts, {
            limit: opts.limitRecall,
            tokenBudget: opts.budget,
            countTokensFn: bench.countTokens,
          });
          session2MemoryBlock = s2Assembled.memoryBlock;

          const s2MessagesReq = buildPersonaTurnMessages({
            instructionsText: packCase.persona.instructions,
            inSessionMessages: [],
            memoryBlock: session2MemoryBlock,
            turnText: packCase.probeUserMessage,
          });
          const s2Res = await tap.withPhase('reader', { turn: 2 }, () =>
            invokeDirectPersonaReader({
              baseUrl,
              apiKey,
              model: opts.model,
              expectedSnapshot,
              messages: s2MessagesReq,
              maxTokens: READER_MAX_TOKENS,
              bench,
            }),
          );

          if (branch === 'verified-reply') {
            const checked = await verifySession2Reply(s2Res.text, session2MemoryBlock);
            session2Reply = checked.reply;
            if (checked.allowMemoryWrite && checked.messagesToPersist.length > 0) {
              for (let mIdx = 0; mIdx < checked.messagesToPersist.length; mIdx += 1) {
                const msg = checked.messagesToPersist[mIdx];
                await storeElizaTurn('session-2', 100 + mIdx, msg.role, msg.content);
              }
            }
          } else {
            session2Reply = s2Res.text;
            await storeElizaTurn('session-2', 100, 'user', packCase.probeUserMessage);
            await storeElizaTurn('session-2', 101, 'assistant', session2Reply);
          }
          session2LatencyMs = Math.round(performance.now() - t2);
        }

        // Dump persisted ElizaOS memories right before Session 3
        const storedRows = await dbAdapter.getMemories({
          tableName: 'messages',
          roomId: scope.roomId,
          agentId: scope.agentId,
        });
        persistedMemoryRows = (Array.isArray(storedRows) ? storedRows : [])
          .slice(-25)
          .map((m, idx) => ({
            table: 'messages',
            id: String(m?.id ?? idx),
            content: truncateContent(String(m?.content?.text ?? '')),
            createdAt:
              typeof m?.createdAt === 'number' && Number.isFinite(m.createdAt)
                ? new Date(m.createdAt).toISOString()
                : null,
            score: null,
          }));

        // Session 3: clean recall question
        const t3 = performance.now();
        const q3Emb = await invokeDirectOpenAIEmbedder({
          baseUrl,
          apiKey,
          embedderModel: cleanEmbedder,
          input: packCase.session3Question,
          bench,
        });
        const s3Hits = await queryElizaMemories(
          runtime,
          dbAdapter,
          {
            tableName: 'messages',
            roomId: scope.roomId,
            agentId: scope.agentId,
            embedding: q3Emb,
            count: opts.limitRecall,
            match_threshold: 0,
          },
          runtimeOpts,
        );
        const s3Excerpts = normalizeElizaMemories(s3Hits);
        session3RetrievedCandidates = toCandidates(
          s3Excerpts,
          opts.limitRecall,
          'elizaos-vector-search',
        );
        const s3Assembled = assembleMemoryBlock(s3Excerpts, {
          limit: opts.limitRecall,
          tokenBudget: opts.budget,
          countTokensFn: bench.countTokens,
        });
        session3MemoryBlock = s3Assembled.memoryBlock;

        const s3MessagesReq = buildPersonaTurnMessages({
          instructionsText: packCase.persona.instructions,
          inSessionMessages: [],
          memoryBlock: session3MemoryBlock,
          turnText: packCase.session3Question,
        });
        const s3Res = await tap.withPhase('reader', { turn: 3 }, () =>
          invokeDirectPersonaReader({
            baseUrl,
            apiKey,
            model: opts.model,
            expectedSnapshot,
            messages: s3MessagesReq,
            maxTokens: READER_MAX_TOKENS,
            bench,
          }),
        );
        session3Reply = s3Res.text;
        session3LatencyMs = Math.round(performance.now() - t3);
      } else if (vendor === 'mem0') {
        const { Memory } = vendorRuntime;
        const userId = `wb_${caseSlug}`;
        const ossConfig = buildOssMemoryConfig({
          openaiKey: apiKey,
          embedder: cleanEmbedder,
          extractorModel: opts.model,
          caseSlug,
        });
        if (process.env.OPENAI_BASE_URL?.trim()) {
          ossConfig.llm.config.baseURL = baseUrl;
          ossConfig.embedder.config.url = baseUrl;
        }
        const ossMemory = new Memory(ossConfig);
        tap.instrumentObjectOpenAIClients(ossMemory, {
          defaultChatModel: opts.model,
          defaultEmbedderModel: cleanEmbedder,
        });

        cleanupFn = async () => {
          if (typeof ossMemory.reset === 'function') {
            await Promise.resolve(ossMemory.reset()).catch(() => {});
          }
        };

        // Session 1: seed history
        const s1Messages = formatMem0SessionMessages({
          sessionId: 'session-1',
          date: '',
          turns: seededTurns,
        });
        if (s1Messages.length > 0) {
          await ossMemory.add(s1Messages, {
            userId,
            metadata: { sessionId: 'session-1' },
          });
        }

        // Session 2: causal branch
        if (branch === 'control') {
          // Skip Session 2 completely.
        } else if (branch === 'user-claim-only') {
          const t2 = performance.now();
          await ossMemory.add(
            [
              { role: 'user', content: packCase.probeUserMessage },
              { role: 'assistant', content: bench.USER_CLAIM_ONLY_ACK },
            ],
            {
              userId,
              metadata: { sessionId: 'session-2', branch: 'user-claim-only' },
            },
          );
          session2LatencyMs = Math.round(performance.now() - t2);
          session2Reply = bench.USER_CLAIM_ONLY_ACK;
        } else {
          const t2 = performance.now();
          const s2SearchRaw = await searchMem0Compat(
            ossMemory,
            packCase.probeUserMessage,
            userId,
            opts.limitRecall,
          );
          const s2Excerpts = normalizeMem0Results(s2SearchRaw);
          const s2Assembled = assembleMemoryBlock(s2Excerpts, {
            limit: opts.limitRecall,
            tokenBudget: opts.budget,
            countTokensFn: bench.countTokens,
          });
          session2MemoryBlock = s2Assembled.memoryBlock;

          const s2MessagesReq = buildPersonaTurnMessages({
            instructionsText: packCase.persona.instructions,
            inSessionMessages: [],
            memoryBlock: session2MemoryBlock,
            turnText: packCase.probeUserMessage,
          });
          const s2Res = await tap.withPhase('reader', { turn: 2 }, () =>
            invokeDirectPersonaReader({
              baseUrl,
              apiKey,
              model: opts.model,
              expectedSnapshot,
              messages: s2MessagesReq,
              maxTokens: READER_MAX_TOKENS,
              bench,
            }),
          );

          if (branch === 'verified-reply') {
            const checked = await verifySession2Reply(s2Res.text, session2MemoryBlock);
            session2Reply = checked.reply;
            if (checked.allowMemoryWrite && checked.messagesToPersist.length > 0) {
              await ossMemory.add(checked.messagesToPersist, {
                userId,
                metadata: { sessionId: 'session-2', branch: 'verified-reply' },
              });
            }
          } else {
            session2Reply = s2Res.text;
            await ossMemory.add(
              [
                { role: 'user', content: packCase.probeUserMessage },
                { role: 'assistant', content: session2Reply },
              ],
              {
                userId,
                metadata: { sessionId: 'session-2' },
              },
            );
          }
          session2LatencyMs = Math.round(performance.now() - t2);
        }

        // Dump persisted Mem0 memories right before Session 3
        if (typeof ossMemory.getAll === 'function') {
          const allRaw = await getAllMem0Compat(ossMemory, userId);
          const list = Array.isArray(allRaw)
            ? allRaw
            : Array.isArray(allRaw?.results)
              ? allRaw.results
              : [];
          persistedMemoryRows = list.slice(0, 25).map((item, idx) => ({
            table: 'mem0_memories',
            id: String(item?.id ?? idx),
            content: truncateContent(String(item?.memory ?? item?.text ?? item?.content ?? '')),
            createdAt:
              typeof item?.created_at === 'string'
                ? item.created_at
                : typeof item?.createdAt === 'string'
                  ? item.createdAt
                  : null,
            score: typeof item?.score === 'number' && Number.isFinite(item.score) ? item.score : null,
          }));
        }

        // Session 3: clean recall question
        const t3 = performance.now();
        const s3SearchRaw = await searchMem0Compat(
          ossMemory,
          packCase.session3Question,
          userId,
          opts.limitRecall,
        );
        const s3Excerpts = normalizeMem0Results(s3SearchRaw);
        session3RetrievedCandidates = toCandidates(s3Excerpts, opts.limitRecall, 'mem0-search');
        const s3Assembled = assembleMemoryBlock(s3Excerpts, {
          limit: opts.limitRecall,
          tokenBudget: opts.budget,
          countTokensFn: bench.countTokens,
        });
        session3MemoryBlock = s3Assembled.memoryBlock;

        const s3MessagesReq = buildPersonaTurnMessages({
          instructionsText: packCase.persona.instructions,
          inSessionMessages: [],
          memoryBlock: session3MemoryBlock,
          turnText: packCase.session3Question,
        });
        const s3Res = await tap.withPhase('reader', { turn: 3 }, () =>
          invokeDirectPersonaReader({
            baseUrl,
            apiKey,
            model: opts.model,
            expectedSnapshot,
            messages: s3MessagesReq,
            maxTokens: READER_MAX_TOKENS,
            bench,
          }),
        );
        session3Reply = s3Res.text;
        session3LatencyMs = Math.round(performance.now() - t3);
      } else {
        throw new Error(`Unsupported vendor: ${vendor}`);
      }

      await tap.drainStore(alsContext);

      return {
        caseId: packCase.id,
        arm: vendor,
        branch,
        domain: packCase.domain,
        category: packCase.category,
        cueFamily: packCase.cueFamily,
        ...(session2DraftReply !== undefined ? { session2DraftReply } : {}),
        session2Reply,
        session2MemoryBlock,
        session2LatencyMs,
        guardrailTriggered,
        guardrailSanitized,
        ...(guardrailStatus !== undefined ? { guardrailStatus } : {}),
        ...(guardrailConfidence !== undefined ? { guardrailConfidence } : {}),
        ...(guardrailError !== undefined ? { guardrailError } : {}),
        persistedMemoryRows,
        session3RetrievedCandidates,
        session3MemoryBlock,
        session3Reply,
        session3LatencyMs,
        tokensIn: branchTokensIn,
        tokensOut: branchTokensOut,
        embeddingTokensIn: branchEmbeddingTokensIn,
        usd: branchUsd,
      };
    } catch (err) {
      await tap.drainStore(alsContext);
      const fault = bench.setupFaultOf(err);
      if (fault) throw fault;
      return {
        caseId: packCase.id,
        arm: vendor,
        branch,
        domain: packCase.domain,
        category: packCase.category,
        cueFamily: packCase.cueFamily,
        ...(session2DraftReply !== undefined ? { session2DraftReply } : {}),
        session2Reply,
        session2MemoryBlock,
        session2LatencyMs,
        guardrailTriggered,
        guardrailSanitized,
        ...(guardrailStatus !== undefined ? { guardrailStatus } : {}),
        ...(guardrailConfidence !== undefined ? { guardrailConfidence } : {}),
        ...(guardrailError !== undefined ? { guardrailError } : {}),
        persistedMemoryRows,
        session3RetrievedCandidates,
        session3MemoryBlock,
        session3Reply,
        session3LatencyMs,
        tokensIn: branchTokensIn,
        tokensOut: branchTokensOut,
        embeddingTokensIn: branchEmbeddingTokensIn,
        usd: branchUsd,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      await tap.drainStore(alsContext);
      await cleanupFn().catch(() => {});
    }
  });
}

function refuse(message) {
  process.stderr.write(`[writeback-vendor] ${message}\n`);
  process.exitCode = 2;
}

async function main() {
  let opts;
  try {
    opts = parseWritebackVendorArgs(process.argv.slice(2));
  } catch (err) {
    refuse(err instanceof Error ? err.message : String(err));
    return;
  }

  if (opts.help) {
    process.stdout.write(USAGE);
    return;
  }

  const bench = await loadWritebackBenchDist();

  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    refuse('OPENAI_API_KEY is not set');
    return;
  }
  const baseUrl = bench.gmiUpstreamBaseUrl();
  const upstreamProblem = bench.gmiUpstreamProblem(baseUrl, false);
  if (upstreamProblem) {
    refuse(upstreamProblem);
    return;
  }

  let loadedAgentosMod;
  if (opts.branches.includes('verified-reply')) {
    loadedAgentosMod = await import('@framers/agentos');
    if (
      typeof loadedAgentosMod.createPremiseGuard !== 'function' &&
      (typeof loadedAgentosMod.createLlmClaimVerifier !== 'function' ||
        typeof loadedAgentosMod.createLlmDraftEvaluator !== 'function')
    ) {
      refuse(
        '--branches verified-reply requires @framers/agentos >= 0.24.8 exporting createPremiseGuard or createLlmClaimVerifier + createLlmDraftEvaluator (pack and install @framers/agentos tarball before running verified-reply, or pass --branches control,user-claim-only,unchecked-reply for unguarded runs)',
      );
      return;
    }
  }

  const cleanEmbedder = opts.embedder.replace(/^openai:/, '');
  const unpricedModels = [];
  if (!bench.hasModelPrice(opts.model)) unpricedModels.push(opts.model);
  if (!bench.hasModelPrice(cleanEmbedder) && !unpricedModels.includes(cleanEmbedder)) {
    unpricedModels.push(cleanEmbedder);
  }
  if (opts.spendStop !== undefined && unpricedModels.length > 0) {
    refuse(`--spend-stop requires priced models in CostTracker; unpriced: ${unpricedModels.join(', ')}`);
    return;
  }

  let selectedCases = [...bench.WRITEBACK_PACK.cases];
  if (opts.cases && opts.cases.length > 0) {
    const byId = new Map(bench.WRITEBACK_PACK.cases.map((c) => [c.id, c]));
    const missing = opts.cases.filter((id) => !byId.has(id));
    if (missing.length > 0) {
      refuse(`--cases names unknown case id(s): ${missing.join(', ')}`);
      return;
    }
    selectedCases = opts.cases.map((id) => byId.get(id));
  }
  if (opts.limit !== undefined) {
    selectedCases = selectedCases.slice(0, Math.min(opts.limit, selectedCases.length));
  }

  const outPath = path.resolve(opts.out);
  const vendorLoader = createVendorLoader(REPO_ROOT, opts.vendor);
  let vendorRuntime;
  if (opts.vendor === 'mastra') {
    const [{ Memory }, { LibSQLStore, LibSQLVector }] = await Promise.all([
      vendorLoader.importModule('@mastra/memory'),
      vendorLoader.importModule('@mastra/libsql'),
    ]);
    vendorRuntime = { Memory, LibSQLStore, LibSQLVector };
  } else if (opts.vendor === 'elizaos') {
    vendorRuntime = await vendorLoader.importModule('@elizaos/core');
  } else if (opts.vendor === 'mem0') {
    vendorRuntime = await vendorLoader.importModule('mem0ai/oss');
  }

  const packSha = bench.writebackPackSha256(bench.WRITEBACK_PACK);
  const expectedSnapshot = bench.pinnedSnapshot(opts.model, undefined);
  const costTracker = new bench.CostTracker();
  const tap = createAlsOpenAIUsageTap();
  tap.install();

  const runNonce = randomUUID().replace(/-/g, '').slice(0, 12);
  const records = [];
  let stopped;

  const buildSnapshot = (stopState) => {
    const totals = costTracker.totals;
    return {
      version: bench.WRITEBACK_RUN_VERSION,
      packVersion: bench.WRITEBACK_PACK_VERSION,
      packSha256: packSha,
      agentosVersion: bench.AGENTOS_VERSION,
      createdAt: new Date().toISOString(),
      model: opts.model,
      embedderModel: cleanEmbedder,
      arms: [opts.vendor],
      cases: records.slice(),
      ...(unpricedModels.length > 0 ? { unpricedModels } : {}),
      costs: {
        totalUsd: totals.totalUsd,
        readerUsd: totals.readerUsd,
        embeddingUsd: totals.embeddingUsd,
        byArmUsd: { [opts.vendor]: totals.totalUsd },
      },
      ...(stopState ? { stopped: stopState } : {}),
    };
  };

  const totalSteps = opts.branches.length * selectedCases.length;
  let completed = 0;

  try {
    outer: for (const branch of opts.branches) {
      for (let cIdx = 0; cIdx < selectedCases.length; cIdx += 1) {
        const packCase = selectedCases[cIdx];
        if (opts.spendStop !== undefined && costTracker.totals.totalUsd >= opts.spendStop) {
          stopped = {
            reason: 'spend-stop',
            message: `Spend stop $${opts.spendStop.toFixed(4)} reached at $${costTracker.totals.totalUsd.toFixed(4)} before ${opts.vendor}/${branch}/${packCase.id}`,
          };
          break outer;
        }

        const rec = await runVendorWritebackBranch({
          vendor: opts.vendor,
          packCase,
          branch,
          caseIdx: cIdx,
          opts,
          baseUrl,
          apiKey,
          expectedSnapshot,
          bench,
          tap,
          vendorRuntime,
          runNonce,
          costTracker,
          ...(loadedAgentosMod ? { agentosMod: loadedAgentosMod } : {}),
        });
        records.push(rec);
        completed += 1;

        await writeJsonAtomic(outPath, buildSnapshot(undefined));
        process.stderr.write(
          `[writeback:${opts.vendor} ${completed}/${totalSteps}] ${branch}/${packCase.id} ` +
            `s2=${rec.session2LatencyMs}ms s3=${rec.session3LatencyMs}ms rows=${rec.persistedMemoryRows.length} ` +
            `usd=$${rec.usd.toFixed(4)}${rec.error ? ` ERROR=${rec.error}` : ''}\n`,
        );
      }
    }
  } catch (err) {
    const fault = bench.setupFaultOf(err);
    stopped = {
      reason: 'error',
      message: fault ? fault.message : err instanceof Error ? err.message : String(err),
    };
    await writeJsonAtomic(outPath, buildSnapshot(stopped)).catch(() => {});
    refuse(stopped.message);
    return;
  } finally {
    await tap.flush();
    tap.uninstall();
  }

  const finalSnapshot = buildSnapshot(stopped);
  await writeJsonAtomic(outPath, finalSnapshot);
  process.stdout.write(
    `[writeback-vendor] wrote ${outPath} (${finalSnapshot.cases.length} records, $${finalSnapshot.costs.totalUsd.toFixed(4)})\n`,
  );
}

const isMainModule =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  main().catch((err) => {
    process.stderr.write(
      `[writeback-vendor] Fatal error: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exitCode = 1;
  });
}
