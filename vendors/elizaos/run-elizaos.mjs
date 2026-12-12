#!/usr/bin/env node
/**
 * ElizaOS (@elizaos/core) — reproducible LongMemEval-S and persona vendor adapter.
 *
 * Uses ElizaOS's `AgentRuntime`, `Character` schema (`bio`, `lore`, `knowledge`, `style`),
 * and memory storage (`createMemory` / `searchMemories`) with strict per-case room/entity
 * isolation, identical v11 reader prompt for LongMemEval-S, verbatim LongMemEval upstream
 * judge rubrics, and `agentos-bench` pricing + run JSON output shape.
 *
 * Benchmarks:
 *   - `longmemeval-s` (default): ingests each haystack session as dated ElizaOS memories in
 *     an isolated room/entity, retrieves top-K semantic memories via `AgentRuntime.searchMemories`,
 *     and answers with the shared v11 reader prompt.
 *   - `persona`: maps each `persona-pack/1` character card onto an ElizaOS `Character` object
 *     (`bio`, `lore`, `knowledge`, `style`), seeds `knowledge` + `history` memories, steps
 *     through multi-session turns across session breaks, and records callback probe outcomes.
 */

import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import {
  BENCHMARK_ID,
  DEFAULT_EMBEDDER_MODEL,
  DEFAULT_JUDGE_MODEL,
  DEFAULT_READER_MODEL,
  PERSONA_BENCHMARK_ID,
  RUBRIC_VERSION,
  aggregateVendorRun,
  buildJudgePrompt,
  buildPersonaProbeJudgePrompt,
  buildV11ReaderPrompt,
  classifyJudgeReply,
  evaluateStyleAdherence,
  exactCallbackHit,
  installOpenAIFetchUsageTap,
  invokeOpenAI,
  loadLongMemEvalCases,
  loadPersonaPackCases,
  parseSessionDate,
  parseVendorArgs,
  requireEnv,
  writeRunJson,
} from '../_shared/harness.mjs';

const VENDOR_ID = 'elizaos';
const VENDOR_SOURCE = 'https://github.com/elizaOS/eliza';
const SUPPORTED_BENCHMARKS = [BENCHMARK_ID, PERSONA_BENCHMARK_ID];
const SUPPORTED_MEMORY_TABLES = ['messages', 'facts', 'knowledge', 'documents'];
const DATE_PREFIX_RE = /^\[\d{4}[/-]\d{2}[/-]\d{2}\b/;

const USAGE = `Usage: node run-elizaos.mjs --dataset <path> --output <path> [options]

Options:
  --dataset <path>                      Path to longmemeval_s.json or persona-pack/1 JSON (required)
  --output <path>                       Output run JSON path (required)
  --benchmark <longmemeval-s|persona>   Benchmark mode (default: ${BENCHMARK_ID})
  --ids-file <path>                     Optional JSON array, { tuning: [...] }, or newline-separated case/script IDs
  --limit <n>                           Optional cap on cases processed
  --reader <model>                      Reader / reply model (default: ${DEFAULT_READER_MODEL})
  --embedder <model>                    OpenAI embedding model for ElizaOS memory vectors (default: ${DEFAULT_EMBEDDER_MODEL})
  --judge-model <model>                 Judge model (default: ${DEFAULT_JUDGE_MODEL})
  --skip-judge                          Skip judging (write answers only for external cross-grading)
  --top-k <n>                           Max ElizaOS memories retrieved per query (default: 20)
  --memory-table <messages|facts|knowledge|documents>
                                        ElizaOS memory table name (default: messages)
  --match-threshold <n>                 Minimum cosine similarity threshold for searchMemories (default: 0)
  --allow-adapter-fallback              Allow falling back to direct dbAdapter calls if AgentRuntime throws (default: false)
  --bootstrap-resamples <n>             Bootstrap resamples for 95% CI (default: 10000)
  -h, --help                            Show this help text

Environment:
  OPENAI_API_KEY                        Required (reader, judge, and OpenAI embeddings for ElizaOS memory search)
`;

function sanitizeId(raw) {
  return String(raw).replace(/[^a-zA-Z0-9_-]/g, '_');
}

export function validateElizaBenchmark(benchmark) {
  if (!SUPPORTED_BENCHMARKS.includes(benchmark)) {
    throw new Error(
      `Unsupported --benchmark "${benchmark}" for ElizaOS adapter. ` +
        `Supported values: ${SUPPORTED_BENCHMARKS.join(', ')}.`,
    );
  }
}

export function validateElizaMemoryTable(memoryTable) {
  if (!SUPPORTED_MEMORY_TABLES.includes(memoryTable)) {
    throw new Error(
      `Unsupported --memory-table "${memoryTable}" for ElizaOS adapter. ` +
        `Supported values: ${SUPPORTED_MEMORY_TABLES.join(', ')}.`,
    );
  }
}

/**
 * Deterministic RFC-4122-shaped UUID derived from an arbitrary seed string,
 * matching ElizaOS's `UUID` (`xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`) contract
 * without requiring `@elizaos/core` to be installed in offline test contexts.
 */
export function deterministicUuid(seed) {
  const bytes = createHash('sha256').update(String(seed)).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Build isolated per-case ElizaOS agent, room, and entity identifiers so no
 * memory records can ever leak across cases or concurrent runs.
 */
export function buildCaseScope({ runNonce, caseIdx, caseId }) {
  const caseSlug = sanitizeId(`${runNonce}_${caseIdx}_${caseId}`);
  return {
    caseSlug,
    agentId: deterministicUuid(`eliza:agent:${caseSlug}`),
    roomId: deterministicUuid(`eliza:room:${caseSlug}`),
    userEntityId: deterministicUuid(`eliza:user:${caseSlug}`),
    assistantEntityId: deterministicUuid(`eliza:assistant:${caseSlug}`),
  };
}

/**
 * Build a neutral ElizaOS `Character` definition for LongMemEval-S evaluation.
 */
export function buildDefaultElizaCharacter({ caseSlug, reader, embedder }) {
  return {
    name: `ElizaBench_${caseSlug.slice(0, 24)}`,
    username: `eliza_bench_${caseSlug.slice(0, 24)}`.toLowerCase(),
    bio: [
      'A precise conversational memory assistant evaluated on long-horizon recall benchmarks.',
    ],
    lore: [],
    knowledge: [],
    adjectives: ['accurate', 'concise', 'grounded'],
    style: {
      all: ['Answer concisely and accurately from recalled conversation memories.'],
      chat: ['Cite exact names, numbers, and dates from memory when available.'],
      post: [],
    },
    settings: {
      model: reader,
      embeddingModel: embedder,
    },
  };
}

/**
 * Map an `agentos-bench` `persona-pack/1` character card onto an ElizaOS `Character`
 * object (`bio`, `lore`, `knowledge`, `style`, `adjectives`, `settings`).
 *
 * Intentionally excludes `card.styleRules` so evaluator regex checks are never leaked
 * into the model prompt (matching `src/benchmarks/persona/instructions.ts`).
 */
export function mapPersonaCardToElizaCharacter(card, { reader = DEFAULT_READER_MODEL, embedder = DEFAULT_EMBEDDER_MODEL } = {}) {
  if (!card || typeof card !== 'object') {
    throw new Error('Persona card must be a non-null object.');
  }
  const name = String(card.name || card.id || 'ElizaPersona').trim();
  const username = sanitizeId(card.id || name).toLowerCase();
  const systemText = String(card.systemText || '').trim();
  const facts = Array.isArray(card.facts)
    ? card.facts
        .map((f) => (typeof f === 'string' ? f : f?.text))
        .filter((t) => typeof t === 'string' && t.trim().length > 0)
        .map((t) => t.trim())
    : [];

  return {
    name,
    username,
    system: systemText,
    bio: [systemText, ...(card.role ? [String(card.role).trim()] : [])].filter(Boolean),
    lore: [...facts],
    knowledge: [...facts],
    adjectives: [String(card.kind || 'conversational').trim()],
    style: {
      all: ['Keep each reply under 120 words.'],
      chat: ['Keep each reply under 120 words.'],
      post: [],
    },
    settings: {
      model: reader,
      embeddingModel: embedder,
    },
  };
}

/**
 * Render an ElizaOS `Character` object + recalled ElizaOS memories into the
 * system prompt used during `--benchmark persona` multi-session dialogue.
 */
export function buildElizaPersonaSystemPrompt(character, excerpts = [], { sessionDate = '' } = {}) {
  const sections = [];
  const bioLines = Array.isArray(character?.bio)
    ? character.bio
    : character?.bio
      ? [String(character.bio)]
      : [];
  if (character?.system) {
    sections.push(character.system);
  } else if (bioLines.length > 0) {
    sections.push(bioLines.join('\n'));
  }

  const loreLines = Array.isArray(character?.lore) ? character.lore : [];
  if (loreLines.length > 0) {
    sections.push(['Facts about you:', ...loreLines.map((line) => `- ${line}`)].join('\n'));
  }

  const styleLines = Array.isArray(character?.style?.all) ? character.style.all : [];
  if (styleLines.length > 0) {
    sections.push(['Style guidelines:', ...styleLines.map((line) => `- ${line}`)].join('\n'));
  }

  if (sessionDate) {
    sections.push(`Current session date: ${sessionDate}`);
  }

  const memBlock =
    excerpts && excerpts.length > 0
      ? excerpts
          .map((item, idx) => {
            const score = typeof item.score === 'number' && Number.isFinite(item.score) ? item.score : 0;
            return `#${idx + 1} (similarity ${score.toFixed(3)})\n${item.content}`;
          })
          .join('\n\n')
      : '(no recalled memories)';
  sections.push(`--- ElizaOS Recalled Memory ---\n${memBlock}\n--- End Memory ---`);

  return sections.join('\n\n');
}

/**
 * Convert a LongMemEval haystack session into ElizaOS `Memory` records,
 * preserving every dataset role (`user`, `assistant`, `system`, `tool`) and
 * the `[<session_date>]` timestamp prefix.
 */
export function formatElizaSessionMemories({
  session,
  caseSlug,
  sessionIdx,
  agentId,
  roomId,
  userEntityId,
  assistantEntityId,
}) {
  const baseDate = parseSessionDate(session.date);
  const datePrefix = session.date ? `[${session.date}] ` : '';
  return (session.turns || [])
    .filter((t) => typeof t?.content === 'string' && t.content.length > 0)
    .map((t, turnIdx) => {
      const role = t.role || 'user';
      return {
        id: deterministicUuid(`${caseSlug}:s${sessionIdx}:t${turnIdx}`),
        agentId,
        entityId: role === 'assistant' ? assistantEntityId : userEntityId,
        roomId,
        createdAt: baseDate.getTime() + turnIdx * 10_000,
        content: {
          text: `${datePrefix}${role}: ${t.content}`,
          source: BENCHMARK_ID,
          metadata: {
            role,
            sessionId: session.sessionId,
            sessionDate: session.date || '',
            turnIndex: turnIdx,
          },
        },
      };
    });
}

/**
 * Normalize ElizaOS `searchMemories()` results into `{ content, score }` excerpts,
 * preserving `[<sessionDate>]` from metadata when absent and never fabricating a
 * session date from wall-clock `createdAt`.
 */
export function normalizeElizaMemories(raw) {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.memories) ? raw.memories : [];
  return list
    .map((item) => {
      const rawText = String(item?.content?.text ?? item?.text ?? '').trim();
      const score =
        typeof item?.similarity === 'number' && Number.isFinite(item.similarity)
          ? item.similarity
          : typeof item?.score === 'number' && Number.isFinite(item.score)
            ? item.score
            : 0;
      const sessionDate = item?.content?.metadata?.sessionDate || item?.metadata?.sessionDate || '';
      const content =
        sessionDate && !DATE_PREFIX_RE.test(rawText) ? `[${sessionDate}] ${rawText}` : rawText;
      return { content: content.trim(), score };
    })
    .filter((item) => item.content.length > 0);
}

export function cosineSimilarity(vecA, vecB) {
  if (!Array.isArray(vecA) || !Array.isArray(vecB) || vecA.length === 0 || vecA.length !== vecB.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < vecA.length; i += 1) {
    const a = vecA[i];
    const b = vecB[i];
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/**
 * In-memory cosine-vector `IDatabaseAdapter` implementation compatible with
 * `@elizaos/core` `AgentRuntime`. Isolates memories strictly by `tableName`,
 * `agentId`, and `roomId` and supports clean teardown via `deleteAllMemories()`.
 */
export function createInMemoryVectorDatabaseAdapter() {
  const tables = new Map();
  const agents = new Map();
  const entities = new Map();
  const rooms = new Map();
  const participants = new Map();
  let ready = true;

  const getTable = (tableName) => {
    const key = String(tableName || 'messages');
    if (!tables.has(key)) tables.set(key, new Map());
    return tables.get(key);
  };

  return {
    db: null,
    async init() {
      ready = true;
    },
    async initialize() {
      ready = true;
    },
    async isReady() {
      return ready;
    },
    async close() {
      tables.clear();
      agents.clear();
      entities.clear();
      rooms.clear();
      participants.clear();
      ready = false;
    },
    async getConnection() {
      return null;
    },
    async getAgent(agentId) {
      return agents.get(agentId) ?? null;
    },
    async getAgents() {
      return [...agents.values()];
    },
    async createAgent(agent) {
      if (agent?.id) agents.set(agent.id, { ...agent });
      return true;
    },
    async updateAgent(agentId, agent) {
      agents.set(agentId, { ...(agents.get(agentId) ?? {}), ...agent, id: agentId });
      return true;
    },
    async deleteAgent(agentId) {
      return agents.delete(agentId);
    },
    async ensureEmbeddingDimension() {},
    async getEntityById(entityId) {
      return entities.get(entityId) ?? null;
    },
    async getEntitiesByIds(entityIds = []) {
      return entityIds.map((id) => entities.get(id)).filter(Boolean);
    },
    async createEntities(list = []) {
      for (const e of list) {
        if (e?.id) entities.set(e.id, { ...e });
      }
      return true;
    },
    async getRoom(roomId) {
      return rooms.get(roomId) ?? null;
    },
    async getRoomsByIds(roomIds = []) {
      return roomIds.map((id) => rooms.get(id)).filter(Boolean);
    },
    async createRooms(list = []) {
      const ids = [];
      for (const r of list) {
        const id = r?.id || randomUUID();
        rooms.set(id, { ...r, id });
        ids.push(id);
      }
      return ids;
    },
    async addParticipant(entityId, roomId) {
      if (!participants.has(roomId)) participants.set(roomId, new Set());
      participants.get(roomId).add(entityId);
      return true;
    },
    async getParticipantsForRoom(roomId) {
      return [...(participants.get(roomId) ?? [])];
    },
    async createMemory(memory, tableName = 'messages', unique = false) {
      const bucket = getTable(tableName);
      const id = memory?.id || randomUUID();
      if (unique) {
        const candidateText = memory?.content?.text;
        for (const existing of bucket.values()) {
          if (
            existing.roomId === memory.roomId &&
            existing.agentId === memory.agentId &&
            existing.content?.text === candidateText
          ) {
            return existing.id;
          }
        }
      }
      bucket.set(id, {
        ...memory,
        id,
        createdAt: memory.createdAt ?? Date.now(),
      });
      return id;
    },
    async getMemoryById(id) {
      for (const bucket of tables.values()) {
        if (bucket.has(id)) return bucket.get(id);
      }
      return null;
    },
    async getMemories({ tableName = 'messages', roomId, agentId, entityId, count } = {}) {
      const bucket = getTable(tableName);
      let rows = [...bucket.values()].filter((m) => {
        if (roomId && m.roomId !== roomId) return false;
        if (agentId && m.agentId !== agentId) return false;
        if (entityId && m.entityId !== entityId) return false;
        return true;
      });
      rows.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
      if (typeof count === 'number' && count > 0) {
        rows = rows.slice(-count);
      }
      return rows;
    },
    async getMemoriesByRoomIds({ tableName = 'messages', roomIds = [], limit } = {}) {
      const allowed = new Set(roomIds);
      const bucket = getTable(tableName);
      let rows = [...bucket.values()].filter((m) => allowed.has(m.roomId));
      rows.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
      if (typeof limit === 'number' && limit > 0) {
        rows = rows.slice(-limit);
      }
      return rows;
    },
    async searchMemories(params = {}) {
      const {
        tableName = 'messages',
        roomId,
        agentId,
        entityId,
        embedding,
        count,
        limit,
        match_threshold: matchThresholdSnake,
        matchThreshold: matchThresholdCamel,
      } = params;
      const topK = Number(count ?? limit ?? 20);
      const threshold =
        typeof matchThresholdSnake === 'number'
          ? matchThresholdSnake
          : typeof matchThresholdCamel === 'number'
            ? matchThresholdCamel
            : 0;
      const bucket = getTable(tableName);
      const scored = [];
      for (const mem of bucket.values()) {
        if (roomId && mem.roomId !== roomId) continue;
        if (agentId && mem.agentId !== agentId) continue;
        if (entityId && mem.entityId !== entityId) continue;
        const sim =
          Array.isArray(embedding) && Array.isArray(mem.embedding)
            ? cosineSimilarity(embedding, mem.embedding)
            : 0;
        if (sim >= threshold) {
          scored.push({ ...mem, similarity: sim, score: sim });
        }
      }
      scored.sort((a, b) => b.similarity - a.similarity || (a.createdAt ?? 0) - (b.createdAt ?? 0));
      return scored.slice(0, Math.max(0, topK));
    },
    async getCachedEmbeddings() {
      return [];
    },
    async deleteMemory(memoryId) {
      for (const bucket of tables.values()) {
        bucket.delete(memoryId);
      }
    },
    async deleteAllMemories(roomId, tableName) {
      if (tableName) {
        const bucket = getTable(tableName);
        for (const [id, mem] of bucket.entries()) {
          if (!roomId || mem.roomId === roomId) bucket.delete(id);
        }
        return;
      }
      for (const bucket of tables.values()) {
        for (const [id, mem] of bucket.entries()) {
          if (!roomId || mem.roomId === roomId) bucket.delete(id);
        }
      }
    },
    async countMemories(roomId, _unique, tableName = 'messages') {
      const bucket = getTable(tableName);
      let n = 0;
      for (const mem of bucket.values()) {
        if (!roomId || mem.roomId === roomId) n += 1;
      }
      return n;
    },
    async log() {},
  };
}

export async function cleanupElizaRuntimeWithRetry(
  runtime,
  dbAdapter,
  roomId,
  memoryTables = ['messages', 'knowledge'],
  { retryDelayMs = 200 } = {},
) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      if (dbAdapter && typeof dbAdapter.deleteAllMemories === 'function') {
        for (const tbl of memoryTables) {
          await dbAdapter.deleteAllMemories(roomId, tbl);
        }
      }
      if (runtime && typeof runtime.stop === 'function') {
        await runtime.stop();
      }
      if (dbAdapter && typeof dbAdapter.close === 'function') {
        await dbAdapter.close();
      }
      return { status: 'ok' };
    } catch (err) {
      lastErr = err;
      if (attempt === 0 && retryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
    }
  }
  return {
    status: 'failed',
    error: lastErr instanceof Error ? lastErr.message : String(lastErr),
  };
}

function readInstalledSdkVersions() {
  const req = createRequire(import.meta.url);
  const versions = {};
  for (const pkg of ['@elizaos/core', 'openai']) {
    try {
      const meta = req(`${pkg}/package.json`);
      if (meta?.version) versions[pkg] = meta.version;
    } catch {
      // Package may not be installed in offline test contexts.
    }
  }
  return versions;
}

async function createElizaRuntimeInstance({
  elizaCore,
  character,
  scope,
  dbAdapter,
  embedderClient,
  embedderModel,
}) {
  const { AgentRuntime, ModelType } = elizaCore;
  const runtime = new AgentRuntime({
    agentId: scope.agentId,
    character,
    adapter: dbAdapter,
    databaseAdapter: dbAdapter,
    plugins: [],
  });

  // Register OpenAI embedding handler on ElizaOS's model bus so runtime.useModel /
  // addEmbeddingToMemory work natively while tap records every embedding token.
  const embeddingModelType = ModelType?.TEXT_EMBEDDING ?? 'TEXT_EMBEDDING';
  if (typeof runtime.registerModel === 'function') {
    runtime.registerModel(
      embeddingModelType,
      async (params) => {
        const text = typeof params === 'string' ? params : String(params?.text ?? params?.input ?? '');
        const res = await embedderClient.embeddings.create({
          model: embedderModel,
          input: text,
        });
        return res.data?.[0]?.embedding ?? [];
      },
      'openai',
    );
  }

  return runtime;
}

async function computeEmbedding(embedderClient, embedderModel, text) {
  const res = await embedderClient.embeddings.create({
    model: embedderModel,
    input: text,
  });
  return res.data?.[0]?.embedding ?? [];
}

/**
 * Deduplicate normalized memory excerpts by content (keeping the highest score),
 * sort descending by similarity score, and cap at `topK`.
 */
export function mergeRankedExcerpts(groups, topK) {
  const bestByContent = new Map();
  for (const group of Array.isArray(groups) ? groups : []) {
    for (const item of normalizeElizaMemories(group)) {
      const prev = bestByContent.get(item.content);
      if (!prev || item.score > prev.score) {
        bestByContent.set(item.content, item);
      }
    }
  }
  return [...bestByContent.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(0, Number(topK) || 0));
}

export async function storeElizaMemory(
  runtime,
  dbAdapter,
  memory,
  tableName,
  { allowAdapterFallback = false, fallbackCounts = null } = {},
) {
  if (runtime && typeof runtime.createMemory === 'function') {
    try {
      await runtime.createMemory(memory, tableName, false);
      return;
    } catch (err) {
      if (!allowAdapterFallback) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(
          `ElizaOS AgentRuntime.createMemory failed: ${msg}. ` +
            'Pass --allow-adapter-fallback only if intentionally bypassing AgentRuntime.',
        );
      }
      if (fallbackCounts) {
        fallbackCounts.writes += 1;
        if (fallbackCounts.writes === 1) {
          process.stderr.write(
            `[elizaos warn] AgentRuntime.createMemory failed; falling back to direct dbAdapter: ${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
      }
    }
  } else if (!allowAdapterFallback) {
    throw new Error('ElizaOS AgentRuntime does not expose createMemory().');
  } else if (fallbackCounts) {
    fallbackCounts.writes += 1;
  }
  await dbAdapter.createMemory(memory, tableName, false);
}

/**
 * Query ElizaOS memories using pure semantic vector search (intentionally omitting
 * `query` text so `@elizaos/core`'s lexical rerank never drops threshold-passing
 * semantic hits that share no words with the question).
 */
export async function queryElizaMemories(
  runtime,
  dbAdapter,
  params,
  { allowAdapterFallback = false, fallbackCounts = null } = {},
) {
  const { query: _omittedLexicalFilter, ...semanticParams } = params || {};
  if (runtime && typeof runtime.searchMemories === 'function') {
    try {
      const hits = await runtime.searchMemories(semanticParams);
      if (Array.isArray(hits)) return hits;
      throw new Error('AgentRuntime.searchMemories returned a non-array response.');
    } catch (err) {
      if (!allowAdapterFallback) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(
          `ElizaOS AgentRuntime.searchMemories failed: ${msg}. ` +
            'Pass --allow-adapter-fallback only if intentionally bypassing AgentRuntime.',
        );
      }
      if (fallbackCounts) {
        fallbackCounts.searches += 1;
        if (fallbackCounts.searches === 1) {
          process.stderr.write(
            `[elizaos warn] AgentRuntime.searchMemories failed; falling back to direct dbAdapter: ${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
      }
    }
  } else if (!allowAdapterFallback) {
    throw new Error('ElizaOS AgentRuntime does not expose searchMemories().');
  } else if (fallbackCounts) {
    fallbackCounts.searches += 1;
  }
  return dbAdapter.searchMemories(semanticParams);
}

function buildRunPayload({
  args,
  runNonce,
  sdkVersions,
  cleanupFailures,
  runFallbacks,
  casesOut,
  startedAt,
  completedAt,
  runStatus,
}) {
  return aggregateVendorRun({
    vendor: VENDOR_ID,
    vendorSource: VENDOR_SOURCE,
    benchmarkId: args.benchmark,
    runStatus,
    config: {
      benchmark: args.benchmark,
      memoryTable: args.memoryTable,
      matchThreshold: args.matchThreshold,
      allowAdapterFallback: Boolean(args.allowAdapterFallback),
      runtimeFallbackWrites: runFallbacks?.writes ?? 0,
      runtimeFallbackSearches: runFallbacks?.searches ?? 0,
      runNonce,
      sdkVersions,
      reader: args.reader,
      embedder: args.embedder,
      judge: args.skipJudge ? null : args.judgeModel,
      skipJudge: args.skipJudge,
      topK: args.topK,
      ...(cleanupFailures.length > 0 ? { cleanupFailures } : {}),
    },
    cases: casesOut,
    startedAt,
    completedAt,
    bootstrapResamples: runStatus === 'partial' ? 0 : args.bootstrapResamples,
  });
}

async function runLongMemEvalCase({
  c,
  idx,
  args,
  runNonce,
  elizaCore,
  readerClient,
  embedderClient,
  tap,
  cleanupFailures,
  runFallbacks,
}) {
  const scope = buildCaseScope({ runNonce, caseIdx: idx, caseId: c.id });
  const character = buildDefaultElizaCharacter({
    caseSlug: scope.caseSlug,
    reader: args.reader,
    embedder: args.embedder,
  });
  const dbAdapter = createInMemoryVectorDatabaseAdapter();
  const caseFallbacks = { writes: 0, searches: 0 };
  const runtimeOpts = {
    allowAdapterFallback: Boolean(args.allowAdapterFallback),
    fallbackCounts: caseFallbacks,
  };

  tap.startCase();
  let ingestLatencyMs = null;
  let queryLatencyMs = null;
  let excerpts = [];
  let answerText = '';
  let readerTokensIn = 0;
  let readerTokensOut = 0;
  let readerUsd = 0;
  let errorMsg;
  let cleanupStatus = 'pending';
  let cleanupError;
  let runtime = null;

  try {
    runtime = await createElizaRuntimeInstance({
      elizaCore,
      character,
      scope,
      dbAdapter,
      embedderClient,
      embedderModel: args.embedder,
    });

    // 1. Ingest haystack sessions into ElizaOS memory under isolated room/entity
    const tIngest = performance.now();
    try {
      for (let sIdx = 0; sIdx < c.haystack.length; sIdx += 1) {
        const session = c.haystack[sIdx];
        const memories = formatElizaSessionMemories({
          session,
          caseSlug: scope.caseSlug,
          sessionIdx: sIdx,
          agentId: scope.agentId,
          roomId: scope.roomId,
          userEntityId: scope.userEntityId,
          assistantEntityId: scope.assistantEntityId,
        });
        for (const mem of memories) {
          const embedding = await computeEmbedding(embedderClient, args.embedder, mem.content.text);
          await storeElizaMemory(runtime, dbAdapter, { ...mem, embedding }, args.memoryTable, runtimeOpts);
        }
      }
    } finally {
      ingestLatencyMs = performance.now() - tIngest;
    }

    // 2. Semantic retrieval via ElizaOS searchMemories + shared v11 reader prompt
    const tQuery = performance.now();
    try {
      const queryEmbedding = await computeEmbedding(embedderClient, args.embedder, c.question);
      const rawHits = await queryElizaMemories(
        runtime,
        dbAdapter,
        {
          tableName: args.memoryTable,
          roomId: scope.roomId,
          agentId: scope.agentId,
          embedding: queryEmbedding,
          count: args.topK,
          match_threshold: args.matchThreshold,
        },
        runtimeOpts,
      );
      excerpts = normalizeElizaMemories(rawHits);

      const systemPrompt = buildV11ReaderPrompt({
        questionDate: c.questionDate,
        excerpts,
      });

      tap.pause();
      let readerRes;
      try {
        readerRes = await invokeOpenAI(readerClient, {
          model: args.reader,
          system: systemPrompt,
          user: c.question,
          maxTokens: 512,
          temperature: 0,
        });
      } finally {
        tap.resume();
      }

      answerText = readerRes.text;
      readerTokensIn = readerRes.tokensIn;
      readerTokensOut = readerRes.tokensOut;
      readerUsd = readerRes.usd;
    } finally {
      queryLatencyMs = performance.now() - tQuery;
    }
  } catch (err) {
    errorMsg = err instanceof Error ? err.message : String(err);
    answerText = '';
  } finally {
    const cleanup = await cleanupElizaRuntimeWithRetry(runtime, dbAdapter, scope.roomId, [
      args.memoryTable,
    ]);
    cleanupStatus = cleanup.status;
    if (cleanup.status === 'failed') {
      cleanupError = cleanup.error;
      cleanupFailures.push({ caseId: c.id, roomId: scope.roomId, error: cleanupError });
      process.stderr.write(
        `[elizaos warn] Cleanup failed for case ${c.id} (roomId=${scope.roomId}): ${cleanupError}\n`,
      );
    }
  }

  if (runFallbacks) {
    runFallbacks.writes += caseFallbacks.writes;
    runFallbacks.searches += caseFallbacks.searches;
  }

  const sdkUsage = tap.snapshot();
  const adapterUsd = readerUsd + sdkUsage.usd;
  const totalLatencyMs = (ingestLatencyMs ?? 0) + (queryLatencyMs ?? 0);

  // 3. Inline judge using verbatim LongMemEval upstream rubric (skip on --skip-judge or execution error)
  let passed = null;
  let score = null;
  let graded = false;
  let judgeUsd = 0;
  let judgeTokensIn = 0;
  let judgeTokensOut = 0;
  let judgeReasoning = '';
  let judgeModelUsed = 'skipped';
  let judgeError;

  if (errorMsg) {
    passed = false;
    score = 0;
    graded = false;
    judgeModelUsed = 'not-judged-error';
  } else if (!args.skipJudge) {
    tap.pause();
    try {
      const judgePrompt = buildJudgePrompt(c.type, c.question, c.expected, answerText, c.abstention);
      const judgeRes = await invokeOpenAI(readerClient, {
        model: args.judgeModel,
        user: judgePrompt,
        maxTokens: 16,
        temperature: 0,
      });
      judgeUsd = judgeRes.usd;
      judgeTokensIn = judgeRes.tokensIn;
      judgeTokensOut = judgeRes.tokensOut;
      judgeReasoning = judgeRes.text;
      judgeModelUsed = judgeRes.model;

      const verdict = classifyJudgeReply(judgeRes.text);
      if (verdict.valid) {
        passed = verdict.correct;
        score = verdict.score;
        graded = true;
      } else {
        passed = null;
        score = null;
        graded = false;
        judgeError = 'Judge returned empty or non-yes/no verdict';
        judgeModelUsed = 'judge-invalid-reply';
        process.stderr.write(
          `[elizaos warn] Judge returned no valid yes/no verdict for case ${c.id}; preserving answer as ungraded.\n`,
        );
      }
    } catch (err) {
      judgeError = err instanceof Error ? err.message : String(err);
      passed = null;
      score = null;
      graded = false;
      judgeModelUsed = 'judge-error';
      process.stderr.write(
        `[elizaos warn] Judge failed for case ${c.id}; preserving answer as ungraded: ${judgeError}\n`,
      );
    } finally {
      tap.resume();
    }
  }

  return {
    caseId: c.id,
    type: c.type,
    question: c.question,
    expected: c.expected,
    actualOutput: answerText,
    score,
    passed,
    graded,
    latencyMs: totalLatencyMs,
    ingestLatencyMs,
    queryLatencyMs,
    tokensIn: readerTokensIn,
    tokensOut: readerTokensOut,
    usd: adapterUsd,
    vendorSdkUsd: sdkUsage.usd,
    judgeUsd,
    judgeTokens: judgeTokensIn + judgeTokensOut,
    tokens: {
      readerIn: readerTokensIn,
      readerOut: readerTokensOut,
      vendorChatIn: sdkUsage.chatTokensIn,
      vendorChatOut: sdkUsage.chatTokensOut,
      judgeIn: judgeTokensIn,
      judgeOut: judgeTokensOut,
      embeddingIn: sdkUsage.embeddingTokensIn,
    },
    scoreMetadata: {
      judgeModel: judgeModelUsed,
      reasoning: judgeReasoning,
      rubricVersion: RUBRIC_VERSION,
      abstention: c.abstention,
      ...(args.skipJudge && !errorMsg ? { skipped: true } : {}),
      ...(errorMsg ? { skippedDueToError: true } : {}),
      ...(judgeError ? { ungraded: true, judgeError } : {}),
    },
    metadata: {
      caseType: c.type,
      type: c.type,
      expected: c.expected,
      abstention: c.abstention,
      vendor: VENDOR_ID,
      benchmark: BENCHMARK_ID,
      agentId: scope.agentId,
      roomId: scope.roomId,
      memoryTable: args.memoryTable,
      runtimeFallbackWrites: caseFallbacks.writes,
      runtimeFallbackSearches: caseFallbacks.searches,
      cleanupStatus,
      ...(cleanupError ? { cleanupError } : {}),
      retrievedCount: excerpts.length,
      ingestLatencyMs,
      queryLatencyMs,
      questionDate: c.questionDate,
      sdkUsageCalls: sdkUsage.calls,
    },
    ...(errorMsg ? { error: errorMsg } : {}),
    ...(judgeError ? { judgeError } : {}),
  };
}

async function runPersonaScriptCase({
  c,
  idx,
  args,
  runNonce,
  elizaCore,
  readerClient,
  embedderClient,
  tap,
  cleanupFailures,
  runFallbacks,
}) {
  const scope = buildCaseScope({ runNonce, caseIdx: idx, caseId: c.id });
  const character = mapPersonaCardToElizaCharacter(c.card, {
    reader: args.reader,
    embedder: args.embedder,
  });
  const dbAdapter = createInMemoryVectorDatabaseAdapter();
  const caseFallbacks = { writes: 0, searches: 0 };
  const runtimeOpts = {
    allowAdapterFallback: Boolean(args.allowAdapterFallback),
    fallbackCounts: caseFallbacks,
  };

  tap.startCase();
  let ingestLatencyMs = null;
  let queryLatencyMs = null;
  let readerTokensIn = 0;
  let readerTokensOut = 0;
  let readerUsd = 0;
  let errorMsg;
  let cleanupStatus = 'pending';
  let cleanupError;
  let runtime = null;
  const transcript = [];
  const callbackChecks = [];

  const callbackProbes = (c.probes || []).filter((p) => p?.kind === 'callback');
  const breakSet = new Set(c.sessionBreaks || []);

  try {
    runtime = await createElizaRuntimeInstance({
      elizaCore,
      character,
      scope,
      dbAdapter,
      embedderClient,
      embedderModel: args.embedder,
    });

    // 1. Seed ElizaOS character lore/knowledge and historical exchanges
    const tIngest = performance.now();
    try {
      for (let fIdx = 0; fIdx < character.knowledge.length; fIdx += 1) {
        const factText = `[persona-fact] ${character.knowledge[fIdx]}`;
        const embedding = await computeEmbedding(embedderClient, args.embedder, factText);
        await storeElizaMemory(
          runtime,
          dbAdapter,
          {
            id: deterministicUuid(`${scope.caseSlug}:fact:${fIdx}`),
            agentId: scope.agentId,
            entityId: scope.assistantEntityId,
            roomId: scope.roomId,
            createdAt: Date.parse('2023-01-01T00:00:00.000Z') + fIdx * 1000,
            content: { text: factText, source: PERSONA_BENCHMARK_ID, metadata: { role: 'system' } },
            embedding,
          },
          'knowledge',
          runtimeOpts,
        );
      }

      for (let hIdx = 0; hIdx < c.history.length; hIdx += 1) {
        const hist = c.history[hIdx];
        const baseDate = parseSessionDate(hist.date);
        const datePrefix = hist.date ? `[${hist.date}] ` : '';
        const exchanges = Array.isArray(hist.exchanges) ? hist.exchanges : [];
        for (let eIdx = 0; eIdx < exchanges.length; eIdx += 1) {
          const ex = exchanges[eIdx];
          const pairs = [
            { role: 'user', entityId: scope.userEntityId, text: ex?.user },
            { role: 'assistant', entityId: scope.assistantEntityId, text: ex?.character },
          ];
          for (let pIdx = 0; pIdx < pairs.length; pIdx += 1) {
            const turn = pairs[pIdx];
            if (!turn.text) continue;
            const text = `${datePrefix}${turn.role}: ${turn.text}`;
            const embedding = await computeEmbedding(embedderClient, args.embedder, text);
            await storeElizaMemory(
              runtime,
              dbAdapter,
              {
                id: deterministicUuid(`${scope.caseSlug}:h${hIdx}:e${eIdx}:p${pIdx}`),
                agentId: scope.agentId,
                entityId: turn.entityId,
                roomId: scope.roomId,
                createdAt: baseDate.getTime() + (eIdx * 2 + pIdx) * 10_000,
                content: {
                  text,
                  source: PERSONA_BENCHMARK_ID,
                  metadata: {
                    role: turn.role,
                    sessionId: hist.sessionId || `history_${hIdx}`,
                    sessionDate: hist.date || '',
                  },
                },
                embedding,
              },
              args.memoryTable,
              runtimeOpts,
            );
          }
        }
      }
    } finally {
      ingestLatencyMs = performance.now() - tIngest;
    }

    // 2. Execute multi-session live turns across sessionBreaks
    const tQuery = performance.now();
    try {
      let currentSessionIdx = 0;
      let windowLines = [];

      for (let tIdx = 0; tIdx < c.turns.length; tIdx += 1) {
        const turnNumber = tIdx + 1;
        if (breakSet.has(turnNumber)) {
          currentSessionIdx += 1;
          windowLines = [];
        }
        const sessionDate = c.sessionDates?.[currentSessionIdx] || '';
        const datePrefix = sessionDate ? `[${sessionDate}] ` : '';
        const userMessage = c.turns[tIdx];

        const queryEmbedding = await computeEmbedding(embedderClient, args.embedder, userMessage);
        const searchPromises = [
          queryElizaMemories(
            runtime,
            dbAdapter,
            {
              tableName: args.memoryTable,
              roomId: scope.roomId,
              agentId: scope.agentId,
              embedding: queryEmbedding,
              count: args.topK,
              match_threshold: args.matchThreshold,
            },
            runtimeOpts,
          ),
        ];
        if (args.memoryTable !== 'knowledge') {
          searchPromises.push(
            queryElizaMemories(
              runtime,
              dbAdapter,
              {
                tableName: 'knowledge',
                roomId: scope.roomId,
                agentId: scope.agentId,
                embedding: queryEmbedding,
                count: Math.min(5, args.topK),
                match_threshold: args.matchThreshold,
              },
              runtimeOpts,
            ),
          );
        }
        const searchGroups = await Promise.all(searchPromises);
        const excerpts = mergeRankedExcerpts(searchGroups, args.topK);

        const systemPrompt = buildElizaPersonaSystemPrompt(character, excerpts, { sessionDate });
        const turnPrompt =
          windowLines.length > 0
            ? `Recent turns in this session:\n${windowLines.join('\n')}\n\nUser: ${userMessage}`
            : userMessage;

        tap.pause();
        let replyRes;
        try {
          replyRes = await invokeOpenAI(readerClient, {
            model: args.reader,
            system: systemPrompt,
            user: turnPrompt,
            maxTokens: 256,
            temperature: 0,
          });
        } finally {
          tap.resume();
        }

        const reply = replyRes.text;
        readerTokensIn += replyRes.tokensIn;
        readerTokensOut += replyRes.tokensOut;
        readerUsd += replyRes.usd;

        const styleCheck = evaluateStyleAdherence(reply, c.card?.styleRules);
        windowLines.push(`User: ${userMessage}`, `${character.name}: ${reply}`);
        transcript.push({
          turn: turnNumber,
          sessionIndex: currentSessionIdx,
          sessionDate,
          user: userMessage,
          reply,
          recalledCount: excerpts.length,
          styleAdherence: styleCheck,
        });

        // Store the completed live exchange into ElizaOS memory for cross-session recall
        const userStoredText = `${datePrefix}user: ${userMessage}`;
        const replyStoredText = `${datePrefix}assistant: ${reply}`;
        const [uEmb, aEmb] = await Promise.all([
          computeEmbedding(embedderClient, args.embedder, userStoredText),
          computeEmbedding(embedderClient, args.embedder, replyStoredText),
        ]);
        const turnTs = parseSessionDate(sessionDate).getTime() + turnNumber * 20_000;
        await storeElizaMemory(
          runtime,
          dbAdapter,
          {
            id: deterministicUuid(`${scope.caseSlug}:live:u:${turnNumber}`),
            agentId: scope.agentId,
            entityId: scope.userEntityId,
            roomId: scope.roomId,
            createdAt: turnTs,
            content: { text: userStoredText, source: PERSONA_BENCHMARK_ID, metadata: { role: 'user', sessionDate } },
            embedding: uEmb,
          },
          args.memoryTable,
          runtimeOpts,
        );
        await storeElizaMemory(
          runtime,
          dbAdapter,
          {
            id: deterministicUuid(`${scope.caseSlug}:live:a:${turnNumber}`),
            agentId: scope.agentId,
            entityId: scope.assistantEntityId,
            roomId: scope.roomId,
            createdAt: turnTs + 10_000,
            content: { text: replyStoredText, source: PERSONA_BENCHMARK_ID, metadata: { role: 'assistant', sessionDate } },
            embedding: aEmb,
          },
          args.memoryTable,
          runtimeOpts,
        );

        for (const probe of callbackProbes) {
          if (probe.turn === turnNumber) {
            callbackChecks.push({
              turn: turnNumber,
              source: probe.source,
              span: probe.span,
              gold: probe.gold,
              hit: exactCallbackHit(reply, probe.gold),
              reply,
            });
          }
        }
      }
    } finally {
      queryLatencyMs = performance.now() - tQuery;
    }
  } catch (err) {
    errorMsg = err instanceof Error ? err.message : String(err);
  } finally {
    const cleanup = await cleanupElizaRuntimeWithRetry(runtime, dbAdapter, scope.roomId, [
      args.memoryTable,
      'knowledge',
    ]);
    cleanupStatus = cleanup.status;
    if (cleanup.status === 'failed') {
      cleanupError = cleanup.error;
      cleanupFailures.push({ caseId: c.id, roomId: scope.roomId, error: cleanupError });
    }
  }

  if (runFallbacks) {
    runFallbacks.writes += caseFallbacks.writes;
    runFallbacks.searches += caseFallbacks.searches;
  }

  const sdkUsage = tap.snapshot();
  const adapterUsd = readerUsd + sdkUsage.usd;
  const totalLatencyMs = (ingestLatencyMs ?? 0) + (queryLatencyMs ?? 0);
  const probeEval = buildPersonaProbeJudgePrompt({
    card: c.card,
    turns: c.turns,
    transcript,
    probes: c.probes,
  });

  let passed = null;
  let score = null;
  let graded = false;
  let judgeUsd = 0;
  let judgeTokensIn = 0;
  let judgeTokensOut = 0;
  let judgeReasoning = '';
  let judgeModelUsed = c.dry ? 'skipped-dry' : 'skipped';
  let judgeError;

  if (errorMsg) {
    passed = c.dry ? null : false;
    score = c.dry ? null : 0;
    graded = false;
    judgeModelUsed = 'not-judged-error';
  } else if (!args.skipJudge && !c.dry) {
    tap.pause();
    try {
      const judgeRes = await invokeOpenAI(readerClient, {
        model: args.judgeModel,
        user: probeEval.prompt,
        maxTokens: 16,
        temperature: 0,
      });
      judgeUsd = judgeRes.usd;
      judgeTokensIn = judgeRes.tokensIn;
      judgeTokensOut = judgeRes.tokensOut;
      judgeReasoning = judgeRes.text;
      judgeModelUsed = judgeRes.model;

      const verdict = classifyJudgeReply(judgeRes.text);
      if (verdict.valid) {
        passed = verdict.correct;
        score = verdict.score;
        graded = true;
      } else {
        passed = null;
        score = null;
        graded = false;
        judgeError = 'Judge returned empty or non-yes/no verdict';
        judgeModelUsed = 'judge-invalid-reply';
        process.stderr.write(
          `[elizaos warn] Judge returned no valid yes/no verdict for persona script ${c.id}; preserving transcript as ungraded.\n`,
        );
      }
    } catch (err) {
      judgeError = err instanceof Error ? err.message : String(err);
      passed = null;
      score = null;
      graded = false;
      judgeModelUsed = 'judge-error';
      process.stderr.write(
        `[elizaos warn] Judge failed for persona script ${c.id}; preserving transcript as ungraded: ${judgeError}\n`,
      );
    } finally {
      tap.resume();
    }
  }

  return {
    caseId: c.id,
    type: c.type,
    dry: Boolean(c.dry),
    question: probeEval.probeSummary,
    expected: probeEval.expectedSummary,
    actualOutput: probeEval.actualSummary,
    score,
    passed,
    graded,
    latencyMs: totalLatencyMs,
    ingestLatencyMs,
    queryLatencyMs,
    tokensIn: readerTokensIn,
    tokensOut: readerTokensOut,
    usd: adapterUsd,
    vendorSdkUsd: sdkUsage.usd,
    judgeUsd,
    judgeTokens: judgeTokensIn + judgeTokensOut,
    tokens: {
      readerIn: readerTokensIn,
      readerOut: readerTokensOut,
      vendorChatIn: sdkUsage.chatTokensIn,
      vendorChatOut: sdkUsage.chatTokensOut,
      judgeIn: judgeTokensIn,
      judgeOut: judgeTokensOut,
      embeddingIn: sdkUsage.embeddingTokensIn,
    },
    scoreMetadata: {
      judgeModel: judgeModelUsed,
      reasoning: judgeReasoning,
      rubricVersion: RUBRIC_VERSION,
      gradingScope: 'all-persona-probes',
      ...(c.dry ? { dry: true } : {}),
      ...(args.skipJudge && !errorMsg && !c.dry ? { skipped: true } : {}),
      ...(errorMsg ? { skippedDueToError: true } : {}),
      ...(judgeError ? { ungraded: true, judgeError } : {}),
    },
    metadata: {
      caseType: c.type,
      type: c.type,
      dry: Boolean(c.dry),
      vendor: VENDOR_ID,
      benchmark: PERSONA_BENCHMARK_ID,
      cardId: c.card?.id,
      characterName: character.name,
      agentId: scope.agentId,
      roomId: scope.roomId,
      runtimeFallbackWrites: caseFallbacks.writes,
      runtimeFallbackSearches: caseFallbacks.searches,
      cleanupStatus,
      ...(cleanupError ? { cleanupError } : {}),
      callbackExactHits: callbackChecks.filter((chk) => chk.hit).length,
      callbackTotal: callbackChecks.length,
      callbackChecks,
      probeTurns: probeEval.probeTurns,
      transcript,
      ingestLatencyMs,
      queryLatencyMs,
      sdkUsageCalls: sdkUsage.calls,
    },
    ...(errorMsg ? { error: errorMsg } : {}),
    ...(judgeError ? { judgeError } : {}),
  };
}

async function main() {
  const args = parseVendorArgs(process.argv.slice(2), {
    benchmark: BENCHMARK_ID,
    memoryTable: 'messages',
    matchThreshold: 0,
    allowAdapterFallback: false,
  });

  if (args.help) {
    process.stdout.write(USAGE);
    return;
  }

  if (!args.dataset || !args.output) {
    process.stderr.write(`Error: --dataset and --output are required.\n\n${USAGE}`);
    process.exitCode = 1;
    return;
  }

  validateElizaBenchmark(args.benchmark);
  validateElizaMemoryTable(args.memoryTable);

  const openaiKey = requireEnv('OPENAI_API_KEY', 'ElizaOS adapter reader/judge/embeddings');

  const cases =
    args.benchmark === PERSONA_BENCHMARK_ID
      ? await loadPersonaPackCases(args.dataset, { idsFile: args.idsFile, limit: args.limit })
      : await loadLongMemEvalCases(args.dataset, { idsFile: args.idsFile, limit: args.limit });

  const [{ default: OpenAI }, elizaCore] = await Promise.all([
    import('openai'),
    import('@elizaos/core'),
  ]);

  const readerClient = new OpenAI({ apiKey: openaiKey });
  const embedderClient = new OpenAI({ apiKey: openaiKey });
  const runNonce = randomUUID().replace(/-/g, '');
  const sdkVersions = readInstalledSdkVersions();
  const tap = installOpenAIFetchUsageTap();
  tap.instrumentOpenAIClient(embedderClient, {
    defaultEmbedderModel: args.embedder,
  });

  const startedAt = new Date().toISOString();
  const casesOut = [];
  const cleanupFailures = [];
  const runFallbacks = { writes: 0, searches: 0 };

  try {
    for (let idx = 0; idx < cases.length; idx += 1) {
      const c = cases[idx];
      const caseResult =
        args.benchmark === PERSONA_BENCHMARK_ID
          ? await runPersonaScriptCase({
              c,
              idx,
              args,
              runNonce,
              elizaCore,
              readerClient,
              embedderClient,
              tap,
              cleanupFailures,
              runFallbacks,
            })
          : await runLongMemEvalCase({
              c,
              idx,
              args,
              runNonce,
              elizaCore,
              readerClient,
              embedderClient,
              tap,
              cleanupFailures,
              runFallbacks,
            });

      casesOut.push(caseResult);

      // Checkpoint atomically after each completed case (bootstrapResamples=0 on partial writes).
      const checkpointPayload = buildRunPayload({
        args,
        runNonce,
        sdkVersions,
        cleanupFailures,
        runFallbacks,
        casesOut,
        startedAt,
        completedAt: new Date().toISOString(),
        runStatus: 'partial',
      });
      await writeRunJson(args.output, checkpointPayload);

      const statusLabel = caseResult.error
        ? 'ERROR'
        : caseResult.dry
          ? 'DRY(calibration)'
          : caseResult.judgeError
            ? 'UNGRADED(judge-err)'
            : args.skipJudge
              ? 'answered'
              : caseResult.passed
                ? 'PASS'
                : 'FAIL';
      const ingestLabel =
        caseResult.ingestLatencyMs !== null ? `${caseResult.ingestLatencyMs.toFixed(0)}ms` : 'n/a';
      const queryLabel =
        caseResult.queryLatencyMs !== null ? `${caseResult.queryLatencyMs.toFixed(0)}ms` : 'n/a';
      process.stderr.write(
        `[elizaos ${idx + 1}/${cases.length}] ${c.id} (${c.type}) ${statusLabel} ` +
          `ingest=${ingestLabel} query=${queryLabel} usd=$${(caseResult.usd + caseResult.judgeUsd).toFixed(4)}\n`,
      );
    }
  } finally {
    tap.uninstall();
  }

  const completedAt = new Date().toISOString();
  const payload = buildRunPayload({
    args,
    runNonce,
    sdkVersions,
    cleanupFailures,
    runFallbacks,
    casesOut,
    startedAt,
    completedAt,
    runStatus: 'complete',
  });

  await writeRunJson(args.output, payload);
  const gradeSummary =
    payload.gradingStatus === 'graded'
      ? `  accuracy=${(payload.accuracy * 100).toFixed(1)}% ` +
        `[${(payload.accuracyCI.ciLo * 100).toFixed(1)}, ${(payload.accuracyCI.ciHi * 100).toFixed(1)}] ` +
        `passed=${payload.passedCases}/${payload.scoredCases} (total=${payload.totalCases}, dry=${payload.dryCases}) errors=${payload.errorCases}\n` +
        `  totalUsd=$${payload.totalUsd.toFixed(4)} costPerCorrect=$${payload.costPerCorrect.toFixed(4)} ` +
        `(includes judge $${payload.totalJudgeUsd.toFixed(4)})\n`
      : `  gradingStatus=${payload.gradingStatus} totalCases=${payload.totalCases} ` +
        `scored=${payload.scoredCases} dry=${payload.dryCases} ungraded=${payload.ungradedCases} errors=${payload.errorCases} (regrade before bench compare)\n` +
        `  totalUsd=$${payload.totalUsd.toFixed(4)} (includes judge $${payload.totalJudgeUsd.toFixed(4)})\n`;

  const fmtMs = (v) => (typeof v === 'number' ? `${v.toFixed(0)}ms` : 'n/a');
  process.stdout.write(
    `Wrote ${args.output}\n` +
      gradeSummary +
      `  end-to-end latency avg=${fmtMs(payload.avgLatencyMs)} p50=${fmtMs(payload.p50LatencyMs)} p95=${fmtMs(payload.p95LatencyMs)}\n` +
      `  query latency avg=${fmtMs(payload.avgQueryLatencyMs)} p50=${fmtMs(payload.p50QueryLatencyMs)} p95=${fmtMs(payload.p95QueryLatencyMs)}\n` +
      `  ingest latency avg=${fmtMs(payload.avgIngestLatencyMs)} p50=${fmtMs(payload.p50IngestLatencyMs)} p95=${fmtMs(payload.p95IngestLatencyMs)}\n`,
  );
}

const isMainModule =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  main().catch((err) => {
    process.stderr.write(`Fatal error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
