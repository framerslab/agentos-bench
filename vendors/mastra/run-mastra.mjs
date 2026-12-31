#!/usr/bin/env node
/**
 * Mastra (@mastra/memory + @mastra/libsql) — reproducible LongMemEval-S vendor adapter.
 *
 * Uses Mastra's documented `Memory` + `LibSQLStore` + `LibSQLVector` APIs with strict
 * per-case SQLite isolation (unique temp DB per case, deleted on completion), identical
 * v11 reader prompt, identical LongMemEval upstream judge rubric, and `agentos-bench`
 * pricing + run JSON output shape.
 *
 * Modes:
 *   - `semantic-recall` (default and currently supported): Mastra's resource-scoped
 *     `semanticRecall` over LibSQLVector with OpenAI embeddings (`--embedder`, default
 *     `text-embedding-3-small`).
 *   - `observational-memory` (not yet implemented in this direct-Memory adapter):
 *     Mastra's Observational Memory executes inside the `Agent` input/output processor
 *     lifecycle rather than `memory.saveMessages()` / `memory.recall()`, so passing
 *     `--mode observational-memory` is explicitly rejected until a full Agent-lifecycle
 *     path is added.
 */

import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_EMBEDDER_MODEL,
  DEFAULT_JUDGE_MODEL,
  DEFAULT_READER_MODEL,
  RUBRIC_VERSION,
  aggregateVendorRun,
  buildJudgePrompt,
  buildV11ReaderPrompt,
  installOpenAIFetchUsageTap,
  invokeOpenAI,
  loadLongMemEvalCases,
  parseJudgeReply,
  parseSessionDate,
  parseVendorArgs,
  requireEnv,
  writeRunJson,
} from '../_shared/harness.mjs';

const VENDOR_ID = 'mastra';
const VENDOR_SOURCE = 'https://github.com/mastra-ai/mastra';
const DATE_PREFIX_RE = /^\[\d{4}[/-]\d{2}[/-]\d{2}\b/;

const USAGE = `Usage: node run-mastra.mjs --dataset <path> --output <path> [options]

Options:
  --dataset <path>                      Path to longmemeval_s.json (required)
  --output <path>                       Output run JSON path (required)
  --ids-file <path>                     Optional JSON array, { tuning: [...] }, or newline-separated case IDs
  --limit <n>                           Optional cap on cases processed
  --reader <model>                      Reader model (default: ${DEFAULT_READER_MODEL})
  --embedder <model>                    OpenAI embedding model (default: ${DEFAULT_EMBEDDER_MODEL})
  --judge-model <model>                 Judge model (default: ${DEFAULT_JUDGE_MODEL})
  --skip-judge                          Skip judging (write answers only for external cross-grading)
  --top-k <n>                           Semantic recall topK per question (default: 20)
  --mode <semantic-recall>              Mastra memory mode (default: semantic-recall)
  --bootstrap-resamples <n>             Bootstrap resamples for 95% CI (default: 10000)
  -h, --help                            Show this help text

Environment:
  OPENAI_API_KEY                        Required (reader, judge, and embeddings)
`;

export function embeddingDimensionsFor(embedder) {
  if (/3-large/.test(embedder)) return 3072;
  return 1536;
}

function sanitizeId(raw) {
  return String(raw).replace(/[^a-zA-Z0-9_-]/g, '_');
}

export function validateMastraMode(mode) {
  if (mode === 'semantic-recall') return;
  if (mode === 'observational-memory') {
    throw new Error(
      '--mode observational-memory is not supported by this direct Memory.saveMessages()/Memory.recall() adapter: ' +
        'in @mastra/memory >= 1.1.0, Observational Memory executes via the Agent input/output processor lifecycle ' +
        'rather than saveMessages()/recall(). Use --mode semantic-recall or contribute an Agent-lifecycle PR.',
    );
  }
  throw new Error(`--mode must be "semantic-recall" (got '${mode}').`);
}

export function formatMastraSessionMessages({ session, caseSlug, sessionIdx, threadId, resourceId }) {
  const baseDate = parseSessionDate(session.date);
  const datePrefix = session.date ? `[${session.date}] ` : '';
  return (session.turns || [])
    .filter((t) => typeof t?.content === 'string' && t.content.length > 0)
    .map((t, tIdx) => {
      const origRole = t.role || 'user';
      // Mastra stores user/assistant roles; preserve system/tool turns as role-labeled historical data.
      const mastraRole = origRole === 'assistant' ? 'assistant' : 'user';
      return {
        id: `${caseSlug}_s${sessionIdx}_t${tIdx}`,
        threadId,
        resourceId,
        role: mastraRole,
        content: {
          format: 2,
          parts: [{ type: 'text', text: `${datePrefix}${origRole}: ${t.content}` }],
        },
        createdAt: new Date(baseDate.getTime() + tIdx * 10_000),
      };
    });
}

function extractMessageText(msg) {
  if (!msg) return '';
  const content = msg.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : part?.text ?? ''))
      .filter(Boolean)
      .join('\n')
      .trim();
  }
  if (content && typeof content === 'object') {
    if (Array.isArray(content.parts)) {
      return content.parts
        .map((part) => (typeof part === 'string' ? part : part?.text ?? ''))
        .filter(Boolean)
        .join('\n')
        .trim();
    }
    if (typeof content.content === 'string') return content.content.trim();
    if (typeof content.text === 'string') return content.text.trim();
  }
  return '';
}

export function normalizeRecalledMessages(raw) {
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(raw?.messages)
      ? raw.messages
      : Array.isArray(raw?.messagesV2)
        ? raw.messagesV2
        : [];

  return list
    .map((msg) => {
      const text = extractMessageText(msg);
      const role = msg?.role ? `${msg.role}: ` : '';
      const score =
        typeof msg?.score === 'number' && Number.isFinite(msg.score)
          ? msg.score
          : typeof msg?.similarity === 'number' && Number.isFinite(msg.similarity)
            ? msg.similarity
            : null;
      const content = DATE_PREFIX_RE.test(text) ? text : `${role}${text}`;
      return { content: content.trim(), score };
    })
    .filter((item) => item.content.length > 0);
}

function readInstalledSdkVersions() {
  const req = createRequire(import.meta.url);
  const versions = {};
  for (const pkg of ['@mastra/core', '@mastra/memory', '@mastra/libsql', 'openai']) {
    try {
      const meta = req(`${pkg}/package.json`);
      if (meta?.version) versions[pkg] = meta.version;
    } catch {
      // Package may not be installed in offline test contexts.
    }
  }
  return versions;
}

function createMastraMemory({ Memory, LibSQLStore, LibSQLVector, dbUrl, caseSlug, embedder, topK }) {
  const storage = new LibSQLStore({
    id: `storage_${caseSlug}`,
    url: dbUrl,
  });

  const vector = new LibSQLVector({
    id: `vector_${caseSlug}`,
    url: dbUrl,
  });

  const embedderId = embedder.includes('/') ? embedder : `openai/${embedder}`;

  return new Memory({
    storage,
    vector,
    embedder: embedderId,
    embeddingDimension: embeddingDimensionsFor(embedder),
    options: {
      lastMessages: 0,
      semanticRecall: {
        topK,
        messageRange: { before: 1, after: 1 },
        scope: 'resource',
      },
    },
  });
}

async function recallFromMastra(memory, { threadId, resourceId, query, topK }) {
  if (typeof memory.recall === 'function') {
    return memory.recall({
      threadId,
      resourceId,
      vectorSearchString: query,
      perPage: topK,
    });
  }
  if (typeof memory.query === 'function') {
    return memory.query({
      threadId,
      resourceId,
      selectBy: {
        vectorSearchString: query,
      },
      threadConfig: {
        semanticRecall: {
          topK,
          messageRange: { before: 1, after: 1 },
          scope: 'resource',
        },
      },
    });
  }
  throw new Error('Installed @mastra/memory version exposes neither recall() nor query().');
}

function buildRunPayload({ args, runNonce, sdkVersions, casesOut, startedAt, completedAt, runStatus }) {
  return aggregateVendorRun({
    vendor: VENDOR_ID,
    vendorSource: VENDOR_SOURCE,
    runStatus,
    config: {
      mode: args.mode,
      runNonce,
      sdkVersions,
      reader: args.reader,
      embedder: args.embedder,
      judge: args.skipJudge ? null : args.judgeModel,
      skipJudge: args.skipJudge,
      topK: args.topK,
    },
    cases: casesOut,
    startedAt,
    completedAt,
    bootstrapResamples: args.bootstrapResamples,
  });
}

async function main() {
  const args = parseVendorArgs(process.argv.slice(2), {
    mode: 'semantic-recall',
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

  validateMastraMode(args.mode);

  const openaiKey = requireEnv('OPENAI_API_KEY', 'Mastra adapter reader/judge/embeddings');

  const cases = await loadLongMemEvalCases(args.dataset, {
    idsFile: args.idsFile,
    limit: args.limit,
  });

  const [{ default: OpenAI }, { Memory }, { LibSQLStore, LibSQLVector }] = await Promise.all([
    import('openai'),
    import('@mastra/memory'),
    import('@mastra/libsql'),
  ]);

  const openai = new OpenAI({ apiKey: openaiKey });
  const runNonce = randomUUID().replace(/-/g, '');
  const sdkVersions = readInstalledSdkVersions();
  const tap = installOpenAIFetchUsageTap();
  const startedAt = new Date().toISOString();
  const casesOut = [];

  try {
    for (let idx = 0; idx < cases.length; idx += 1) {
      const c = cases[idx];
      const caseSlug = sanitizeId(`${runNonce}_${idx}_${c.id}`);
      const resourceId = `lme_res_${caseSlug}`;
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-bench-mastra-'));
      const dbPath = path.join(tmpDir, `${caseSlug}.db`);
      const dbUrl = `file:${dbPath}`;

      tap.startCase();
      let ingestLatencyMs = null;
      let queryLatencyMs = null;
      let excerpts = [];
      let answerText = '';
      let readerTokensIn = 0;
      let readerTokensOut = 0;
      let readerUsd = 0;
      let errorMsg;

      try {
        const memory = createMastraMemory({
          Memory,
          LibSQLStore,
          LibSQLVector,
          dbUrl,
          caseSlug,
          embedder: args.embedder,
          topK: args.topK,
        });
        tap.instrumentObjectOpenAIClients(memory, {
          defaultEmbedderModel: args.embedder,
        });

        // 1. Ingest each LongMemEval haystack session into its own Mastra thread under resourceId
        const tIngest = performance.now();
        try {
          for (let sIdx = 0; sIdx < c.haystack.length; sIdx += 1) {
            const session = c.haystack[sIdx];
            const hasContent = (session.turns || []).some(
              (t) => typeof t?.content === 'string' && t.content.length > 0,
            );
            if (!hasContent) continue;

            const thread = await memory.createThread({
              resourceId,
              title: session.sessionId,
              metadata: { sessionDate: session.date },
            });

            const messages = formatMastraSessionMessages({
              session,
              caseSlug,
              sessionIdx: sIdx,
              threadId: thread.id,
              resourceId,
            });
            if (messages.length === 0) continue;

            await memory.saveMessages({ messages });
          }
        } finally {
          ingestLatencyMs = performance.now() - tIngest;
        }

        // 2. Recall across all sessions for this resourceId using an empty query thread
        //    so `perPage` never injects unrelated recent turns from the last session thread.
        const tQuery = performance.now();
        try {
          const queryThread = await memory.createThread({
            resourceId,
            title: `query_${caseSlug}`,
          });
          const recalledRaw = await recallFromMastra(memory, {
            threadId: queryThread.id,
            resourceId,
            query: c.question,
            topK: args.topK,
          });
          excerpts = normalizeRecalledMessages(recalledRaw);

          const systemPrompt = buildV11ReaderPrompt({
            questionDate: c.questionDate,
            excerpts,
          });

          tap.pause();
          let readerRes;
          try {
            readerRes = await invokeOpenAI(openai, {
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
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }

      const sdkUsage = tap.snapshot();
      const adapterUsd = readerUsd + sdkUsage.usd;
      const totalLatencyMs = (ingestLatencyMs ?? 0) + (queryLatencyMs ?? 0);

      // 3. Judge using verbatim LongMemEval upstream rubric (skip on --skip-judge or execution error)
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
          const judgeRes = await invokeOpenAI(openai, {
            model: args.judgeModel,
            user: judgePrompt,
            maxTokens: 16,
            temperature: 0,
          });
          const verdict = parseJudgeReply(judgeRes.text);
          passed = verdict.correct;
          score = verdict.score;
          graded = true;
          judgeUsd = judgeRes.usd;
          judgeTokensIn = judgeRes.tokensIn;
          judgeTokensOut = judgeRes.tokensOut;
          judgeReasoning = judgeRes.text;
          judgeModelUsed = judgeRes.model;
        } catch (err) {
          judgeError = err instanceof Error ? err.message : String(err);
          passed = null;
          score = null;
          graded = false;
          judgeModelUsed = 'judge-error';
          process.stderr.write(
            `[mastra warn] Judge failed for case ${c.id}; preserving answer as ungraded: ${judgeError}\n`,
          );
        } finally {
          tap.resume();
        }
      }

      casesOut.push({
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
          vendorMode: args.mode,
          resourceId,
          retrievedCount: excerpts.length,
          ingestLatencyMs,
          queryLatencyMs,
          questionDate: c.questionDate,
          sdkUsageCalls: sdkUsage.calls,
        },
        ...(errorMsg ? { error: errorMsg } : {}),
        ...(judgeError ? { judgeError } : {}),
      });

      // Checkpoint atomically after each completed case so judge/network outages never lose paid answers.
      const checkpointPayload = buildRunPayload({
        args,
        runNonce,
        sdkVersions,
        casesOut,
        startedAt,
        completedAt: new Date().toISOString(),
        runStatus: 'partial',
      });
      await writeRunJson(args.output, checkpointPayload);

      const statusLabel = errorMsg
        ? 'ERROR'
        : judgeError
          ? 'UNGRADED(judge-err)'
          : args.skipJudge
            ? 'answered'
            : passed
              ? 'PASS'
              : 'FAIL';
      const ingestLabel = ingestLatencyMs !== null ? `${ingestLatencyMs.toFixed(0)}ms` : 'n/a';
      const queryLabel = queryLatencyMs !== null ? `${queryLatencyMs.toFixed(0)}ms` : 'n/a';
      process.stderr.write(
        `[mastra ${idx + 1}/${cases.length}] ${c.id} (${c.type}) ${statusLabel} ` +
          `ingest=${ingestLabel} query=${queryLabel} usd=$${(adapterUsd + judgeUsd).toFixed(4)}\n`,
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
        `passed=${payload.passedCases}/${payload.totalCases} errors=${payload.errorCases}\n` +
        `  totalUsd=$${payload.totalUsd.toFixed(4)} costPerCorrect=$${payload.costPerCorrect.toFixed(4)} ` +
        `(includes judge $${payload.totalJudgeUsd.toFixed(4)})\n`
      : `  gradingStatus=${payload.gradingStatus} totalCases=${payload.totalCases} ` +
        `ungraded=${payload.ungradedCases} errors=${payload.errorCases} (regrade before bench compare)\n` +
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
