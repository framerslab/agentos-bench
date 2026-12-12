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
 *   - `semantic-recall` (default): Mastra's resource-scoped `semanticRecall` over
 *     LibSQLVector with OpenAI embeddings (`--embedder`, default `text-embedding-3-small`).
 *   - `observational-memory`: enables Mastra's native `observationalMemory` option
 *     with `--observer-model` (default `gpt-6-luna`).
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import OpenAI from 'openai';
import { Memory } from '@mastra/memory';
import { LibSQLStore, LibSQLVector } from '@mastra/libsql';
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
  --mode <semantic-recall|observational-memory>
                                        Mastra memory mode (default: semantic-recall)
  --observer-model <model>              Observer model when --mode observational-memory (default: gpt-6-luna)
  --bootstrap-resamples <n>             Bootstrap resamples for 95% CI (default: 10000)
  -h, --help                            Show this help text

Environment:
  OPENAI_API_KEY                        Required (reader, judge, embeddings, and observer)
`;

function embeddingDimensionsFor(embedder) {
  if (/3-large/.test(embedder)) return 3072;
  return 1536;
}

function sanitizeId(raw) {
  return String(raw).replace(/[^a-zA-Z0-9_-]/g, '_');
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

function normalizeRecalledMessages(raw) {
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
      const score = typeof msg?.score === 'number' ? msg.score : 0;
      const content = text.startsWith('[') ? text : `${role}${text}`;
      return { content: content.trim(), score };
    })
    .filter((item) => item.content.length > 0);
}

function createMastraMemory({ dbUrl, caseSlug, embedder, topK, mode, observerModel }) {
  const storage = new LibSQLStore({
    id: `storage_${caseSlug}`,
    url: dbUrl,
  });

  const vector = new LibSQLVector({
    id: `vector_${caseSlug}`,
    url: dbUrl,
  });

  const embedderId = embedder.includes('/') ? embedder : `openai/${embedder}`;

  const options =
    mode === 'observational-memory'
      ? {
          lastMessages: 0,
          observationalMemory: {
            model: observerModel.includes('/') ? observerModel : `openai/${observerModel}`,
          },
          semanticRecall: {
            topK,
            messageRange: { before: 1, after: 1 },
            scope: 'resource',
          },
        }
      : {
          lastMessages: 0,
          semanticRecall: {
            topK,
            messageRange: { before: 1, after: 1 },
            scope: 'resource',
          },
        };

  return new Memory({
    storage,
    vector,
    embedder: embedderId,
    embeddingDimension: embeddingDimensionsFor(embedder),
    options,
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

async function main() {
  const args = parseVendorArgs(process.argv.slice(2), {
    mode: 'semantic-recall',
    observerModel: 'gpt-6-luna',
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

  if (!['semantic-recall', 'observational-memory'].includes(args.mode)) {
    throw new Error(
      `--mode must be one of: semantic-recall, observational-memory (got '${args.mode}').`,
    );
  }

  const openaiKey = requireEnv('OPENAI_API_KEY', 'Mastra adapter reader/judge/embeddings');

  const cases = await loadLongMemEvalCases(args.dataset, {
    idsFile: args.idsFile,
    limit: args.limit,
  });

  const openai = new OpenAI({ apiKey: openaiKey });
  const runNonce = Date.now().toString(36);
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
      let ingestLatencyMs = 0;
      let queryLatencyMs = 0;
      let excerpts = [];
      let answerText = '';
      let readerTokensIn = 0;
      let readerTokensOut = 0;
      let readerUsd = 0;
      let errorMsg;

      try {
        const memory = createMastraMemory({
          dbUrl,
          caseSlug,
          embedder: args.embedder,
          topK: args.topK,
          mode: args.mode,
          observerModel: args.observerModel,
        });

        // 1. Ingest each LongMemEval haystack session into its own Mastra thread under resourceId
        const tIngest = performance.now();
        let lastThreadId = '';
        for (let sIdx = 0; sIdx < c.haystack.length; sIdx += 1) {
          const session = c.haystack[sIdx];
          const filteredTurns = session.turns.filter(
            (t) => t.role === 'user' || t.role === 'assistant',
          );
          if (filteredTurns.length === 0) continue;

          const thread = await memory.createThread({
            resourceId,
            title: session.sessionId,
            metadata: { sessionDate: session.date },
          });
          lastThreadId = thread.id;

          const baseDate = parseSessionDate(session.date);
          const datePrefix = session.date ? `[${session.date}] ` : '';
          const messages = filteredTurns.map((t, tIdx) => ({
            id: `${caseSlug}_s${sIdx}_t${tIdx}`,
            threadId: thread.id,
            resourceId,
            role: t.role,
            content: {
              format: 2,
              parts: [{ type: 'text', text: `${datePrefix}${t.role}: ${t.content}` }],
            },
            createdAt: new Date(baseDate.getTime() + tIdx * 10_000),
          }));

          await memory.saveMessages({ messages });
        }
        ingestLatencyMs = performance.now() - tIngest;

        // 2. Recall across all sessions for this resourceId + answer via shared v11 reader prompt
        const tQuery = performance.now();
        const queryThread = await memory.createThread({
          resourceId,
          title: `query_${caseSlug}`,
        });
        const recalledRaw = await recallFromMastra(memory, {
          threadId: lastThreadId || queryThread.id,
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
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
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
          vendorMode: args.mode,
          retrievedCount: excerpts.length,
          ingestLatencyMs,
          queryLatencyMs,
          questionDate: c.questionDate,
          sdkUsageCalls: sdkUsage.calls,
        },
        ...(errorMsg ? { error: errorMsg } : {}),
      });

      process.stderr.write(
        `[mastra ${idx + 1}/${cases.length}] ${c.id} (${c.type}) ` +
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
      mode: args.mode,
      reader: args.reader,
      embedder: args.embedder,
      observerModel: args.mode === 'observational-memory' ? args.observerModel : null,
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
