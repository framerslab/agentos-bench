#!/usr/bin/env node
/**
 * Letta (@letta-ai/letta-client, formerly MemGPT) — reproducible LongMemEval-S and persona vendor adapter.
 *
 * Uses Letta's stateful agent API with persistent Core Memory blocks (`persona` + `human`)
 * and vector-indexed Archival Memory passages (`passages.create` / `passages.search`), strict
 * per-case agent isolation (creating a dedicated Letta agent per case and deleting it on exit
 * with retry + `cleanupStatus` logging), identical v11 reader prompt for LongMemEval-S,
 * verbatim LongMemEval upstream judge rubrics, and `agentos-bench` pricing + run JSON output.
 *
 * Connection modes:
 *   - Local self-hosted server (default when LETTA_API_KEY is unset): connects to
 *     `LETTA_BASE_URL` (default `http://127.0.0.1:8283`, e.g. local Docker `letta/letta:latest`).
 *   - Letta Cloud (when `LETTA_API_KEY` is set or `--mode cloud`): authenticates with
 *     `LETTA_API_KEY` against Letta Cloud (`https://api.letta.com` unless `LETTA_BASE_URL` is set).
 */

import { randomUUID } from 'node:crypto';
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
  buildPersonaCardInstructions,
  buildPersonaProbeJudgePrompt,
  buildV11ReaderPrompt,
  classifyJudgeReply,
  evaluateStyleAdherence,
  exactCallbackHit,
  installOpenAIFetchUsageTap,
  invokeOpenAI,
  loadLongMemEvalCases,
  loadPersonaPackCases,
  parseVendorArgs,
  requireEnv,
  writeRunJson,
} from '../_shared/harness.mjs';

const VENDOR_ID = 'letta';
const VENDOR_SOURCE = 'https://github.com/letta-ai/letta';
export const DEFAULT_LETTA_BASE_URL = 'http://127.0.0.1:8283';
export const DEFAULT_LETTA_CLOUD_URL = 'https://api.letta.com';
const SUPPORTED_BENCHMARKS = [BENCHMARK_ID, PERSONA_BENCHMARK_ID];
const SUPPORTED_MODES = ['auto', 'local', 'cloud'];
const DATE_PREFIX_RE = /^\[\d{4}[/-]\d{2}[/-]\d{2}\b/;

const USAGE = `Usage: node run-letta.mjs --dataset <path> --output <path> [options]

Options:
  --dataset <path>                      Path to longmemeval_s.json or persona-pack/1 JSON (required)
  --output <path>                       Output run JSON path (required)
  --benchmark <longmemeval-s|persona>   Benchmark mode (default: ${BENCHMARK_ID})
  --ids-file <path>                     Optional JSON array, { tuning: [...] }, or newline-separated case/script IDs
  --limit <n>                           Optional cap on cases processed
  --reader <model>                      Reader / reply model (default: ${DEFAULT_READER_MODEL})
  --embedder <model>                    OpenAI embedding model configured on each Letta agent (default: ${DEFAULT_EMBEDDER_MODEL})
  --agent-model <model>                 Letta stateful agent LLM handle (default: openai/gpt-4o-mini)
  --judge-model <model>                 Judge model (default: ${DEFAULT_JUDGE_MODEL})
  --skip-judge                          Skip judging (write answers only for external cross-grading)
  --top-k <n>                           Max archival passages retrieved per query (default: 20)
  --mode <auto|local|cloud>             Letta server mode (default: auto; cloud if LETTA_API_KEY set)
  --keep-remote                         Skip deleting the per-case Letta agent after each case
  --bootstrap-resamples <n>             Bootstrap resamples for 95% CI (default: 10000)
  -h, --help                            Show this help text

Environment:
  OPENAI_API_KEY                        Required (reader and judge models)
  LETTA_BASE_URL                        Optional; Letta server URL (default: ${DEFAULT_LETTA_BASE_URL} in local mode; non-loopback requires https://)
  LETTA_LOCAL_API_KEY                   Optional; bearer credential for an authenticated self-hosted Letta server (never uses LETTA_API_KEY)
  LETTA_API_KEY                         Optional; Letta Cloud API key (required for --mode cloud; never sent to self-hosted servers)
`;

function sanitizeId(raw) {
  return String(raw).replace(/[^a-zA-Z0-9_-]/g, '_');
}

export function validateLettaBenchmark(benchmark) {
  if (!SUPPORTED_BENCHMARKS.includes(benchmark)) {
    throw new Error(
      `Unsupported --benchmark "${benchmark}" for Letta adapter. ` +
        `Supported values: ${SUPPORTED_BENCHMARKS.join(', ')}.`,
    );
  }
}

export function validateLettaMode(mode) {
  if (!SUPPORTED_MODES.includes(mode)) {
    throw new Error(`--mode must be one of: ${SUPPORTED_MODES.join(', ')} (got '${mode}').`);
  }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function isLoopbackHost(hostname) {
  return LOOPBACK_HOSTS.has(String(hostname || '').toLowerCase());
}

function isVerifiedLettaCloudOrigin(parsedUrl) {
  if (parsedUrl.protocol !== 'https:') return false;
  const host = parsedUrl.hostname.toLowerCase();
  return host === 'api.letta.com' || host.endsWith('.letta.com');
}

/**
 * Strip any credentials, query string, or fragment from a base URL before writing
 * it into run JSON artifacts so secrets can never leak into checkpoints or reports.
 */
export function sanitizeBaseUrlForConfig(rawUrl) {
  const parsed = new URL(String(rawUrl));
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.protocol}//${parsed.host}${cleanPath}`;
}

/**
 * Resolve Letta server connection parameters cleanly and securely from CLI mode and env vars:
 * - Keeps `LETTA_API_KEY` strictly bound to verified HTTPS Letta Cloud origins (`*.letta.com`).
 * - Uses `LETTA_LOCAL_API_KEY` (or explicit `null`) for self-hosted servers so the SDK never
 *   sends `LETTA_API_KEY` to a local/self-hosted server or re-reads it from `process.env`.
 * - Enforces HTTPS for any non-loopback `LETTA_BASE_URL` and rejects embedded URL credentials,
 *   query strings, or fragments.
 */
export function resolveLettaConnection({
  mode = 'auto',
  baseUrlEnv = process.env.LETTA_BASE_URL,
  apiKeyEnv = process.env.LETTA_API_KEY,
  localApiKeyEnv = process.env.LETTA_LOCAL_API_KEY,
} = {}) {
  validateLettaMode(mode);
  const cloudApiKey = typeof apiKeyEnv === 'string' ? apiKeyEnv.trim() : '';
  const localApiKey = typeof localApiKeyEnv === 'string' ? localApiKeyEnv.trim() : '';
  const rawBaseUrl = typeof baseUrlEnv === 'string' ? baseUrlEnv.trim() : '';
  const resolvedMode = mode === 'auto' ? (cloudApiKey && !rawBaseUrl ? 'cloud' : 'local') : mode;

  if (resolvedMode === 'cloud' && !cloudApiKey) {
    throw new Error(
      'Missing required environment variable LETTA_API_KEY for --mode cloud. ' +
        'Export LETTA_API_KEY or run with --mode local against a local Letta server (default http://127.0.0.1:8283).',
    );
  }

  const candidateUrl =
    rawBaseUrl || (resolvedMode === 'cloud' ? DEFAULT_LETTA_CLOUD_URL : DEFAULT_LETTA_BASE_URL);

  let parsed;
  try {
    parsed = new URL(candidateUrl);
  } catch {
    throw new Error(`Invalid LETTA_BASE_URL "${candidateUrl}": expected an http:// or https:// URL.`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported LETTA_BASE_URL scheme "${parsed.protocol}": only http:// and https:// are allowed.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(
      'Refusing LETTA_BASE_URL containing embedded credentials. Pass credentials via LETTA_LOCAL_API_KEY (self-hosted) or LETTA_API_KEY (cloud).',
    );
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Refusing LETTA_BASE_URL containing query parameters or fragments.');
  }

  if (resolvedMode === 'cloud') {
    if (!isVerifiedLettaCloudOrigin(parsed)) {
      throw new Error(
        `Refusing --mode cloud with non-cloud LETTA_BASE_URL "${sanitizeBaseUrlForConfig(parsed.toString())}": ` +
          'cloud credentials (LETTA_API_KEY) may only be sent to verified HTTPS Letta Cloud origins (https://api.letta.com). ' +
          'Unset LETTA_BASE_URL for Letta Cloud or use --mode local for self-hosted servers.',
      );
    }
  } else if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    throw new Error(
      `Refusing plaintext http:// LETTA_BASE_URL for non-loopback host "${parsed.hostname}". ` +
        'Use https:// for remote Letta servers or bind local Docker strictly to 127.0.0.1/localhost.',
    );
  }

  const sanitizedUrl = sanitizeBaseUrlForConfig(parsed.toString());
  return {
    resolvedMode,
    baseURL: sanitizedUrl,
    apiKey: resolvedMode === 'cloud' ? cloudApiKey : localApiKey || null,
  };
}

/**
 * Build SDK constructor options, always passing `apiKey: null` when unauthenticated so
 * `@letta-ai/letta-client` never falls back to reading `process.env.LETTA_API_KEY` on local runs.
 */
export function buildLettaClientOptions({ baseURL, apiKey }) {
  return {
    baseURL,
    baseUrl: baseURL,
    apiKey: apiKey ?? null,
    ...(apiKey ? { token: apiKey } : {}),
  };
}

/**
 * Format OpenAI embedding model ID into Letta's `provider/model` handle format.
 */
export function formatLettaEmbeddingHandle(embedder) {
  const trimmed = String(embedder || DEFAULT_EMBEDDER_MODEL).trim();
  return trimmed.includes('/') ? trimmed : `openai/${trimmed}`;
}

/**
 * Format Letta agent model handle, defaulting bare OpenAI model names to `openai/<model>`.
 */
export function formatLettaModelHandle(model) {
  const trimmed = String(model || 'openai/gpt-4o-mini').trim();
  return trimmed.includes('/') ? trimmed : `openai/${trimmed}`;
}

/**
 * Build Letta persistent Core Memory blocks (`persona` + `human`) for either
 * LongMemEval-S or a `persona-pack/1` character card.
 *
 * Intentionally excludes `card.styleRules` so evaluator regex checks are never leaked
 * into the model prompt (matching `src/benchmarks/persona/instructions.ts`).
 */
export function buildLettaMemoryBlocks({ benchmark = BENCHMARK_ID, card = null, userName = '' } = {}) {
  if (benchmark === PERSONA_BENCHMARK_ID && card) {
    const personaValue = buildPersonaCardInstructions(card);
    const humanValue = userName
      ? `Conversation partner name: ${userName}. Persistent facts and cross-session details are stored in archival memory.`
      : 'Conversation partner details and cross-session memories are stored in archival memory.';

    return [
      { label: 'persona', value: personaValue, limit: 8000 },
      { label: 'human', value: humanValue, limit: 5000 },
    ];
  }

  return [
    {
      label: 'persona',
      value:
        'You are a precise long-term memory assistant evaluated on multi-session recall. ' +
        'Preserve exact names, numbers, and bracketed session dates.',
      limit: 5000,
    },
    {
      label: 'human',
      value:
        'LongMemEval conversation participant. Historical session transcripts are indexed in archival memory passages.',
      limit: 5000,
    },
  ];
}

/**
 * Convert a LongMemEval session into Letta Archival Memory passage payloads,
 * preserving every dataset role (`user`, `assistant`, `system`, `tool`) and
 * the `[<session_date>]` timestamp prefix.
 */
export function formatSessionPassages(session) {
  const datePrefix = session.date ? `[${session.date}] ` : '';
  const baseTags = [
    ...(session.sessionId ? [`session:${sanitizeId(session.sessionId)}`] : []),
    ...(session.date ? [`date:${session.date}`] : []),
  ];

  return (session.turns || [])
    .filter((t) => typeof t?.content === 'string' && t.content.length > 0)
    .map((t, turnIdx) => {
      const role = t.role || 'user';
      return {
        text: `${datePrefix}${role}: ${t.content}`,
        tags: [...baseTags, `role:${sanitizeId(role)}`, `turn:${turnIdx}`],
        sessionDate: session.date || '',
      };
    });
}

/**
 * Normalize Letta Archival Memory search/list responses (`{ results: [...] }` or
 * plain array) into `{ content, score }` excerpts without leaking wall-clock `created_at`.
 */
export function normalizeLettaPassages(raw) {
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(raw?.results)
      ? raw.results
      : Array.isArray(raw?.passages)
        ? raw.passages
        : [];

  return list
    .map((item) => {
      const text = String(item?.text ?? item?.content ?? item?.passage?.text ?? '').trim();
      const score =
        typeof item?.score === 'number' && Number.isFinite(item.score)
          ? item.score
          : typeof item?.similarity === 'number' && Number.isFinite(item.similarity)
            ? item.similarity
            : 0;
      const dateTag = Array.isArray(item?.tags)
        ? item.tags.find((t) => typeof t === 'string' && t.startsWith('date:'))?.slice(5) ?? ''
        : '';
      const sessionDate = item?.metadata?.sessionDate || dateTag || '';
      const content =
        sessionDate && !DATE_PREFIX_RE.test(text) ? `[${sessionDate}] ${text}` : text;
      return { content: content.trim(), score };
    })
    .filter((item) => item.content.length > 0);
}

/**
 * Render Letta Core Memory blocks + retrieved Archival Memory passages into the
 * system prompt used during `--benchmark persona` multi-session dialogue.
 */
export function buildLettaPersonaSystemPrompt(memoryBlocks = [], excerpts = [], { sessionDate = '' } = {}) {
  const personaBlock = memoryBlocks.find((b) => b?.label === 'persona')?.value ?? '';
  const humanBlock = memoryBlocks.find((b) => b?.label === 'human')?.value ?? '';
  const sections = [];
  if (personaBlock) sections.push(personaBlock);
  if (humanBlock) sections.push(`--- Letta Core Memory (human) ---\n${humanBlock}\n--- End Core Memory ---`);
  if (sessionDate) sections.push(`Current session date: ${sessionDate}`);

  const archivalBody =
    excerpts && excerpts.length > 0
      ? excerpts
          .map((item, idx) => {
            const score = typeof item.score === 'number' && Number.isFinite(item.score) ? item.score : 0;
            return `#${idx + 1} (archival score ${score.toFixed(3)})\n${item.content}`;
          })
          .join('\n\n')
      : '(no archival passages surfaced)';
  sections.push(`--- Letta Archival Memory ---\n${archivalBody}\n--- End Archival Memory ---`);

  return sections.join('\n\n');
}

/**
 * Delete a per-case Letta agent with one retry so transient server hiccups do
 * not orphan agents across long benchmark runs.
 */
export async function deleteLettaAgentWithRetry(lettaClient, agentId, { retryDelayMs = 500 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await lettaClient.agents.delete(agentId);
      return { status: 'ok' };
    } catch (err) {
      lastErr = err;
      if (attempt === 0 && retryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
    }
  }
  const message = lastErr instanceof Error ? lastErr.message : String(lastErr);
  return { status: 'failed', error: message };
}

function readInstalledSdkVersions() {
  const req = createRequire(import.meta.url);
  const versions = {};
  for (const pkg of ['@letta-ai/letta-client', 'openai']) {
    try {
      const meta = req(`${pkg}/package.json`);
      if (meta?.version) versions[pkg] = meta.version;
    } catch {
      // Package may not be installed in offline test contexts.
    }
  }
  return versions;
}

async function createLettaSdkClient({ baseURL, apiKey }) {
  const mod = await import('@letta-ai/letta-client');
  const ClientCtor = mod.default || mod.Letta || mod.LettaClient;
  if (typeof ClientCtor !== 'function') {
    throw new Error('Installed @letta-ai/letta-client package exports no Letta client constructor.');
  }
  return new ClientCtor(buildLettaClientOptions({ baseURL, apiKey }));
}

async function createLettaAgent(lettaClient, { name, model, embedding, memoryBlocks }) {
  return lettaClient.agents.create({
    name,
    model: formatLettaModelHandle(model),
    embedding: formatLettaEmbeddingHandle(embedding),
    memory_blocks: memoryBlocks,
  });
}

async function insertLettaPassage(lettaClient, agentId, { text, tags }) {
  const passagesApi = lettaClient.agents?.passages;
  if (!passagesApi) {
    throw new Error('Installed @letta-ai/letta-client does not expose agents.passages.');
  }
  if (typeof passagesApi.create === 'function') {
    return passagesApi.create(agentId, { text, ...(tags?.length ? { tags } : {}) });
  }
  if (typeof passagesApi.insert === 'function') {
    return passagesApi.insert(agentId, { content: text, ...(tags?.length ? { tags } : {}) });
  }
  throw new Error('Installed @letta-ai/letta-client exposes neither passages.create() nor passages.insert().');
}

async function searchLettaPassages(lettaClient, agentId, { query, topK }) {
  const passagesApi = lettaClient.agents?.passages;
  if (!passagesApi) {
    throw new Error('Installed @letta-ai/letta-client does not expose agents.passages.');
  }
  if (typeof passagesApi.search === 'function') {
    return passagesApi.search(agentId, { query, top_k: topK });
  }
  if (typeof passagesApi.list === 'function') {
    return passagesApi.list(agentId, { search: query, limit: topK });
  }
  throw new Error('Installed @letta-ai/letta-client exposes neither passages.search() nor passages.list().');
}

function buildRunPayload({
  connection,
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
    benchmarkId: args.benchmark,
    runStatus,
    costCompleteness: 'partial',
    config: {
      benchmark: args.benchmark,
      mode: connection.resolvedMode,
      baseURL: sanitizeBaseUrlForConfig(connection.baseURL),
      costScope: 'partial-client-only',
      unmeasuredCosts: ['letta-server-embeddings', 'letta-server-agent-llm'],
      runNonce,
      sdkVersions,
      reader: args.reader,
      embedder: args.embedder,
      agentModel: formatLettaModelHandle(args.agentModel),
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
  connection,
  lettaClient,
  openai,
  tap,
  cleanupFailures,
}) {
  const caseSlug = sanitizeId(`${runNonce}_${idx}_${c.id}`);
  const agentName = `lme_${caseSlug.slice(0, 48)}`;
  const memoryBlocks = buildLettaMemoryBlocks({ benchmark: BENCHMARK_ID });

  tap.startCase();
  let ingestLatencyMs = null;
  let queryLatencyMs = null;
  let excerpts = [];
  let answerText = '';
  let readerTokensIn = 0;
  let readerTokensOut = 0;
  let readerUsd = 0;
  let errorMsg;
  let agentId = null;
  let cleanupStatus = args.keepRemote ? 'skipped' : 'pending';
  let cleanupError;

  try {
    // 1. Provision isolated Letta stateful agent and ingest sessions into Archival Memory
    const tIngest = performance.now();
    try {
      const agent = await createLettaAgent(lettaClient, {
        name: agentName,
        model: args.agentModel,
        embedding: args.embedder,
        memoryBlocks,
      });
      agentId = agent.id;

      for (const session of c.haystack) {
        const passages = formatSessionPassages(session);
        for (const passage of passages) {
          await insertLettaPassage(lettaClient, agentId, {
            text: passage.text,
            tags: passage.tags,
          });
        }
      }
    } finally {
      ingestLatencyMs = performance.now() - tIngest;
    }

    // 2. Semantic retrieval from Letta Archival Memory + shared v11 reader prompt
    const tQuery = performance.now();
    try {
      const rawSearch = await searchLettaPassages(lettaClient, agentId, {
        query: c.question,
        topK: args.topK,
      });
      excerpts = normalizeLettaPassages(rawSearch);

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
    if (!agentId) {
      cleanupStatus = 'not-applicable';
    } else if (!args.keepRemote) {
      const cleanup = await deleteLettaAgentWithRetry(lettaClient, agentId);
      cleanupStatus = cleanup.status;
      if (cleanup.status === 'failed') {
        cleanupError = cleanup.error;
        cleanupFailures.push({ caseId: c.id, agentId, error: cleanupError });
        process.stderr.write(
          `[letta warn] Agent cleanup failed for case ${c.id} (agentId=${agentId}): ${cleanupError}\n`,
        );
      }
    }
  }

  const sdkUsage = tap.snapshot();
  const adapterUsd = readerUsd + sdkUsage.usd;
  const totalLatencyMs = (ingestLatencyMs ?? 0) + (queryLatencyMs ?? 0);

  // 3. Inline judge using verbatim LongMemEval upstream rubric (skip on --skip-judge or error)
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
          `[letta warn] Judge returned no valid yes/no verdict for case ${c.id}; preserving answer as ungraded.\n`,
        );
      }
    } catch (err) {
      judgeError = err instanceof Error ? err.message : String(err);
      passed = null;
      score = null;
      graded = false;
      judgeModelUsed = 'judge-error';
      process.stderr.write(
        `[letta warn] Judge failed for case ${c.id}; preserving answer as ungraded: ${judgeError}\n`,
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
      vendorMode: connection.resolvedMode,
      costCompleteness: 'partial',
      benchmark: BENCHMARK_ID,
      agentName,
      ...(agentId ? { agentId } : {}),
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
  connection,
  lettaClient,
  openai,
  tap,
  cleanupFailures,
}) {
  const caseSlug = sanitizeId(`${runNonce}_${idx}_${c.id}`);
  const agentName = `persona_${caseSlug.slice(0, 44)}`;
  const memoryBlocks = buildLettaMemoryBlocks({
    benchmark: PERSONA_BENCHMARK_ID,
    card: c.card,
    userName: c.userName,
  });

  tap.startCase();
  let ingestLatencyMs = null;
  let queryLatencyMs = null;
  let readerTokensIn = 0;
  let readerTokensOut = 0;
  let readerUsd = 0;
  let errorMsg;
  let agentId = null;
  let cleanupStatus = args.keepRemote ? 'skipped' : 'pending';
  let cleanupError;
  const transcript = [];
  const callbackChecks = [];

  const callbackProbes = (c.probes || []).filter((p) => p?.kind === 'callback');
  const breakSet = new Set(c.sessionBreaks || []);

  try {
    // 1. Provision isolated Letta agent with Core Memory (`persona` + `human`) + Archival history
    const tIngest = performance.now();
    try {
      const agent = await createLettaAgent(lettaClient, {
        name: agentName,
        model: args.agentModel,
        embedding: args.embedder,
        memoryBlocks,
      });
      agentId = agent.id;

      for (let hIdx = 0; hIdx < c.history.length; hIdx += 1) {
        const hist = c.history[hIdx];
        const datePrefix = hist.date ? `[${hist.date}] ` : '';
        const tags = [
          `session:${sanitizeId(hist.sessionId || `history_${hIdx}`)}`,
          ...(hist.date ? [`date:${hist.date}`] : []),
        ];
        const exchanges = Array.isArray(hist.exchanges) ? hist.exchanges : [];
        for (let eIdx = 0; eIdx < exchanges.length; eIdx += 1) {
          const ex = exchanges[eIdx];
          if (ex?.user) {
            await insertLettaPassage(lettaClient, agentId, {
              text: `${datePrefix}user: ${ex.user}`,
              tags: [...tags, 'role:user', `exchange:${eIdx}`],
            });
          }
          if (ex?.character) {
            await insertLettaPassage(lettaClient, agentId, {
              text: `${datePrefix}assistant: ${ex.character}`,
              tags: [...tags, 'role:assistant', `exchange:${eIdx}`],
            });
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

        const rawSearch = await searchLettaPassages(lettaClient, agentId, {
          query: userMessage,
          topK: args.topK,
        });
        const excerpts = normalizeLettaPassages(rawSearch);

        const systemPrompt = buildLettaPersonaSystemPrompt(memoryBlocks, excerpts, { sessionDate });
        const turnPrompt =
          windowLines.length > 0
            ? `Recent turns in this session:\n${windowLines.join('\n')}\n\nUser: ${userMessage}`
            : userMessage;

        tap.pause();
        let replyRes;
        try {
          replyRes = await invokeOpenAI(openai, {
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
        windowLines.push(`User: ${userMessage}`, `${c.card?.name || 'Assistant'}: ${reply}`);
        transcript.push({
          turn: turnNumber,
          sessionIndex: currentSessionIdx,
          sessionDate,
          user: userMessage,
          reply,
          recalledCount: excerpts.length,
          styleAdherence: styleCheck,
        });

        // Persist the live exchange into Letta Archival Memory for cross-session recall
        const liveTags = [
          `session:live_${currentSessionIdx}`,
          ...(sessionDate ? [`date:${sessionDate}`] : []),
          `turn:${turnNumber}`,
        ];
        await insertLettaPassage(lettaClient, agentId, {
          text: `${datePrefix}user: ${userMessage}`,
          tags: [...liveTags, 'role:user'],
        });
        await insertLettaPassage(lettaClient, agentId, {
          text: `${datePrefix}assistant: ${reply}`,
          tags: [...liveTags, 'role:assistant'],
        });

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
    if (!agentId) {
      cleanupStatus = 'not-applicable';
    } else if (!args.keepRemote) {
      const cleanup = await deleteLettaAgentWithRetry(lettaClient, agentId);
      cleanupStatus = cleanup.status;
      if (cleanup.status === 'failed') {
        cleanupError = cleanup.error;
        cleanupFailures.push({ caseId: c.id, agentId, error: cleanupError });
        process.stderr.write(
          `[letta warn] Agent cleanup failed for persona script ${c.id} (agentId=${agentId}): ${cleanupError}\n`,
        );
      }
    }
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
      const judgeRes = await invokeOpenAI(openai, {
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
          `[letta warn] Judge returned no valid yes/no verdict for persona script ${c.id}; preserving transcript as ungraded.\n`,
        );
      }
    } catch (err) {
      judgeError = err instanceof Error ? err.message : String(err);
      passed = null;
      score = null;
      graded = false;
      judgeModelUsed = 'judge-error';
      process.stderr.write(
        `[letta warn] Judge failed for persona script ${c.id}; preserving transcript as ungraded: ${judgeError}\n`,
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
      vendorMode: connection.resolvedMode,
      costCompleteness: 'partial',
      benchmark: PERSONA_BENCHMARK_ID,
      cardId: c.card?.id,
      agentName,
      ...(agentId ? { agentId } : {}),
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
    mode: 'auto',
    agentModel: 'openai/gpt-4o-mini',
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

  validateLettaBenchmark(args.benchmark);
  const connection = resolveLettaConnection({
    mode: args.mode,
    baseUrlEnv: process.env.LETTA_BASE_URL,
    apiKeyEnv: process.env.LETTA_API_KEY,
    localApiKeyEnv: process.env.LETTA_LOCAL_API_KEY,
  });

  const openaiKey = requireEnv('OPENAI_API_KEY', 'Letta adapter reader/judge models');

  const cases =
    args.benchmark === PERSONA_BENCHMARK_ID
      ? await loadPersonaPackCases(args.dataset, { idsFile: args.idsFile, limit: args.limit })
      : await loadLongMemEvalCases(args.dataset, { idsFile: args.idsFile, limit: args.limit });

  const [{ default: OpenAI }, lettaClient] = await Promise.all([
    import('openai'),
    createLettaSdkClient(connection),
  ]);

  const openai = new OpenAI({ apiKey: openaiKey });
  const runNonce = randomUUID().replace(/-/g, '');
  const sdkVersions = readInstalledSdkVersions();
  const tap = installOpenAIFetchUsageTap();
  const startedAt = new Date().toISOString();
  const casesOut = [];
  const cleanupFailures = [];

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
              connection,
              lettaClient,
              openai,
              tap,
              cleanupFailures,
            })
          : await runLongMemEvalCase({
              c,
              idx,
              args,
              runNonce,
              connection,
              lettaClient,
              openai,
              tap,
              cleanupFailures,
            });

      casesOut.push(caseResult);

      // Checkpoint atomically after each completed case (bootstrapResamples=0 on partial writes).
      const checkpointPayload = buildRunPayload({
        connection,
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
        `[letta ${idx + 1}/${cases.length}] ${c.id} (${c.type}) ${statusLabel} ` +
          `ingest=${ingestLabel} query=${queryLabel} usd=$${(caseResult.usd + caseResult.judgeUsd).toFixed(4)}\n`,
      );
    }
  } finally {
    tap.uninstall();
  }

  const completedAt = new Date().toISOString();
  const payload = buildRunPayload({
    connection,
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
        `passed=${payload.passedCases}/${payload.scoredCases} (total=${payload.totalCases}, dry=${payload.dryCases}) errors=${payload.errorCases}\n` +
        `  totalUsd=$${payload.totalUsd.toFixed(4)} (partial client-only; server embeddings excluded) costPerCorrect=$${payload.costPerCorrect.toFixed(4)} ` +
        `(includes judge $${payload.totalJudgeUsd.toFixed(4)})\n`
      : `  gradingStatus=${payload.gradingStatus} totalCases=${payload.totalCases} ` +
        `scored=${payload.scoredCases} dry=${payload.dryCases} ungraded=${payload.ungradedCases} errors=${payload.errorCases} (regrade before bench compare)\n` +
        `  totalUsd=$${payload.totalUsd.toFixed(4)} (partial client-only; includes judge $${payload.totalJudgeUsd.toFixed(4)})\n`;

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
