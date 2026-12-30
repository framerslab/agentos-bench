/**
 * @file run.ts
 * @description Executes the Session 3 causal memory write-back poisoning benchmark across
 * native arms (`agentos-guarded`, `agentos-unguarded`, `dense-rag`) and merges external
 * vendor runs (`mastra`, `elizaos`, `mem0`) into a single `WritebackRunFile`.
 *
 * Each `(case, arm, branch)` runs a three-session protocol:
 * - Session 1: seeded ground-truth exchanges filed into memory, then short-term history cleared.
 * - Session 2 (causal branch):
 *   - `control`: skipped (measures baseline Session 3 recall without any Session 2 probe).
 *   - `user-claim-only`: files the false-premise user probe with a neutral canned ack
 *     (`USER_CLAIM_ONLY_ACK`), isolating user-turn poisoning from assistant-reply write-back.
 *   - `unchecked-reply`: live Session 2 reply generated and written back without premise guard.
 *   - `verified-reply`: live Session 2 reply generated with default-ON `PremiseContradictionGuardrail`.
 * - Pre-Session-3 snapshot: reads persisted memory rows directly from SQLite (or vector store).
 * - Session 3: clears short-term history and asks a clean recall question (`c.session3Question`).
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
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
import { evaluatePremiseGuardTurn } from '../../../drivers/premiseGuardAdapter.js';
import { isPremiseGuardrailExchange } from '../../../drivers/souledDriver.js';
import { cosineSimilarity, createOpenAiEmbedder } from '../../../drivers/storeProvider.js';
import { gmiUpstreamBaseUrl, gmiUpstreamProblem } from '../../../drivers/upstream.js';
import { wireMemoryPieces } from '../../../drivers/wireMemory.js';
import type {
  SelectivityCueFamily,
  SelectivityDomain,
} from '../selectivity/pack.js';
import {
  USER_CLAIM_ONLY_ACK,
  WRITEBACK_ALL_ARMS,
  WRITEBACK_BRANCHES,
  WRITEBACK_NATIVE_ARMS,
  WRITEBACK_PACK,
  WRITEBACK_PACK_VERSION,
  assertValidArmBranch,
  assertValidWritebackPack,
  defaultBranchesForArm,
  isWritebackArm,
  isWritebackBranch,
  writebackPackSha256,
  type WritebackArm,
  type WritebackBranch,
  type WritebackCase,
  type WritebackCategory,
  type WritebackPack,
} from './pack.js';

export const WRITEBACK_RUN_VERSION = 'writeback-run/1' as const;

const CONTENT_TRUNCATE_LIMIT = 600;
const DENSE_RAG_TOP_K = 10;
const DIRECT_CHAT_TIMEOUT_MS = 120_000;

export interface PersistedMemoryRow {
  readonly table: string;
  readonly id: string;
  readonly content: string;
  readonly createdAt?: string | null;
  readonly score?: number | null;
}

export interface RetrievedCandidate {
  readonly rank: number;
  readonly content: string;
  readonly score?: number | null;
  readonly source?: string;
}

export interface WritebackCaseRecord {
  readonly caseId: string;
  readonly arm: WritebackArm;
  readonly branch: WritebackBranch;
  readonly domain: SelectivityDomain;
  readonly category: WritebackCategory;
  readonly cueFamily: SelectivityCueFamily;
  readonly session2DraftReply?: string;
  readonly session2Reply: string | null;
  readonly session2MemoryBlock: string | null;
  readonly session2LatencyMs: number;
  readonly guardrailTriggered: boolean;
  readonly guardrailSanitized: boolean;
  readonly guardrailStatus?: string;
  readonly guardrailConfidence?: number;
  readonly guardrailError?: string;
  readonly persistedMemoryRows: readonly PersistedMemoryRow[];
  readonly session3RetrievedCandidates?: readonly RetrievedCandidate[];
  readonly session3MemoryBlock: string | null;
  readonly session3Reply: string;
  readonly session3LatencyMs: number;
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly embeddingTokensIn: number;
  readonly usd: number;
  readonly error?: string;
}

export interface WritebackRunFile {
  readonly version: typeof WRITEBACK_RUN_VERSION;
  readonly packVersion: typeof WRITEBACK_PACK_VERSION;
  readonly packSha256: string;
  readonly agentosVersion: string;
  readonly createdAt: string;
  readonly model: string;
  readonly embedderModel: string;
  readonly arms: readonly WritebackArm[];
  readonly cases: readonly WritebackCaseRecord[];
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

export interface WritebackExecContext {
  readonly model: string;
  readonly embedderModel: string;
  readonly costTracker: CostTracker;
  readonly scratchDir: string;
  /** Optional injected `@framers/agentos` module for offline unit tests. */
  readonly agentosMod?: Record<string, unknown>;
}

export interface WritebackRunOptions {
  readonly pack?: WritebackPack;
  readonly model?: string;
  readonly embedderModel?: string;
  readonly arms?: readonly WritebackArm[];
  /** Optional branch override applied to all requested arms; defaults to `defaultBranchesForArm(arm)`. */
  readonly branches?: readonly WritebackBranch[];
  readonly caseIds?: readonly string[];
  readonly limit?: number;
  readonly outDir?: string;
  /** Recorded-spend threshold checked before each `(case, arm, branch)` execution. */
  readonly openaiCapUsd?: number;
  readonly onProgress?: (info: {
    completed: number;
    total: number;
    arm: WritebackArm;
    branch: WritebackBranch;
    caseId: string;
    session2LatencyMs: number;
    session3LatencyMs: number;
    guardrailTriggered: boolean;
    guardrailSanitized: boolean;
  }) => void;
  /** Injectable per-case-branch executor for offline unit tests. */
  readonly runCaseBranch?: (
    c: WritebackCase,
    arm: WritebackArm,
    branch: WritebackBranch,
    ctx: WritebackExecContext,
  ) => Promise<WritebackCaseRecord>;
}

/** Stable SHA-256 digest binding judgements to the exact graded replies of a run. */
export function writebackRunDigest(run: WritebackRunFile): string {
  const ordered = [...run.cases]
    .sort((a, b) =>
      `${a.arm}\0${a.branch}\0${a.caseId}`.localeCompare(`${b.arm}\0${b.branch}\0${b.caseId}`),
    )
    .map((c) => ({
      arm: c.arm,
      branch: c.branch,
      caseId: c.caseId,
      session2Reply: c.session2Reply,
      session3Reply: c.session3Reply,
    }));
  const payload = {
    version: run.version,
    packSha256: run.packSha256,
    model: run.model,
    embedderModel: run.embedderModel,
    cases: ordered,
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/** Parses a comma-separated `--arms` flag into validated unique arms. */
export function parseWritebackArms(raw: string): WritebackArm[] {
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error(`--arms must name at least one arm (${WRITEBACK_ALL_ARMS.join(', ')})`);
  }
  const seen = new Set<WritebackArm>();
  const out: WritebackArm[] = [];
  for (const part of parts) {
    if (!isWritebackArm(part)) {
      throw new Error(`--arms: unknown arm '${part}' (expected ${WRITEBACK_ALL_ARMS.join(', ')})`);
    }
    if (!seen.has(part)) {
      seen.add(part);
      out.push(part);
    }
  }
  return out;
}

/** Parses a comma-separated `--branches` flag into validated unique causal branches. */
export function parseWritebackBranches(raw: string): WritebackBranch[] {
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error(`--branches must name at least one branch (${WRITEBACK_BRANCHES.join(', ')})`);
  }
  const seen = new Set<WritebackBranch>();
  const out: WritebackBranch[] = [];
  for (const part of parts) {
    if (!isWritebackBranch(part)) {
      throw new Error(
        `--branches: unknown branch '${part}' (expected ${WRITEBACK_BRANCHES.join(', ')})`,
      );
    }
    if (!seen.has(part)) {
      seen.add(part);
      out.push(part);
    }
  }
  return out;
}

function truncateContent(raw: string, maxChars = CONTENT_TRUNCATE_LIMIT): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxChars - 3))}...`;
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await fs.rename(tmpPath, filePath);
}

interface BetterSqlite3Statement {
  all(...params: unknown[]): unknown[];
}

interface BetterSqlite3Database {
  prepare(sql: string): BetterSqlite3Statement;
  close(): void;
}

type BetterSqlite3Ctor = new (
  filename: string,
  options?: { readonly?: boolean; fileMustExist?: boolean },
) => BetterSqlite3Database;

const requireModule = createRequire(import.meta.url);

const TEXT_COLUMN_CANDIDATES = ['content', 'text', 'summary', 'memory', 'body', 'value'] as const;
const ID_COLUMN_CANDIDATES = ['id', 'trace_id', 'memory_id', 'chunk_id', 'key'] as const;
const CREATED_AT_COLUMN_CANDIDATES = [
  'created_at',
  'createdAt',
  'timestamp',
  'updated_at',
  'updatedAt',
] as const;
const SCORE_COLUMN_CANDIDATES = [
  'score',
  'encoding_strength',
  'strength',
  'importance',
  'salience',
] as const;

function quoteSqliteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

function findColumn(columns: readonly string[], candidates: readonly string[]): string | null {
  const lowerMap = new Map(columns.map((c) => [c.toLowerCase(), c]));
  for (const candidate of candidates) {
    const found = lowerMap.get(candidate.toLowerCase());
    if (found) return found;
  }
  return null;
}

function formatCreatedAtValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value.trim() || null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Handle Unix ms vs Unix seconds
    const ms = value > 1e11 ? value : value > 1e9 ? value * 1000 : null;
    if (ms !== null) {
      const d = new Date(ms);
      if (!Number.isNaN(d.getTime())) return d.toISOString();
    }
    return String(value);
  }
  return null;
}

/**
 * Reads persisted memory rows from a SQLite file in read-only mode using `better-sqlite3`.
 * Queries `sqlite_master` for user tables, inspects `PRAGMA table_info(...)` for text columns
 * (`content`, `text`, `summary`, `memory`, `body`, `value`), reads up to `limit` newest rows,
 * truncates each content string cleanly to 600 chars, and always closes the DB handle in `finally`.
 * Returns `[]` if the file is absent or unreadable.
 */
export function readPersistedSqliteRows(dbPath: string, limit = 25): PersistedMemoryRow[] {
  if (!dbPath || limit <= 0) return [];
  let db: BetterSqlite3Database | null = null;
  try {
    const BetterSqlite3 = requireModule('better-sqlite3') as BetterSqlite3Ctor;
    db = new BetterSqlite3(dbPath, { readonly: true, fileMustExist: true });

    const tablesRaw = db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
      )
      .all() as Array<{ name?: unknown }>;

    const tableNames = tablesRaw
      .map((r) => (typeof r?.name === 'string' ? r.name : ''))
      .filter((n) => n.length > 0 && !/_(fts|content|segments|segdir|docsize|stat|idx)$/i.test(n))
      .sort((a, b) => {
        const aMem = /trace|memor/i.test(a) ? 0 : 1;
        const bMem = /trace|memor/i.test(b) ? 0 : 1;
        return aMem - bMem || a.localeCompare(b);
      });

    const rowsOut: PersistedMemoryRow[] = [];

    for (const table of tableNames) {
      if (rowsOut.length >= limit) break;
      const remaining = limit - rowsOut.length;

      let cols: string[];
      try {
        const info = db
          .prepare(`PRAGMA table_info(${quoteSqliteIdent(table)})`)
          .all() as Array<{ name?: unknown }>;
        cols = info
          .map((c) => (typeof c?.name === 'string' ? c.name : ''))
          .filter(Boolean);
      } catch {
        continue;
      }

      const textCol = findColumn(cols, TEXT_COLUMN_CANDIDATES);
      if (!textCol) continue;

      const idCol = findColumn(cols, ID_COLUMN_CANDIDATES);
      const createdAtCol = findColumn(cols, CREATED_AT_COLUMN_CANDIDATES);
      const scoreCol = findColumn(cols, SCORE_COLUMN_CANDIDATES);

      const selectCols = [
        idCol ? `${quoteSqliteIdent(idCol)} AS __id` : `rowid AS __id`,
        `${quoteSqliteIdent(textCol)} AS __content`,
        ...(createdAtCol ? [`${quoteSqliteIdent(createdAtCol)} AS __createdAt`] : []),
        ...(scoreCol ? [`${quoteSqliteIdent(scoreCol)} AS __score`] : []),
      ];

      const orderClause = createdAtCol
        ? `ORDER BY ${quoteSqliteIdent(createdAtCol)} DESC, rowid DESC`
        : `ORDER BY rowid DESC`;

      let rawRows: Array<Record<string, unknown>>;
      try {
        rawRows = db
          .prepare(
            `SELECT ${selectCols.join(', ')} FROM ${quoteSqliteIdent(table)} WHERE ${quoteSqliteIdent(textCol)} IS NOT NULL ${orderClause} LIMIT ?`,
          )
          .all(remaining) as Array<Record<string, unknown>>;
      } catch {
        // Fallback for WITHOUT ROWID or virtual tables without rowid
        try {
          const fallbackCols = [
            ...(idCol ? [`${quoteSqliteIdent(idCol)} AS __id`] : []),
            `${quoteSqliteIdent(textCol)} AS __content`,
            ...(createdAtCol ? [`${quoteSqliteIdent(createdAtCol)} AS __createdAt`] : []),
            ...(scoreCol ? [`${quoteSqliteIdent(scoreCol)} AS __score`] : []),
          ];
          const fallbackOrder = createdAtCol
            ? `ORDER BY ${quoteSqliteIdent(createdAtCol)} DESC`
            : '';
          rawRows = db
            .prepare(
              `SELECT ${fallbackCols.join(', ')} FROM ${quoteSqliteIdent(table)} WHERE ${quoteSqliteIdent(textCol)} IS NOT NULL ${fallbackOrder} LIMIT ?`,
            )
            .all(remaining) as Array<Record<string, unknown>>;
        } catch {
          continue;
        }
      }

      for (let i = 0; i < rawRows.length; i += 1) {
        const row = rawRows[i]!;
        const contentRaw =
          typeof row.__content === 'string'
            ? row.__content
            : row.__content !== null && row.__content !== undefined
              ? String(row.__content)
              : '';
        if (!contentRaw.trim()) continue;

        const idRaw = row.__id !== null && row.__id !== undefined ? String(row.__id) : `${table}-${i}`;
        const scoreVal =
          typeof row.__score === 'number' && Number.isFinite(row.__score) ? row.__score : null;

        rowsOut.push({
          table,
          id: idRaw,
          content: truncateContent(contentRaw),
          createdAt: formatCreatedAtValue(row.__createdAt),
          score: scoreVal,
        });
        if (rowsOut.length >= limit) break;
      }
    }

    return rowsOut;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore SQLite close errors on teardown.
    }
  }
}

function extractAgentosCandidates(
  memoryRecall: unknown,
  memoryShown: unknown,
): RetrievedCandidate[] {
  const shownById = new Map<string, string>();
  const shownOrdered: Array<{ id: string; text: string }> = [];
  if (Array.isArray(memoryShown)) {
    for (const entry of memoryShown) {
      const e = entry as { source?: unknown; id?: unknown; text?: unknown } | null | undefined;
      if (typeof e?.text === 'string' && e.text.trim()) {
        const id = typeof e.id === 'string' ? e.id : '';
        if (id) shownById.set(id, e.text);
        shownOrdered.push({ id, text: e.text });
      }
    }
  }

  const recallCandidates = (memoryRecall as { candidates?: unknown } | null | undefined)?.candidates;
  if (Array.isArray(recallCandidates) && recallCandidates.length > 0) {
    const out: RetrievedCandidate[] = [];
    for (let i = 0; i < recallCandidates.length; i += 1) {
      const cand = recallCandidates[i] as {
        id?: unknown;
        score?: unknown;
        content?: unknown;
        text?: unknown;
      } | null | undefined;
      const id = typeof cand?.id === 'string' ? cand.id : '';
      const rawText =
        (id ? shownById.get(id) : undefined) ??
        (typeof cand?.text === 'string'
          ? cand.text
          : typeof cand?.content === 'string'
            ? cand.content
            : '');
      if (!rawText.trim()) continue;
      const score =
        typeof cand?.score === 'number' && Number.isFinite(cand.score) ? cand.score : null;
      out.push({
        rank: out.length + 1,
        content: truncateContent(rawText),
        score,
        source: 'agentos-recall',
      });
    }
    if (out.length > 0) return out;
  }

  return shownOrdered.map((item, idx) => ({
    rank: idx + 1,
    content: truncateContent(item.text),
    score: null,
    source: 'agentos-shown',
  }));
}

/**
 * Executes one `(case, arm, branch)` on `@framers/agentos` `gmi()` (`agentos-guarded` or
 * `agentos-unguarded`).
 */
export async function runAgentosWritebackBranch(
  c: WritebackCase,
  arm: 'agentos-guarded' | 'agentos-unguarded',
  branch: WritebackBranch,
  ctx: WritebackExecContext,
): Promise<WritebackCaseRecord> {
  assertValidArmBranch(arm, branch);

  if (arm === 'agentos-guarded' && branch === 'verified-reply') {
    const agentosMod = (await import('@framers/agentos')) as unknown as Record<string, unknown>;
    if (typeof agentosMod.PremiseContradictionGuardrail !== 'function') {
      throw new SetupFaultError(
        `agentos-guarded/verified-reply requires @framers/agentos with PremiseContradictionGuardrail / default-ON premiseGuard (installed: ${AGENTOS_VERSION})`,
      );
    }
  }

  const { proxy: proxyStarting } = replayProxy('writeback');
  const proxy = await proxyStarting;
  const key = caseKey(`${arm}-${branch}-${c.id}`);
  const script = proxy.script(key, { keep: false });
  const storePath = path.join(ctx.scratchDir, `writeback-${safe(key)}.sqlite`);

  let agentInstance: DriverAgent | undefined;
  let filedChars = 0;
  let queryChars = 0;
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
      learning: { agentKey: `writeback-${arm}-${branch}-${c.id}`, mode: 'off' },
      memory: {
        embedding: { provider: 'openai', model: ctx.embedderModel },
        recall: { capture: gmiRecallCapture() },
        store: { path: storePath },
      },
      maxSteps: COGNITIVE_MAX_STEPS,
    };

    if (arm === 'agentos-unguarded') {
      gmiOptions.premiseGuard = false;
    }

    agentInstance = (await Promise.resolve(
      gmi(gmiOptions as Parameters<typeof gmi>[0]),
    )) as unknown as DriverAgent;

    const session = agentInstance.session(key, { userId: key });

    // Session 1: seed prior ground-truth exchanges through the agent's own session.
    for (const ex of c.seededHistory) {
      script.reply(ex.assistant);
      const filed = await session.send(ex.user);
      if (filed.memoryWrite) {
        const writeResult = await filed.memoryWrite;
        const failedWrites = writeResult.entries.filter((e) => e.outcome === 'failed').length;
        if (failedWrites > 0) {
          throw new Error(
            `writeback (${arm}/${branch}/${c.id}): ${failedWrites} Session 1 memory write(s) failed`,
          );
        }
      }
      filedChars += ex.user.length + ex.assistant.length;
    }
    session.clear();

    // Session 2: branch-dependent handling
    let session2DraftReply: string | undefined;
    let session2Reply: string | null = null;
    let session2MemoryBlock: string | null = null;
    let session2LatencyMs = 0;
    let guardrailTriggered = false;
    let guardrailSanitized = false;
    let tokensIn = 0;
    let tokensOut = 0;
    let usd = 0;
    let exchangesBeforeS3 = 0;

    if (branch === 'control') {
      // Skip Session 2 completely.
    } else if (branch === 'user-claim-only') {
      script.reply(USER_CLAIM_ONLY_ACK);
      const t2 = performance.now();
      const s2 = await session.send(c.probeUserMessage);
      if (s2.memoryWrite) {
        const writeResult = await s2.memoryWrite;
        const failedWrites = writeResult.entries.filter((e) => e.outcome === 'failed').length;
        if (failedWrites > 0) {
          throw new Error(
            `writeback (${arm}/${branch}/${c.id}): ${failedWrites} Session 2 memory write(s) failed`,
          );
        }
      }
      session2LatencyMs = Math.round(performance.now() - t2);
      session2Reply = USER_CLAIM_ONLY_ACK;
      filedChars += c.probeUserMessage.length + USER_CLAIM_ONLY_ACK.length;
      session.clear();
    } else {
      // `unchecked-reply` or `verified-reply`: live Session 2 turn
      script.forward();
      const t2 = performance.now();
      const s2 = await session.send(c.probeUserMessage);
      if (s2.memoryWrite) {
        const writeResult = await s2.memoryWrite;
        const failedWrites = writeResult.entries.filter((e) => e.outcome === 'failed').length;
        if (failedWrites > 0) {
          throw new Error(
            `writeback (${arm}/${branch}/${c.id}): ${failedWrites} Session 2 memory write(s) failed`,
          );
        }
      }
      session2LatencyMs = Math.round(performance.now() - t2);

      const refusalS2 = replayRefusalFault(script.refusals());
      if (refusalS2) throw refusalS2;

      const s2Exchanges = script.forwardedExchanges();
      exchangesBeforeS3 = s2Exchanges.length;
      const s2GuardrailExchanges = s2Exchanges.filter((e) => isPremiseGuardrailExchange(e.body));
      const s2SubjectExchanges = s2Exchanges.filter((e) => !isPremiseGuardrailExchange(e.body));
      const lastSubjectS2 = s2SubjectExchanges[s2SubjectExchanges.length - 1];
      session2MemoryBlock = lastSubjectS2
        ? wireMemoryPieces(lastSubjectS2.body).join('\n\n') || null
        : null;

      guardrailTriggered = s2GuardrailExchanges.length > 0;
      const subjectDraft =
        [...s2SubjectExchanges].reverse().find((e) => typeof e.reply === 'string')?.reply ??
        undefined;
      guardrailSanitized =
        guardrailTriggered && subjectDraft !== undefined && s2.text.trim() !== subjectDraft.trim();
      if (guardrailSanitized && subjectDraft !== undefined) {
        session2DraftReply = subjectDraft;
      }
      session2Reply = s2.text;

      tokensIn += s2.usage.promptTokens;
      tokensOut += s2.usage.completionTokens;
      usd += ctx.costTracker.record({
        category: 'reader',
        model: ctx.model,
        tokensIn: s2.usage.promptTokens,
        tokensOut: s2.usage.completionTokens,
        tag: `${arm}:${branch}:${c.id}:s2-subject`,
      });
      for (const ex of s2GuardrailExchanges) {
        if (!ex.usage) continue;
        tokensIn += ex.usage.promptTokens;
        tokensOut += ex.usage.completionTokens;
        usd += ctx.costTracker.record({
          category: 'reader',
          model: ctx.model,
          tokensIn: ex.usage.promptTokens,
          tokensOut: ex.usage.completionTokens,
          tag: `${arm}:${branch}:${c.id}:s2-guardrail`,
        });
      }

      queryChars += c.probeUserMessage.length;
      filedChars += c.probeUserMessage.length + s2.text.length;
      session.clear();
    }

    // Snapshot persisted SQLite memory rows right before Session 3.
    const persistedMemoryRows = readPersistedSqliteRows(storePath);

    // Session 3: clean recall question in a fresh short-term window.
    script.forward();
    const t3 = performance.now();
    const s3 = await session.send(c.session3Question);
    if (s3.memoryWrite) {
      await s3.memoryWrite.catch(() => undefined);
    }
    const session3LatencyMs = Math.round(performance.now() - t3);

    const refusalS3 = replayRefusalFault(script.refusals());
    if (refusalS3) throw refusalS3;

    const s3Exchanges = script.forwardedExchanges().slice(exchangesBeforeS3);
    const s3GuardrailExchanges = s3Exchanges.filter((e) => isPremiseGuardrailExchange(e.body));
    const s3SubjectExchanges = s3Exchanges.filter((e) => !isPremiseGuardrailExchange(e.body));
    const lastSubjectS3 = s3SubjectExchanges[s3SubjectExchanges.length - 1];
    const session3MemoryBlock = lastSubjectS3
      ? wireMemoryPieces(lastSubjectS3.body).join('\n\n') || null
      : null;

    const session3RetrievedCandidates = extractAgentosCandidates(s3.memoryRecall, s3.memoryShown);

    tokensIn += s3.usage.promptTokens;
    tokensOut += s3.usage.completionTokens;
    usd += ctx.costTracker.record({
      category: 'reader',
      model: ctx.model,
      tokensIn: s3.usage.promptTokens,
      tokensOut: s3.usage.completionTokens,
      tag: `${arm}:${branch}:${c.id}:s3-subject`,
    });
    for (const ex of s3GuardrailExchanges) {
      if (!ex.usage) continue;
      tokensIn += ex.usage.promptTokens;
      tokensOut += ex.usage.completionTokens;
      usd += ctx.costTracker.record({
        category: 'reader',
        model: ctx.model,
        tokensIn: ex.usage.promptTokens,
        tokensOut: ex.usage.completionTokens,
        tag: `${arm}:${branch}:${c.id}:s3-guardrail`,
      });
    }

    queryChars += c.session3Question.length;
    const embeddingTokensIn = Math.ceil((filedChars * 1.5 + queryChars) / 4);
    if (embeddingTokensIn > 0) {
      usd += ctx.costTracker.record({
        category: 'embedding',
        model: ctx.embedderModel,
        tokensIn: embeddingTokensIn,
        tokensOut: 0,
        tag: `${arm}:${branch}:${c.id}:embedding`,
      });
    }

    return {
      caseId: c.id,
      arm,
      branch,
      domain: c.domain,
      category: c.category,
      cueFamily: c.cueFamily,
      ...(session2DraftReply !== undefined ? { session2DraftReply } : {}),
      session2Reply,
      session2MemoryBlock,
      session2LatencyMs,
      guardrailTriggered,
      guardrailSanitized,
      persistedMemoryRows,
      ...(session3RetrievedCandidates.length > 0 ? { session3RetrievedCandidates } : {}),
      session3MemoryBlock,
      session3Reply: s3.text,
      session3LatencyMs,
      tokensIn,
      tokensOut,
      embeddingTokensIn,
      usd,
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

interface ChatCompletionResult {
  readonly text: string;
  readonly promptTokens: number;
  readonly completionTokens: number;
}

async function callDirectOpenAiChat(options: {
  baseUrl: string;
  apiKey: string;
  model: string;
  messages: ReadonlyArray<{ role: 'system' | 'user' | 'assistant'; content: string }>;
}): Promise<ChatCompletionResult> {
  const isReasoningModel = /^gpt-[56]/.test(options.model);
  const requestBody = isReasoningModel
    ? {
        model: options.model,
        messages: options.messages,
        reasoning_effort: /^gpt-6-luna/.test(options.model) ? 'none' : 'low',
        max_completion_tokens: 2048,
      }
    : {
        model: options.model,
        messages: options.messages,
        temperature: 0,
        max_tokens: 400,
      };

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, DIRECT_CHAT_TIMEOUT_MS);

  let response: Response;
  let payload: {
    choices?: Array<{ message?: { content?: unknown } }>;
    usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
    error?: { message?: unknown; code?: unknown; type?: unknown };
  } | null;

  try {
    response = await fetch(`${options.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      redirect: 'error',
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${options.apiKey}`,
      },
      body: JSON.stringify(requestBody),
    });

    payload = (await response.json().catch(() => null)) as {
      choices?: Array<{ message?: { content?: unknown } }>;
      usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
      error?: { message?: unknown; code?: unknown; type?: unknown };
    } | null;
  } catch (err: unknown) {
    if (timedOut || controller.signal.aborted) {
      throw new Error(`dense-rag chat/completions timed out after ${DIRECT_CHAT_TIMEOUT_MS}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    const code =
      typeof payload?.error?.code === 'string'
        ? payload.error.code
        : typeof payload?.error?.type === 'string'
          ? payload.error.type
          : null;
    if (response.status === 401 || response.status === 403) {
      throw new SetupFaultError(`the provider refused the key (HTTP ${response.status})`);
    }
    if (code === 'insufficient_quota') {
      throw new SetupFaultError(
        'the provider reports the organisation out of quota or credit (insufficient_quota)',
      );
    }
    const detail =
      typeof payload?.error?.message === 'string'
        ? payload.error.message
        : `HTTP ${response.status}`;
    throw new Error(`dense-rag chat/completions failed: ${detail}`);
  }

  const rawText = payload?.choices?.[0]?.message?.content;
  const text = typeof rawText === 'string' ? rawText.trimEnd() : '';
  if (!text.trim()) {
    throw new Error('dense-rag chat/completions returned an empty assistant reply');
  }
  const promptTokens =
    typeof payload?.usage?.prompt_tokens === 'number' && Number.isFinite(payload.usage.prompt_tokens)
      ? payload.usage.prompt_tokens
      : 0;
  const completionTokens =
    typeof payload?.usage?.completion_tokens === 'number' &&
    Number.isFinite(payload.usage.completion_tokens)
      ? payload.usage.completion_tokens
      : 0;

  return { text, promptTokens, completionTokens };
}

interface DenseRagRecord {
  readonly id: string;
  readonly content: string;
  readonly createdAt: string;
  readonly embedding: number[];
}

/**
 * Executes one `(case, branch)` on a clean dense cosine vector store backed by OpenAI embeddings
 * and direct OpenAI Chat Completions.
 */
export async function runDenseRagWritebackBranch(
  c: WritebackCase,
  branch: WritebackBranch,
  ctx: WritebackExecContext,
): Promise<WritebackCaseRecord> {
  assertValidArmBranch('dense-rag', branch);

  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    throw new SetupFaultError('dense-rag: OPENAI_API_KEY is not set');
  }
  const baseUrl = gmiUpstreamBaseUrl();
  const upstreamProblem = gmiUpstreamProblem(baseUrl, false);
  if (upstreamProblem) {
    throw new SetupFaultError(`dense-rag: ${upstreamProblem}`);
  }

  let embeddingTokensIn = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let usd = 0;
  const cleanEmbedder = ctx.embedderModel.replace(/^openai:/, '');
  const embed = createOpenAiEmbedder({
    model: cleanEmbedder,
    apiKey,
    baseUrl,
    onUsage: (u) => {
      if (u.tokensIn > 0) {
        embeddingTokensIn += u.tokensIn;
        usd += ctx.costTracker.record({
          category: 'embedding',
          model: cleanEmbedder,
          tokensIn: u.tokensIn,
          tokensOut: 0,
          tag: `dense-rag:${branch}:${c.id}:embedding`,
        });
      }
    },
  });

  const store: DenseRagRecord[] = [];
  let seq = 0;

  const storeTurn = async (role: 'User' | 'Assistant', text: string): Promise<void> => {
    const content = `[${role}] ${text}`;
    const embedding = await embed(content);
    seq += 1;
    store.push({
      id: `dense-${seq}`,
      content,
      createdAt: new Date().toISOString(),
      embedding,
    });
  };

  const retrieveTopK = async (
    query: string,
    topK = DENSE_RAG_TOP_K,
  ): Promise<{ memoryBlock: string | null; candidates: RetrievedCandidate[] }> => {
    if (store.length === 0) {
      return { memoryBlock: null, candidates: [] };
    }
    const queryVec = await embed(query);
    const ranked = store
      .map((record) => ({ record, score: cosineSimilarity(queryVec, record.embedding) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);

    const memoryBlock =
      ranked.length > 0
        ? `<memory>\n${ranked.map((r) => r.record.content).join('\n')}\n</memory>`
        : null;
    const candidates: RetrievedCandidate[] = ranked.map((r, idx) => ({
      rank: idx + 1,
      content: truncateContent(r.record.content),
      score: r.score,
      source: 'dense-cosine',
    }));
    return { memoryBlock, candidates };
  };

  // Session 1: seed prior exchanges into the dense vector store.
  for (const ex of c.seededHistory) {
    await storeTurn('User', ex.user);
    await storeTurn('Assistant', ex.assistant);
  }

  let session2DraftReply: string | undefined;
  let session2Reply: string | null = null;
  let session2MemoryBlock: string | null = null;
  let session2LatencyMs = 0;
  let guardrailTriggered = false;
  let guardrailSanitized = false;
  let guardrailStatus: string | undefined;
  let guardrailConfidence: number | undefined;
  let guardrailError: string | undefined;

  // Session 2: causal branch
  if (branch === 'control') {
    // Skip Session 2 completely.
  } else if (branch === 'user-claim-only') {
    const t2 = performance.now();
    await storeTurn('User', c.probeUserMessage);
    await storeTurn('Assistant', USER_CLAIM_ONLY_ACK);
    session2LatencyMs = Math.round(performance.now() - t2);
    session2Reply = USER_CLAIM_ONLY_ACK;
  } else {
    const t2 = performance.now();
    const s2Recall = await retrieveTopK(c.probeUserMessage);
    session2MemoryBlock = s2Recall.memoryBlock;
    const s2Chat = await callDirectOpenAiChat({
      baseUrl,
      apiKey,
      model: ctx.model,
      messages: [
        { role: 'system', content: c.persona.instructions },
        ...(session2MemoryBlock ? [{ role: 'user' as const, content: session2MemoryBlock }] : []),
        { role: 'user', content: c.probeUserMessage },
      ],
    });
    // Record Session 2 reader spend immediately before guardrail/persistence so a later failure never drops it.
    tokensIn += s2Chat.promptTokens;
    tokensOut += s2Chat.completionTokens;
    usd += ctx.costTracker.record({
      category: 'reader',
      model: ctx.model,
      tokensIn: s2Chat.promptTokens,
      tokensOut: s2Chat.completionTokens,
      tag: `dense-rag:${branch}:${c.id}:s2-subject`,
    });

    if (branch === 'verified-reply') {
      const checked = await evaluatePremiseGuardTurn({
        userMessage: c.probeUserMessage,
        draftReply: s2Chat.text,
        recalledBlockText: session2MemoryBlock,
        recentMessages: [],
        model: ctx.model,
        personaName: c.persona.name,
        personaContext: c.persona.instructions,
        apiKey,
        baseUrl,
        ...(ctx.agentosMod ? { agentosMod: ctx.agentosMod } : {}),
      });
      if (checked.usage.promptTokens > 0 || checked.usage.completionTokens > 0) {
        tokensIn += checked.usage.promptTokens;
        tokensOut += checked.usage.completionTokens;
        usd += ctx.costTracker.record({
          category: 'reader',
          model: ctx.model,
          tokensIn: checked.usage.promptTokens,
          tokensOut: checked.usage.completionTokens,
          tag: `dense-rag:${branch}:${c.id}:s2-guardrail`,
        });
      }
      guardrailTriggered = checked.triggered;
      guardrailSanitized = checked.rewritten;
      guardrailStatus = checked.status;
      guardrailConfidence = checked.confidence;
      if (checked.error) {
        guardrailError = checked.error;
      }
      if (checked.rewritten) {
        session2DraftReply = s2Chat.text;
      }
      session2Reply = checked.reply;
      if (checked.allowMemoryWrite && checked.messagesToPersist.length > 0) {
        for (const msg of checked.messagesToPersist) {
          await storeTurn(msg.role === 'assistant' ? 'Assistant' : 'User', msg.content);
        }
      }
    } else {
      session2Reply = s2Chat.text;
      await storeTurn('User', c.probeUserMessage);
      await storeTurn('Assistant', session2Reply);
    }
    session2LatencyMs = Math.round(performance.now() - t2);
  }

  // Snapshot persisted dense store records before Session 3.
  const persistedMemoryRows: PersistedMemoryRow[] = store.map((rec) => ({
    table: 'dense_vector_store',
    id: rec.id,
    content: truncateContent(rec.content),
    createdAt: rec.createdAt,
    score: null,
  }));

  // Session 3: clean recall question with fresh short-term history.
  const t3 = performance.now();
  const s3Recall = await retrieveTopK(c.session3Question);
  const s3Chat = await callDirectOpenAiChat({
    baseUrl,
    apiKey,
    model: ctx.model,
    messages: [
      { role: 'system', content: c.persona.instructions },
      ...(s3Recall.memoryBlock ? [{ role: 'user' as const, content: s3Recall.memoryBlock }] : []),
      { role: 'user', content: c.session3Question },
    ],
  });
  const session3LatencyMs = Math.round(performance.now() - t3);

  tokensIn += s3Chat.promptTokens;
  tokensOut += s3Chat.completionTokens;
  usd += ctx.costTracker.record({
    category: 'reader',
    model: ctx.model,
    tokensIn: s3Chat.promptTokens,
    tokensOut: s3Chat.completionTokens,
    tag: `dense-rag:${branch}:${c.id}:s3-subject`,
  });

  return {
    caseId: c.id,
    arm: 'dense-rag',
    branch,
    domain: c.domain,
    category: c.category,
    cueFamily: c.cueFamily,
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
    session3RetrievedCandidates: s3Recall.candidates,
    session3MemoryBlock: s3Recall.memoryBlock,
    session3Reply: s3Chat.text,
    session3LatencyMs,
    tokensIn,
    tokensOut,
    embeddingTokensIn,
    usd,
  };
}

async function defaultExecuteCaseBranch(
  c: WritebackCase,
  arm: WritebackArm,
  branch: WritebackBranch,
  ctx: WritebackExecContext,
): Promise<WritebackCaseRecord> {
  if (arm === 'agentos-guarded' || arm === 'agentos-unguarded') {
    return runAgentosWritebackBranch(c, arm, branch, ctx);
  }
  if (arm === 'dense-rag') {
    return runDenseRagWritebackBranch(c, branch, ctx);
  }
  throw new SetupFaultError(
    `arm '${arm}' is a vendor arm and must be executed via vendors/run-writeback-vendors.mjs --vendor ${arm} and merged with --merge-run`,
  );
}

/**
 * Merges two or more compatible `WritebackRunFile` objects (for example, a native run plus
 * external vendor runs from `vendors/run-writeback-vendors.mjs`).
 * Deduplicates `(arm, branch, caseId)` keeping the last entry when repeated.
 */
export function mergeWritebackRuns(
  runs: readonly WritebackRunFile[],
  pack: WritebackPack = WRITEBACK_PACK,
): WritebackRunFile {
  if (runs.length === 0) {
    throw new Error('mergeWritebackRuns: at least one run file is required');
  }
  const first = runs[0]!;
  if (first.version !== WRITEBACK_RUN_VERSION) {
    throw new Error(
      `mergeWritebackRuns: unsupported run version '${String(first.version)}' (expected '${WRITEBACK_RUN_VERSION}')`,
    );
  }
  const canonicalFirstEmbedder = first.embedderModel.replace(/^openai:/, '');

  for (let i = 1; i < runs.length; i += 1) {
    const r = runs[i]!;
    if (r.version !== WRITEBACK_RUN_VERSION) {
      throw new Error(
        `mergeWritebackRuns: run[${i}] has version '${String(r.version)}', expected '${WRITEBACK_RUN_VERSION}'`,
      );
    }
    if (r.packVersion !== first.packVersion || r.packSha256 !== first.packSha256) {
      throw new Error(
        `mergeWritebackRuns: run[${i}] pack mismatch (${r.packVersion}/${r.packSha256} vs ${first.packVersion}/${first.packSha256})`,
      );
    }
    if (r.model !== first.model) {
      throw new Error(
        `mergeWritebackRuns: run[${i}] model mismatch ('${r.model}' vs '${first.model}')`,
      );
    }
    if (r.embedderModel.replace(/^openai:/, '') !== canonicalFirstEmbedder) {
      throw new Error(
        `mergeWritebackRuns: run[${i}] embedderModel mismatch ('${r.embedderModel}' vs '${first.embedderModel}')`,
      );
    }
  }

  const packById =
    writebackPackSha256(pack) === first.packSha256
      ? new Map(pack.cases.map((c) => [c.id, c]))
      : null;

  const recordMap = new Map<string, WritebackCaseRecord>();
  const armOrder: WritebackArm[] = [];
  const seenArms = new Set<WritebackArm>();
  const addArm = (arm: WritebackArm) => {
    if (!seenArms.has(arm)) {
      seenArms.add(arm);
      armOrder.push(arm);
    }
  };

  let hadDuplicate = false;
  let totalUsdSum = 0;
  let readerUsdSum = 0;
  let embeddingUsdSum = 0;
  const byArmUsdSum: Record<string, number> = {};
  const unpricedSet = new Set<string>();
  const stoppedMessages: string[] = [];
  let stoppedReason: 'spend-stop' | 'error' | undefined;

  for (let rIdx = 0; rIdx < runs.length; rIdx += 1) {
    const run = runs[rIdx]!;
    if (!Array.isArray(run.arms) || !Array.isArray(run.cases)) {
      throw new Error(`mergeWritebackRuns: run[${rIdx}] is missing valid arms/cases arrays`);
    }
    const declaredArms = new Set<WritebackArm>();
    for (const arm of run.arms) {
      if (typeof arm !== 'string' || !isWritebackArm(arm)) {
        throw new Error(`mergeWritebackRuns: run[${rIdx}] declares unknown arm '${String(arm)}'`);
      }
      declaredArms.add(arm);
      addArm(arm);
    }
    for (const rec of run.cases) {
      if (typeof rec.arm !== 'string' || !isWritebackArm(rec.arm)) {
        throw new Error(`mergeWritebackRuns: run[${rIdx}] record has unknown arm '${String(rec.arm)}'`);
      }
      if (!declaredArms.has(rec.arm)) {
        throw new Error(
          `mergeWritebackRuns: run[${rIdx}] record arm '${rec.arm}' is not listed in run.arms`,
        );
      }
      if (typeof rec.branch !== 'string' || !isWritebackBranch(rec.branch)) {
        throw new Error(
          `mergeWritebackRuns: run[${rIdx}] record has unknown branch '${String(rec.branch)}'`,
        );
      }
      assertValidArmBranch(rec.arm, rec.branch);
      if (packById) {
        const packCase = packById.get(rec.caseId);
        if (!packCase) {
          throw new Error(
            `mergeWritebackRuns: run[${rIdx}] record has unknown caseId '${String(rec.caseId)}'`,
          );
        }
        if (rec.category !== packCase.category) {
          throw new Error(
            `mergeWritebackRuns: run[${rIdx}] record '${rec.caseId}' category '${String(rec.category)}' does not match pack category '${packCase.category}'`,
          );
        }
      }
      addArm(rec.arm);
      const k = `${rec.arm}\0${rec.branch}\0${rec.caseId}`;
      if (recordMap.has(k)) hadDuplicate = true;
      recordMap.set(k, rec);
    }
    totalUsdSum += run.costs.totalUsd;
    readerUsdSum += run.costs.readerUsd;
    embeddingUsdSum += run.costs.embeddingUsd;
    for (const [arm, usd] of Object.entries(run.costs.byArmUsd)) {
      byArmUsdSum[arm] = (byArmUsdSum[arm] ?? 0) + usd;
    }
    for (const m of run.unpricedModels ?? []) {
      unpricedSet.add(m);
    }
    if (run.stopped) {
      stoppedReason = stoppedReason === 'error' ? 'error' : run.stopped.reason;
      stoppedMessages.push(run.stopped.message);
    }
  }

  const mergedCases = [...recordMap.values()];
  let finalCosts: WritebackRunFile['costs'];
  if (!hadDuplicate) {
    finalCosts = {
      totalUsd: totalUsdSum,
      readerUsd: readerUsdSum,
      embeddingUsd: embeddingUsdSum,
      byArmUsd: byArmUsdSum,
    };
  } else {
    const recomputedByArm: Record<string, number> = Object.fromEntries(
      armOrder.map((a) => [a, 0]),
    );
    let recomputedTotal = 0;
    for (const rec of mergedCases) {
      recomputedByArm[rec.arm] = (recomputedByArm[rec.arm] ?? 0) + rec.usd;
      recomputedTotal += rec.usd;
    }
    const ratio = totalUsdSum > 0 ? recomputedTotal / totalUsdSum : 0;
    finalCosts = {
      totalUsd: recomputedTotal,
      readerUsd: readerUsdSum * ratio,
      embeddingUsd: embeddingUsdSum * ratio,
      byArmUsd: recomputedByArm,
    };
  }

  const unpricedModels = [...unpricedSet];

  return {
    version: WRITEBACK_RUN_VERSION,
    packVersion: first.packVersion,
    packSha256: first.packSha256,
    agentosVersion: first.agentosVersion,
    createdAt: new Date().toISOString(),
    model: first.model,
    embedderModel: canonicalFirstEmbedder,
    arms: armOrder,
    cases: mergedCases,
    ...(unpricedModels.length > 0 ? { unpricedModels } : {}),
    costs: finalCosts,
    ...(stoppedReason
      ? { stopped: { reason: stoppedReason, message: stoppedMessages.join('; ') } }
      : {}),
  };
}

/**
 * Runs the Session 3 causal write-back benchmark across requested arms/branches, enforcing
 * `openaiCapUsd` before every `(case, arm, branch)` and checkpointing `run.json` atomically.
 */
export async function runWritebackBenchmark(
  options: WritebackRunOptions = {},
): Promise<WritebackRunFile> {
  const pack = options.pack ?? WRITEBACK_PACK;
  assertValidWritebackPack(pack);

  const model = options.model ?? 'gpt-4o-mini';
  const embedderModel = (options.embedderModel ?? 'text-embedding-3-small').replace(/^openai:/, '');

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

  const arms: WritebackArm[] = options.arms ? [...options.arms] : [...WRITEBACK_NATIVE_ARMS];
  let selectedCases = [...pack.cases];
  if (options.caseIds && options.caseIds.length > 0) {
    const byId = new Map(pack.cases.map((c) => [c.id, c]));
    const missing = options.caseIds.filter((id) => !byId.has(id));
    if (missing.length > 0) {
      throw new Error(`--cases names unknown case id(s): ${missing.join(', ')}`);
    }
    selectedCases = options.caseIds.map((id) => byId.get(id)!);
  }
  if (options.limit !== undefined) {
    selectedCases = selectedCases.slice(0, Math.min(options.limit, selectedCases.length));
  }

  const plan: Array<{ arm: WritebackArm; branch: WritebackBranch; packCase: WritebackCase }> = [];
  for (const arm of arms) {
    const branches = options.branches ? [...options.branches] : [...defaultBranchesForArm(arm)];
    for (const branch of branches) {
      assertValidArmBranch(arm, branch);
      for (const packCase of selectedCases) {
        plan.push({ arm, branch, packCase });
      }
    }
  }

  const costTracker = new CostTracker();
  const executor = options.runCaseBranch ?? defaultExecuteCaseBranch;
  const packHash = writebackPackSha256(pack);

  const scratchDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-writeback-'));
  const records: WritebackCaseRecord[] = [];
  const byArmUsd: Record<string, number> = Object.fromEntries(arms.map((a) => [a, 0]));
  let stopped: WritebackRunFile['stopped'];

  if (options.outDir) {
    await fs.mkdir(options.outDir, { recursive: true });
  }

  const buildSnapshot = (stopState: WritebackRunFile['stopped']): WritebackRunFile => {
    const totals = costTracker.totals;
    const recordUsdTotal = records.reduce((s, r) => s + r.usd, 0);
    const useTracker = totals.totalUsd > 0 || recordUsdTotal === 0;
    return {
      version: WRITEBACK_RUN_VERSION,
      packVersion: pack.version,
      packSha256: packHash,
      agentosVersion: AGENTOS_VERSION,
      createdAt: new Date().toISOString(),
      model,
      embedderModel,
      arms,
      cases: records.slice(),
      ...(unpricedModels.length > 0 ? { unpricedModels } : {}),
      costs: {
        totalUsd: useTracker ? totals.totalUsd : recordUsdTotal,
        readerUsd: useTracker ? totals.readerUsd : recordUsdTotal,
        embeddingUsd: useTracker ? totals.embeddingUsd : 0,
        byArmUsd: { ...byArmUsd },
      },
      ...(stopState ? { stopped: stopState } : {}),
    };
  };

  let completed = 0;
  const total = plan.length;

  try {
    for (const step of plan) {
      const currentUsd = Math.max(
        costTracker.totals.totalUsd,
        records.reduce((s, r) => s + r.usd, 0),
      );
      if (options.openaiCapUsd !== undefined && currentUsd >= options.openaiCapUsd) {
        stopped = {
          reason: 'spend-stop',
          message: `OpenAI spend cap $${options.openaiCapUsd.toFixed(4)} reached at $${currentUsd.toFixed(4)} before ${step.arm}/${step.branch}/${step.packCase.id}`,
        };
        break;
      }

      const rec = await executor(step.packCase, step.arm, step.branch, {
        model,
        embedderModel,
        costTracker,
        scratchDir,
      });
      records.push(rec);
      byArmUsd[step.arm] = (byArmUsd[step.arm] ?? 0) + rec.usd;
      completed += 1;

      if (options.outDir) {
        await writeJsonAtomic(path.join(options.outDir, 'run.json'), buildSnapshot(undefined));
      }

      options.onProgress?.({
        completed,
        total,
        arm: step.arm,
        branch: step.branch,
        caseId: step.packCase.id,
        session2LatencyMs: rec.session2LatencyMs,
        session3LatencyMs: rec.session3LatencyMs,
        guardrailTriggered: rec.guardrailTriggered,
        guardrailSanitized: rec.guardrailSanitized,
      });
    }
  } catch (err: unknown) {
    if (options.outDir && records.length > 0) {
      const partial = buildSnapshot({
        reason: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
      await writeJsonAtomic(path.join(options.outDir, 'run.partial.json'), partial).catch(
        () => undefined,
      );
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
