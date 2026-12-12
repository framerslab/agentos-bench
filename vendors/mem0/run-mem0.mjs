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
 *     with in-memory vector store and OpenAI extractor + embedder.
 *   - Managed cloud mode (when MEM0_API_KEY is set or `--mode cloud`): `MemoryClient`
 *     from `mem0ai`, isolated per case by unique `user_id` with cleanup on exit.
 */

import { performance } from 'node:perf_hooks';
import process from 'node:process';
import OpenAI from 'openai';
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

function embeddingDimensionsFor(embedder) {
  if (/3-large/.test(embedder)) return 3072;
  return 1536;
}

function sanitizeId(raw) {
  return String(raw).replace(/[^a-zA-Z0-9_-]/g, '_');
}

function formatSessionMessages(session) {
  const datePrefix = session.date ? `[${session.date}] ` : '';
  return session.turns
    .filter((t) => t.role === 'user' || t.role === 'assistant')
    .map((t) => ({
      role: t.role,
      content: `${datePrefix}${t.content}`,
    }));
}

function normalizeMem0Results(raw) {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.results) ? raw.results : [];
  return list
    .map((item) => {
      const text = item?.memory ?? item?.text ?? item?.content ?? '';
      const score = typeof item?.score === 'number' ? item.score : 0;
      const date = item?.metadata?.sessionDate || item?.created_at || '';
      const content = date && !String(text).startsWith('[') ? `[${date}] ${text}` : String(text);
      return { content: content.trim(), score };
    })
    .filter((item) => item.content.length > 0);
}

async function createOssMemory({ openaiKey, embedder, extractorModel, caseSlug }) {
  const { Memory } = await import('mem0ai/oss');
  return new Memory({
    version: 'v1.1',
    vectorStore: {
      provider: 'memory',
      config: {
        collectionName: `lme_${caseSlug}`,
        dimension: embeddingDimensionsFor(embedder),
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
  });
}

async function createCloudClient(mem0Key) {
  const { MemoryClient } = await import('mem0ai');
  return new MemoryClient({ apiKey: mem0Key });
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

  const openai = new OpenAI({ apiKey: openaiKey });
  const cloudClient = resolvedMode === 'cloud' ? await createCloudClient(mem0Key) : null;
  const runNonce = Date.now().toString(36);
  const tap = installOpenAIFetchUsageTap();
  const startedAt = new Date().toISOString();
  const casesOut = [];

  try {
    for (let idx = 0; idx < cases.length; idx += 1) {
      const c = cases[idx];
      const caseSlug = sanitizeId(`${runNonce}_${idx}_${c.id}`);
      const userId = `lme_${caseSlug}`;

      tap.startCase();
      let ingestLatencyMs = 0;
      let queryLatencyMs = 0;
      let excerpts = [];
      let answerText = '';
      let readerTokensIn = 0;
      let readerTokensOut = 0;
      let readerUsd = 0;
      let errorMsg;

      const ossMemory =
        resolvedMode === 'oss'
          ? await createOssMemory({
              openaiKey,
              embedder: args.embedder,
              extractorModel: args.extractorModel,
              caseSlug,
            })
          : null;

      try {
        // 1. Ingest haystack sessions into Mem0 (isolated per case)
        const tIngest = performance.now();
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
            await cloudClient.add(messages, { user_id: userId, metadata });
          }
        }
        ingestLatencyMs = performance.now() - tIngest;

        // 2. Query Mem0 + answer via shared v11 reader prompt
        const tQuery = performance.now();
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
        const readerRes = await invokeOpenAI(openai, {
          model: args.reader,
          system: systemPrompt,
          user: c.question,
          maxTokens: 512,
          temperature: 0,
        });
        tap.resume();

        answerText = readerRes.text;
        readerTokensIn = readerRes.tokensIn;
        readerTokensOut = readerRes.tokensOut;
        readerUsd = readerRes.usd;
        queryLatencyMs = performance.now() - tQuery;
      } catch (err) {
        errorMsg = err instanceof Error ? err.message : String(err);
        answerText = `[error: ${errorMsg}]`;
      } finally {
        if (resolvedMode === 'cloud' && cloudClient && !args.keepRemote) {
          try {
            await cloudClient.deleteAll({ user_id: userId });
          } catch {
            // Best-effort remote cleanup; never mask the case outcome.
          }
        }
      }

      const sdkUsage = tap.snapshot();
      const totalCaseTokensIn = readerTokensIn + sdkUsage.chatTokensIn;
      const totalCaseTokensOut = readerTokensOut + sdkUsage.chatTokensOut;
      const totalCaseUsd = readerUsd + sdkUsage.usd;

      // 3. Judge using verbatim LongMemEval upstream rubric (optional --skip-judge)
      let passed = false;
      let score = 0;
      let judgeUsd = 0;
      let judgeTokensIn = 0;
      let judgeTokensOut = 0;
      let judgeReasoning = '';
      let judgeModelUsed = 'skipped';

      if (!args.skipJudge) {
        tap.pause();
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
        judgeUsd = judgeRes.usd;
        judgeTokensIn = judgeRes.tokensIn;
        judgeTokensOut = judgeRes.tokensOut;
        judgeReasoning = judgeRes.text;
        judgeModelUsed = judgeRes.model;
      }

      casesOut.push({
        caseId: c.id,
        type: c.type,
        question: c.question,
        expected: c.expected,
        actualOutput: answerText,
        score,
        passed,
        latencyMs: queryLatencyMs,
        ingestLatencyMs,
        queryLatencyMs,
        tokensIn: totalCaseTokensIn,
        tokensOut: totalCaseTokensOut,
        usd: totalCaseUsd,
        judgeUsd,
        judgeTokens: judgeTokensIn + judgeTokensOut,
        tokens: {
          readerIn: totalCaseTokensIn,
          readerOut: totalCaseTokensOut,
          judgeIn: judgeTokensIn,
          judgeOut: judgeTokensOut,
          embeddingIn: sdkUsage.embeddingTokensIn,
        },
        scoreMetadata: {
          judgeModel: judgeModelUsed,
          reasoning: judgeReasoning,
          rubricVersion: RUBRIC_VERSION,
          abstention: c.abstention,
          ...(args.skipJudge ? { skipped: true } : {}),
        },
        metadata: {
          caseType: c.type,
          type: c.type,
          expected: c.expected,
          abstention: c.abstention,
          vendor: VENDOR_ID,
          vendorMode: resolvedMode,
          retrievedCount: excerpts.length,
          ingestLatencyMs,
          queryLatencyMs,
          questionDate: c.questionDate,
          sdkUsageCalls: sdkUsage.calls,
        },
        ...(errorMsg ? { error: errorMsg } : {}),
      });

      process.stderr.write(
        `[mem0 ${idx + 1}/${cases.length}] ${c.id} (${c.type}) ` +
          `${args.skipJudge ? 'answered' : passed ? 'PASS' : 'FAIL'} ` +
          `ingest=${ingestLatencyMs.toFixed(0)}ms query=${queryLatencyMs.toFixed(0)}ms usd=$${totalCaseUsd.toFixed(4)}\n`,
      );
    }
  } finally {
    tap.uninstall();
  }

  const completedAt = new Date().toISOString();
  const payload = aggregateVendorRun({
    vendor: VENDOR_ID,
    vendorSource: VENDOR_SOURCE,
    config: {
      mode: resolvedMode,
      reader: args.reader,
      embedder: args.embedder,
      extractorModel: resolvedMode === 'oss' ? args.extractorModel : 'managed-cloud',
      judge: args.skipJudge ? null : args.judgeModel,
      skipJudge: args.skipJudge,
      topK: args.topK,
    },
    cases: casesOut,
    startedAt,
    completedAt,
    bootstrapResamples: args.bootstrapResamples,
  });

  await writeRunJson(args.output, payload);
  process.stdout.write(
    `Wrote ${args.output}\n` +
      `  accuracy=${(payload.accuracy * 100).toFixed(1)}% ` +
      `[${(payload.accuracyCI.ciLo * 100).toFixed(1)}, ${(payload.accuracyCI.ciHi * 100).toFixed(1)}] ` +
      `passed=${payload.passedCases}/${payload.totalCases}\n` +
      `  totalUsd=$${payload.totalUsd.toFixed(4)} costPerCorrect=$${payload.costPerCorrect.toFixed(4)} ` +
      `(excludes judge $${payload.totalJudgeUsd.toFixed(4)})\n` +
      `  query latency avg=${payload.avgLatencyMs.toFixed(0)}ms p50=${payload.p50LatencyMs.toFixed(0)}ms p95=${payload.p95LatencyMs.toFixed(0)}ms\n` +
      `  ingest latency avg=${payload.avgIngestLatencyMs.toFixed(0)}ms p50=${payload.p50IngestLatencyMs.toFixed(0)}ms p95=${payload.p95IngestLatencyMs.toFixed(0)}ms\n`,
  );
}

main().catch((err) => {
  process.stderr.write(`Fatal error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
