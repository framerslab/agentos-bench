#!/usr/bin/env node
/**
 * Mem0 (mem0ai) — reproducible LongMemEval-S vendor adapter.
 *
 * Uses Mem0's documented default memory ingestion (`add`) and semantic retrieval
 * (`search`) APIs with strict per-case user/collection isolation, identical v11
 * reader prompt, identical LongMemEval upstream judge rubric, and `agentos-bench`
 * pricing + run JSON output shape.
 *
 * Modes:
 *   - OSS local mode (default when MEM0_API_KEY is unset): `Memory` from `mem0ai/oss`
 *     with in-memory SQLite vector store (`dbPath: ':memory:'`) and OpenAI extractor + embedder.
 *   - Managed cloud mode (when MEM0_API_KEY is set or `--mode cloud`): `MemoryClient`
 *     from `mem0ai`, isolated per case by unique `user_id` with synchronous ingest
 *     (`async_mode: false`) and cleanup on exit.
 */

import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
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
  parseVendorArgs,
  requireEnv,
  writeRunJson,
} from '../_shared/harness.mjs';

const VENDOR_ID = 'mem0';
const VENDOR_SOURCE = 'https://github.com/mem0ai/mem0';
const DATE_PREFIX_RE = /^\[\d{4}[/-]\d{2}[/-]\d{2}\b/;

const USAGE = `Usage: node run-mem0.mjs --dataset <path> --output <path> [options]

Options:
  --dataset <path>              Path to longmemeval_s.json (required)
  --output <path>               Output run JSON path (required)
  --ids-file <path>             Optional JSON array, { tuning: [...] }, or newline-separated case IDs
  --limit <n>                   Optional cap on cases processed
  --reader <model>              Reader model (default: ${DEFAULT_READER_MODEL})
  --embedder <model>            Embedding model for OSS mode (default: ${DEFAULT_EMBEDDER_MODEL})
  --extractor-model <model>     Extraction LLM for OSS mode (default: gpt-4o-mini)
  --judge-model <model>         Judge model (default: ${DEFAULT_JUDGE_MODEL})
  --skip-judge                  Skip judging (write answers only for external cross-grading)
  --top-k <n>                   Max memories retrieved per question (default: 20)
  --mode <auto|oss|cloud>       Mem0 runtime mode (default: auto; cloud if MEM0_API_KEY set)
  --keep-remote                 In cloud mode, skip deleteAll cleanup after each case
  --bootstrap-resamples <n>     Bootstrap resamples for 95% CI (default: 10000)
  -h, --help                    Show this help text

Environment:
  OPENAI_API_KEY                Required (reader, judge, and OSS extractor/embedder)
  MEM0_API_KEY                  Optional; enables managed Mem0 Cloud mode when set
`;

export function embeddingDimensionsFor(embedder) {
  if (/3-large/.test(embedder)) return 3072;
  return 1536;
}

function sanitizeId(raw) {
  return String(raw).replace(/[^a-zA-Z0-9_-]/g, '_');
}

/**
 * Convert a LongMemEval session into Mem0 messages, preserving all supported
 * dataset roles (`user`, `assistant`, `system`, `tool`) by encoding non-user/
 * assistant turns as role-labeled historical data under the `user` role.
 */
export function formatSessionMessages(session) {
  const datePrefix = session.date ? `[${session.date}] ` : '';
  return (session.turns || [])
    .filter((t) => typeof t?.content === 'string' && t.content.length > 0)
    .map((t) => {
      const role = t.role || 'user';
      if (role === 'user' || role === 'assistant') {
        return {
          role,
          content: `${datePrefix}${t.content}`,
        };
      }
      return {
        role: 'user',
        content: `${datePrefix}[${role}]: ${t.content}`,
      };
    });
}

export function normalizeMem0Results(raw) {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.results) ? raw.results : [];
  return list
    .map((item) => {
      const text = String(item?.memory ?? item?.text ?? item?.content ?? '');
      const score = typeof item?.score === 'number' ? item.score : 0;
      const date = item?.metadata?.sessionDate || '';
      const content = date && !DATE_PREFIX_RE.test(text) ? `[${date}] ${text}` : text;
      return { content: content.trim(), score };
    })
    .filter((item) => item.content.length > 0);
}

export function buildOssMemoryConfig({ openaiKey, embedder, extractorModel, caseSlug }) {
  return {
    version: 'v1.1',
    vectorStore: {
      provider: 'memory',
      config: {
        collectionName: `lme_${caseSlug}`,
        dimension: embeddingDimensionsFor(embedder),
        dbPath: ':memory:',
      },
    },
    llm: {
      provider: 'openai',
      config: {
        apiKey: openaiKey,
        model: extractorModel,
      },
    },
    embedder: {
      provider: 'openai',
      config: {
        apiKey: openaiKey,
        model: embedder,
      },
    },
    historyDbPath: ':memory:',
  };
}

function readInstalledSdkVersions() {
  const req = createRequire(import.meta.url);
  const versions = {};
  for (const pkg of ['mem0ai', 'openai']) {
    try {
      const meta = req(`${pkg}/package.json`);
      if (meta?.version) versions[pkg] = meta.version;
    } catch {
      // Package may not be installed in offline test contexts.
    }
  }
  return versions;
}

async function createOssMemory({ openaiKey, embedder, extractorModel, caseSlug, tap }) {
  const { Memory } = await import('mem0ai/oss');
  const memory = new Memory(buildOssMemoryConfig({ openaiKey, embedder, extractorModel, caseSlug }));
  if (tap) {
    tap.instrumentObjectOpenAIClients(memory, {
      defaultChatModel: extractorModel,
      defaultEmbedderModel: embedder,
    });
  }
  return memory;
}

async function createCloudClient(mem0Key) {
  const { MemoryClient } = await import('mem0ai');
  return new MemoryClient({ apiKey: mem0Key });
}

async function deleteCloudNamespaceWithRetry(cloudClient, userId) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await cloudClient.deleteAll({ user_id: userId });
      return { status: 'ok' };
    } catch (err) {
      lastErr = err;
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
  }
  const message = lastErr instanceof Error ? lastErr.message : String(lastErr);
  return { status: 'failed', error: message };
}

function buildRunPayload({
  resolvedMode,
  args,
  runNonce,
  sdkVersions,
  cleanupFailures,
  casesOut,
  startedAt,
  completedAt,
  runStatus,
}) {
  return aggregateVendorRun({
    vendor: VENDOR_ID,
    vendorSource: VENDOR_SOURCE,
    runStatus,
    config: {
      mode: resolvedMode,
      runNonce,
      sdkVersions,
      reader: args.reader,
      embedder: args.embedder,
      extractorModel: resolvedMode === 'oss' ? args.extractorModel : 'managed-cloud',
      judge: args.skipJudge ? null : args.judgeModel,
      skipJudge: args.skipJudge,
      topK: args.topK,
      ...(cleanupFailures.length > 0 ? { cleanupFailures } : {}),
    },
    cases: casesOut,
    startedAt,
    completedAt,
    bootstrapResamples: args.bootstrapResamples,
  });
}

async function main() {
  const args = parseVendorArgs(process.argv.slice(2), {
    mode: 'auto',
    extractorModel: 'gpt-4o-mini',
    keepRemote: false,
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

  if (!['auto', 'oss', 'cloud'].includes(args.mode)) {
    throw new Error(`--mode must be one of: auto, oss, cloud (got '${args.mode}').`);
  }

  const openaiKey = requireEnv('OPENAI_API_KEY', 'Mem0 adapter reader/judge/OSS models');
  const mem0Key = process.env.MEM0_API_KEY?.trim() || '';
  const resolvedMode = args.mode === 'auto' ? (mem0Key ? 'cloud' : 'oss') : args.mode;

  if (resolvedMode === 'cloud' && !mem0Key) {
    throw new Error(
      'Missing required environment variable MEM0_API_KEY for --mode cloud. ' +
        'Set MEM0_API_KEY or run with --mode oss for local open-source mode.',
    );
  }

  const cases = await loadLongMemEvalCases(args.dataset, {
    idsFile: args.idsFile,
    limit: args.limit,
  });

  const { default: OpenAI } = await import('openai');
  const openai = new OpenAI({ apiKey: openaiKey });
  const cloudClient = resolvedMode === 'cloud' ? await createCloudClient(mem0Key) : null;
  const runNonce = randomUUID().replace(/-/g, '');
  const sdkVersions = readInstalledSdkVersions();
  const tap = installOpenAIFetchUsageTap();
  const startedAt = new Date().toISOString();
  const casesOut = [];
  const cleanupFailures = [];

  try {
    for (let idx = 0; idx < cases.length; idx += 1) {
      const c = cases[idx];
      const caseSlug = sanitizeId(`${runNonce}_${idx}_${c.id}`);
      const userId = `lme_${caseSlug}`;

      tap.startCase();
      let ingestLatencyMs = null;
      let queryLatencyMs = null;
      let excerpts = [];
      let answerText = '';
      let readerTokensIn = 0;
      let readerTokensOut = 0;
      let readerUsd = 0;
      let errorMsg;
      let cleanupStatus = resolvedMode === 'cloud' ? (args.keepRemote ? 'skipped' : 'pending') : 'not-applicable';
      let cleanupError;

      const ossMemory =
        resolvedMode === 'oss'
          ? await createOssMemory({
              openaiKey,
              embedder: args.embedder,
              extractorModel: args.extractorModel,
              caseSlug,
              tap,
            })
          : null;

      try {
        // 1. Ingest haystack sessions into Mem0 (isolated per case)
        const tIngest = performance.now();
        try {
          for (const session of c.haystack) {
            const messages = formatSessionMessages(session);
            if (messages.length === 0) continue;
            const metadata = {
              sessionId: session.sessionId,
              sessionDate: session.date,
            };
            if (resolvedMode === 'oss') {
              await ossMemory.add(messages, { userId, metadata });
            } else {
              await cloudClient.add(messages, { user_id: userId, metadata, async_mode: false });
            }
          }
        } finally {
          ingestLatencyMs = performance.now() - tIngest;
        }

        // 2. Query Mem0 + answer via shared v11 reader prompt
        const tQuery = performance.now();
        try {
          const searchRaw =
            resolvedMode === 'oss'
              ? await ossMemory.search(c.question, { userId, limit: args.topK })
              : await cloudClient.search(c.question, { user_id: userId, limit: args.topK });
          excerpts = normalizeMem0Results(searchRaw);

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
        if (resolvedMode === 'cloud' && cloudClient && !args.keepRemote) {
          const cleanup = await deleteCloudNamespaceWithRetry(cloudClient, userId);
          cleanupStatus = cleanup.status;
          if (cleanup.status === 'failed') {
            cleanupError = cleanup.error;
            cleanupFailures.push({ caseId: c.id, userId, error: cleanupError });
            process.stderr.write(
              `[mem0 warn] Cloud cleanup failed for case ${c.id} (userId=${userId}): ${cleanupError}\n`,
            );
          }
        }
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
            `[mem0 warn] Judge failed for case ${c.id}; preserving answer as ungraded: ${judgeError}\n`,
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
          vendorMode: resolvedMode,
          userId,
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
      });

      // Checkpoint atomically after each completed case so judge/network outages never lose paid answers.
      const checkpointPayload = buildRunPayload({
        resolvedMode,
        args,
        runNonce,
        sdkVersions,
        cleanupFailures,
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
        `[mem0 ${idx + 1}/${cases.length}] ${c.id} (${c.type}) ${statusLabel} ` +
          `ingest=${ingestLabel} query=${queryLabel} usd=$${(adapterUsd + judgeUsd).toFixed(4)}\n`,
      );
    }
  } finally {
    tap.uninstall();
  }

  const completedAt = new Date().toISOString();
  const payload = buildRunPayload({
    resolvedMode,
    args,
    runNonce,
    sdkVersions,
    cleanupFailures,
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
