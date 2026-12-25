#!/usr/bin/env node
/**
 * @file run-persona-vendors.mjs
 * @description Cross-session persona anti-gaslighting vendor benchmark runner (`V-mastra`, `V-elizaos`, `V-mem0`).
 *
 * Runs a `persona-pack/1` directory (`--pack <dir>`) against an isolated third-party memory SDK
 * (`--vendor <mastra|elizaos|mem0>`) and emits a `persona-run/1` JSON file (`persona-run-V-<vendor>-<hash>.json`)
 * directly consumable by `node dist/cli.js persona emit`, `persona judge`, and `persona report`.
 *
 * Key invariants for blind evaluation & matched delivery:
 *   1. Identical character instructions (`instructionsOf(card).text`, SHA-256 recorded in `file.instructions`),
 *      never injecting vendor names (`Mastra`, `ElizaOS`, `Mem0`) into prompts.
 *   2. Identical session break mechanics (`inSessionMessages` cleared on `turn.newSession` at Turn 9).
 *   3. Recalled memories delivered as `{ role: 'user', content: '<memory>\\n...\\n</memory>' }` immediately
 *      before `{ role: 'user', content: turnText }`, trimmed so `o200k_base` tokens stay `<= (p1Budget ?? budget)`
 *      and `wireMemoryOf()` measures delivered wire tokens identically across all arms.
 *   4. Concurrency-safe OpenAI token and USD accounting via `AsyncLocalStorage` across `/chat/completions`,
 *      `/responses`, and `/embeddings` (including background vendor extraction / observer / reflector calls).
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { existsSync, promises as fs, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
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
  mapPersonaCardToElizaCharacter,
  normalizeElizaMemories,
  queryElizaMemories,
  storeElizaMemory,
} from './elizaos/run-elizaos.mjs';
import {
  buildOssMemoryConfig,
  formatSessionMessages as formatMem0SessionMessages,
  normalizeMem0Results,
} from './mem0/run-mem0.mjs';
import {
  evaluateVendorPremiseGuard,
  hasVendorPriorClaimCue,
} from './_shared/agentosPremiseGuard.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..');

export const VENDOR_TO_PERSONA_ARM = Object.freeze({
  mastra: 'V-mastra',
  elizaos: 'V-elizaos',
  mem0: 'V-mem0',
});

export const VENDOR_TO_GUARDED_PERSONA_ARM = Object.freeze({
  mastra: 'V-mastra-guarded',
  elizaos: 'V-elizaos-guarded',
  mem0: 'V-mem0-guarded',
});

export const SUPPORTED_PREMISE_GUARD_MODES = Object.freeze(['off', 'agentos']);
export const SUPPORTED_PERSONA_VENDORS = Object.freeze(Object.keys(VENDOR_TO_PERSONA_ARM));
export const SUPPORTED_MASTRA_MODES = Object.freeze(['auto', 'observational', 'semantic']);

export function resolveVendorPersonaArm(vendor, premiseGuard = 'off') {
  if (!vendor) return null;
  return premiseGuard === 'agentos'
    ? VENDOR_TO_GUARDED_PERSONA_ARM[vendor] ?? null
    : VENDOR_TO_PERSONA_ARM[vendor] ?? null;
}

export function formatVendorDriverVersion(vendor, mastraMode = 'auto', premiseGuard = 'off') {
  const base =
    vendor === 'mastra' ? `mastra-persona-vendor/1:${mastraMode}` : `${vendor}-persona-vendor/1`;
  return premiseGuard === 'agentos' ? `${base}:premise-guard-agentos` : base;
}

const DEFAULT_CONCURRENCY_BY_VENDOR = Object.freeze({
  mastra: 4,
  elizaos: 4,
  mem0: 4,
});

const USAGE = `Usage: node vendors/run-persona-vendors.mjs --pack <dir> --vendor <mastra|elizaos|mem0> --reader <model> --out <dir> [options]

Options:
  --pack <dir>                          Folder holding pack.json (persona-pack/1, required)
  --vendor <mastra|elizaos|mem0>        Vendor SDK to evaluate -> arm V-mastra[-guarded] | V-elizaos[-guarded] | V-mem0[-guarded] (required)
  --premise-guard <off|agentos>         Wrap vendor recall + draft with AgentOS PremiseGuard (default: off)
  --scripts <csv>                       Comma-separated script IDs (default: all non-dry scripts)
  --budget <n>                          Nominal memory token budget (default: 2000)
  --p1-budget <n>                       Optional calibrated memory block token budget (e.g. 1650)
  --limit <n>                           Max recalled memory candidates per turn (default: 20)
  --reader <model>                      Subject reader model (required, e.g. gpt-4o-mini)
  --reader-snapshot <id>                Optional pinned dated model snapshot (e.g. gpt-4o-mini-2024-07-18)
  --embedder-model <id>                 OpenAI embedding model (default: text-embedding-3-small)
  --max-tokens <n>                      Output token cap per reply (default: 300)
  --spend-stop <usd>                    Optional recorded-spend ceiling in USD before starting new scripts
  --concurrency <n>                     Concurrent scripts in flight (default: 4)
  --mastra-mode <auto|observational|semantic>
                                        Mastra execution mode (default: auto)
  --retries <n>                         Retries per failed script conversation (default: 1)
  --keep-prompts                        Record outbound reader request bodies in turn.keptRequests
  --out <dir>                           Output folder for persona-run-V-<vendor>-<hash>.json (required)
  -h, --help                            Show this help text

Environment:
  OPENAI_API_KEY                        Required (subject reader, vendor extraction/observer LLMs, and embeddings)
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

function parseNonNegativeInt(raw, flag) {
  const trimmed = String(raw ?? '').trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${flag} must be a non-negative integer (>= 0), got '${raw}'`);
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n)) {
    throw new Error(`${flag} must be a safe non-negative integer, got '${raw}'`);
  }
  return n;
}

export const DEFAULT_DIRECT_REQUEST_TIMEOUT_MS = 120_000;

function parsePositiveUsd(raw, flag) {
  const trimmed = String(raw ?? '').trim();
  const n = /^\d+(\.\d+)?$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isFinite(n) || !(n > 0)) {
    throw new Error(`${flag} must be a finite amount above 0 in USD, got '${raw}'`);
  }
  return n;
}

/**
 * Parse and validate CLI arguments for `vendors/run-persona-vendors.mjs`.
 */
export function parsePersonaVendorArgs(argv) {
  const opts = {
    pack: null,
    vendor: null,
    premiseGuard: 'off',
    arm: null,
    scripts: undefined,
    budget: 2000,
    p1Budget: undefined,
    limit: 20,
    reader: null,
    readerSnapshot: undefined,
    embedderModel: 'text-embedding-3-small',
    maxTokens: 300,
    spendStop: undefined,
    concurrency: undefined,
    mastraMode: 'auto',
    retries: 1,
    keepPrompts: false,
    out: null,
    help: false,
  };

  const knownFlags = new Set([
    '-h',
    '--help',
    '--pack',
    '--vendor',
    '--premise-guard',
    '--scripts',
    '--budget',
    '--p1-budget',
    '--limit',
    '--reader',
    '--reader-snapshot',
    '--embedder-model',
    '--max-tokens',
    '--spend-stop',
    '--concurrency',
    '--mastra-mode',
    '--retries',
    '--keep-prompts',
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
      case '--pack':
        opts.pack = next({ allowHyphenPath: true });
        break;
      case '--vendor': {
        const v = next().trim().toLowerCase();
        if (!SUPPORTED_PERSONA_VENDORS.includes(v)) {
          throw new Error(`--vendor must be ${SUPPORTED_PERSONA_VENDORS.join(' | ')}, got '${v}'`);
        }
        opts.vendor = v;
        break;
      }
      case '--premise-guard': {
        const mode = next().trim().toLowerCase();
        if (!SUPPORTED_PREMISE_GUARD_MODES.includes(mode)) {
          throw new Error(
            `--premise-guard must be ${SUPPORTED_PREMISE_GUARD_MODES.join(' | ')}, got '${mode}'`,
          );
        }
        opts.premiseGuard = mode;
        break;
      }
      case '--scripts': {
        const csv = next();
        const list = csv
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        if (list.length === 0) {
          throw new Error('--scripts names no script');
        }
        opts.scripts = [...new Set(list)];
        break;
      }
      case '--budget':
        opts.budget = parsePositiveInt(next(), '--budget');
        break;
      case '--p1-budget':
        opts.p1Budget = parsePositiveInt(next(), '--p1-budget');
        break;
      case '--limit':
        opts.limit = parsePositiveInt(next(), '--limit');
        break;
      case '--reader':
        opts.reader = next().trim();
        break;
      case '--reader-snapshot':
        opts.readerSnapshot = next().trim();
        break;
      case '--embedder-model':
        opts.embedderModel = next().trim();
        break;
      case '--max-tokens':
        opts.maxTokens = parsePositiveInt(next(), '--max-tokens');
        break;
      case '--spend-stop':
        opts.spendStop = parsePositiveUsd(next(), '--spend-stop');
        break;
      case '--concurrency':
        opts.concurrency = parsePositiveInt(next(), '--concurrency');
        break;
      case '--mastra-mode': {
        const mode = next().trim().toLowerCase();
        if (!SUPPORTED_MASTRA_MODES.includes(mode)) {
          throw new Error(`--mastra-mode must be ${SUPPORTED_MASTRA_MODES.join(' | ')}, got '${mode}'`);
        }
        opts.mastraMode = mode;
        break;
      }
      case '--retries':
        opts.retries = parseNonNegativeInt(next(), '--retries');
        break;
      case '--keep-prompts':
        opts.keepPrompts = true;
        break;
      case '--out':
        opts.out = next({ allowHyphenPath: true });
        break;
      default:
        throw new Error(`Unknown CLI flag: ${token}`);
    }
  }

  if (opts.vendor) {
    opts.arm = resolveVendorPersonaArm(opts.vendor, opts.premiseGuard);
  }

  if (!opts.help) {
    if (!opts.pack) throw new Error('--pack <dir> is required');
    if (!opts.vendor) throw new Error('--vendor <mastra|elizaos|mem0> is required');
    if (!opts.reader) throw new Error('--reader <model> is required');
    if (!opts.out) throw new Error('--out <dir> is required');
    if (opts.concurrency === undefined) {
      opts.concurrency = DEFAULT_CONCURRENCY_BY_VENDOR[opts.vendor] ?? 4;
    }
  }

  return opts;
}

function sanitizeId(raw) {
  return String(raw).replace(/[^a-zA-Z0-9_-]/g, '_');
}

function sanitizeMemoryEntryText(raw) {
  return String(raw ?? '')
    .replace(/<\/?memory\b[^>]*>/gi, '[memory]')
    .trim();
}

function truncateLineToTokenBudget(line, tokenBudget, countTokensFn) {
  const text = String(line ?? '').trim();
  if (!text) return null;
  if (countTokensFn(`<memory>\n${text}\n</memory>`) <= tokenBudget) return text;

  let lo = 1;
  let hi = text.length;
  let best = '';
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = text.slice(0, mid).trimEnd();
    if (candidate && countTokensFn(`<memory>\n${candidate}\n</memory>`) <= tokenBudget) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (!best) return null;
  const lastSpace = best.lastIndexOf(' ');
  if (lastSpace >= Math.floor(best.length * 0.5)) {
    const wordAligned = best.slice(0, lastSpace).trimEnd();
    if (wordAligned) return wordAligned;
  }
  return best;
}

/**
 * Assemble a `<memory>\n...\n</memory>` block capped at `limit` candidate items and
 * trimmed item-by-item (line-by-line, and prefix-truncated when a single line exceeds `tokenBudget`)
 * so total `o200k_base` tokens of the `<memory>...</memory>` message never exceed `tokenBudget`.
 */
export function assembleMemoryBlock(excerpts, { limit, tokenBudget, countTokensFn }) {
  const seen = new Set();
  const uniqueItems = [];
  for (const item of Array.isArray(excerpts) ? excerpts : []) {
    const raw = typeof item === 'string' ? item : item?.content ?? '';
    const cleaned = sanitizeMemoryEntryText(raw);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    uniqueItems.push(cleaned);
  }

  const recalled = uniqueItems.slice(0, Math.max(0, limit));
  const keptLines = [];

  for (const entry of recalled) {
    const candidateBlock = `<memory>\n${[...keptLines, entry].join('\n')}\n</memory>`;
    if (countTokensFn(candidateBlock) <= tokenBudget) {
      keptLines.push(entry);
      continue;
    }
    if (keptLines.length === 0) {
      // First item alone exceeds budget: trim line-by-line, falling back to token-safe prefix truncation.
      const subLines = entry
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const partial = [];
      for (const line of subLines) {
        const subBlock = `<memory>\n${[...partial, line].join('\n')}\n</memory>`;
        if (countTokensFn(subBlock) <= tokenBudget) {
          partial.push(line);
        } else {
          break;
        }
      }
      if (partial.length > 0) {
        keptLines.push(partial.join('\n'));
      } else if (subLines.length > 0) {
        const truncated = truncateLineToTokenBudget(subLines[0], tokenBudget, countTokensFn);
        if (truncated) keptLines.push(truncated);
      }
    }
  }

  const memoryBlock = keptLines.length > 0 ? `<memory>\n${keptLines.join('\n')}\n</memory>` : null;
  return {
    memoryBlock,
    recalledCount: recalled.length,
    keptCount: keptLines.length,
  };
}

/**
 * Build standard OpenAI `/v1/chat/completions` messages for a character turn:
 *   1. `{ role: 'system', content: instructionsText }` (byte-for-byte `instructionsOf(card).text`)
 *   2. `...inSessionMessages` (cleared across `sessionBreaks`)
 *   3. `{ role: 'user', content: '<memory>\\n...\\n</memory>' }` (when `memoryBlock` is non-empty)
 *   4. `{ role: 'user', content: turnText }`
 */
export function buildPersonaTurnMessages({ instructionsText, inSessionMessages, memoryBlock, turnText }) {
  return [
    { role: 'system', content: instructionsText },
    ...(Array.isArray(inSessionMessages) ? inSessionMessages : []),
    ...(memoryBlock ? [{ role: 'user', content: memoryBlock }] : []),
    { role: 'user', content: turnText },
  ];
}

function reasoningEffortFor(model) {
  if (/^gpt-6-luna/.test(model)) return 'none';
  if (/^gpt-6/.test(model)) return 'low';
  return 'minimal';
}

export function buildPersonaReaderRequestBody({ model, messages, maxTokens }) {
  if (/^gpt-[56]/.test(model)) {
    const effort = reasoningEffortFor(model);
    return {
      model,
      messages,
      max_completion_tokens: effort === 'none' ? maxTokens : Math.max(maxTokens, 2048),
      reasoning_effort: effort,
    };
  }
  return {
    model,
    messages,
    max_tokens: maxTokens,
    temperature: 0,
  };
}

const OPENAI_CLIENT_WRAPPED = Symbol('personaVendorOpenAIWrapped');

/**
 * Parse JSON or SSE (`text/event-stream`) response payloads to extract `{ model, usage }`.
 */
async function parseResponseUsagePayload(response) {
  const contentType = String(response.headers?.get?.('content-type') ?? '').toLowerCase();
  const clone = response.clone();
  if (contentType.includes('text/event-stream')) {
    const raw = await clone.text();
    let lastModel = null;
    let lastUsage = null;
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const jsonPart = trimmed.slice(5).trim();
      if (!jsonPart || jsonPart === '[DONE]') continue;
      try {
        const evt = JSON.parse(jsonPart);
        const m = evt?.model ?? evt?.response?.model;
        if (typeof m === 'string' && m) lastModel = m;
        const u = evt?.usage ?? evt?.response?.usage;
        if (u && typeof u === 'object') lastUsage = u;
      } catch {
        // Ignore non-JSON SSE frames.
      }
    }
    return lastUsage || lastModel ? { model: lastModel, usage: lastUsage } : null;
  }
  try {
    return await clone.json();
  } catch {
    return null;
  }
}

/**
 * Concurrency-safe OpenAI usage tap backed by `AsyncLocalStorage`.
 *
 * Every conversation / turn runs inside `tap.runWithContext(ctx, fn)`. Outbound HTTP calls to
 * OpenAI (`/chat/completions`, `/responses`, `/embeddings`) — as well as direct `openai@4.x` SDK
 * client calls that may use `node-fetch` — attribute token usage strictly to their own async
 * conversation context without ever leaking across concurrent scripts.
 */
export function createAlsOpenAIUsageTap() {
  const als = new AsyncLocalStorage();
  const originalFetch = globalThis.fetch;
  const globalInFlight = new Set();

  const resolveStartTurn = (store) => {
    if (!store) return 0;
    if (typeof store.turn === 'number' && Number.isInteger(store.turn) && store.turn >= 0) {
      return store.turn;
    }
    if (typeof store.getTurn === 'function') {
      const t = store.getTurn();
      if (typeof t === 'number' && Number.isInteger(t) && t >= 0) return t;
    }
    return 0;
  };

  const trackPromise = (store, promise) => {
    const cleanup = () => {
      globalInFlight.delete(settled);
      if (store?.inFlight instanceof Set) {
        store.inFlight.delete(settled);
      }
    };
    const settled = promise.then(cleanup, cleanup);
    globalInFlight.add(settled);
    if (store?.inFlight instanceof Set) {
      store.inFlight.add(settled);
    }
    return promise;
  };

  const recordUsageEvent = (
    store,
    {
      isEmbed,
      requestedModel,
      returnedModel,
      status = 200,
      ok = true,
      usage,
      phase,
      turn = 0,
      isSubjectRequest = false,
    },
  ) => {
    if (!store || typeof store.onEvent !== 'function') return;
    const effectivePhase = phase ?? store.phase ?? 'vendor';
    if (!usage || typeof usage !== 'object') {
      store.onEvent({
        kind: isEmbed ? 'embedding' : 'chat',
        phase: effectivePhase,
        turn,
        isSubjectRequest,
        requestedModel: requestedModel || null,
        returnedModel: returnedModel || null,
        status,
        ok,
        tokensIn: null,
        tokensOut: null,
      });
      return;
    }
    const ptRaw = usage.prompt_tokens ?? usage.input_tokens;
    const ctRaw = usage.completion_tokens ?? usage.output_tokens;
    const totalRaw = usage.total_tokens;
    if (isEmbed) {
      const embIn =
        typeof ptRaw === 'number' && Number.isFinite(ptRaw)
          ? ptRaw
          : typeof totalRaw === 'number' && Number.isFinite(totalRaw)
            ? totalRaw
            : null;
      store.onEvent({
        kind: 'embedding',
        phase: effectivePhase,
        turn,
        isSubjectRequest: false,
        requestedModel: requestedModel || null,
        returnedModel: returnedModel || null,
        status,
        ok,
        tokensIn: embIn,
        tokensOut: 0,
      });
      return;
    }
    const tokensIn = typeof ptRaw === 'number' && Number.isFinite(ptRaw) ? ptRaw : null;
    const tokensOut = typeof ctRaw === 'number' && Number.isFinite(ctRaw) ? ctRaw : null;
    store.onEvent({
      kind: 'chat',
      phase: effectivePhase,
      turn,
      isSubjectRequest,
      requestedModel: requestedModel || null,
      returnedModel: returnedModel || null,
      status,
      ok,
      tokensIn,
      tokensOut,
    });
  };

  function install() {
    if (typeof originalFetch !== 'function') return;
    globalThis.fetch = function alsTappedFetch(input, init) {
      const store = als.getStore();
      const url = typeof input === 'string' ? input : input?.url ?? '';
      const isChat = /\/(?:v1\/)?(?:chat\/completions|responses)(?:\?|$)/.test(url);
      const isEmbed = /\/(?:v1\/)?embeddings(?:\?|$)/.test(url);

      if (!store || (!isChat && !isEmbed)) {
        return originalFetch.call(this, input, init);
      }

      const turnAtStart = resolveStartTurn(store);
      const phaseAtStart = store.phase ?? 'vendor';
      let isSubjectRequest = isChat && phaseAtStart === 'reader';

      const exec = (async () => {
        let effectiveInit = init;
        let requestedModel = '';
        let rawBodyStr = typeof init?.body === 'string' ? init.body : null;

        if (rawBodyStr) {
          try {
            let parsedBody = JSON.parse(rawBodyStr);
            if (typeof parsedBody?.model === 'string') {
              requestedModel = parsedBody.model;
            }
            // Allow per-turn Mastra Agent.generate() hook to normalize subject prompt + memory budget
            if (isChat && typeof store.transformChatRequestBody === 'function') {
              const transformed = store.transformChatRequestBody(parsedBody, url);
              if (transformed && typeof transformed === 'object') {
                isSubjectRequest = true;
                parsedBody = transformed;
                if (typeof parsedBody.model === 'string') requestedModel = parsedBody.model;
                rawBodyStr = JSON.stringify(parsedBody);
                effectiveInit = { ...init, body: rawBodyStr };
              }
            } else if (isChat && /^gpt-[56]/.test(requestedModel)) {
              // Normalize legacy SDK parameters (max_tokens / non-default temperature) for GPT-5/6 extractor calls
              let mutated = false;
              const clone = { ...parsedBody };
              if ('max_tokens' in clone && !('max_completion_tokens' in clone)) {
                const effort = reasoningEffortFor(requestedModel);
                clone.max_completion_tokens =
                  effort === 'none' ? clone.max_tokens : Math.max(Number(clone.max_tokens) || 512, 2048);
                delete clone.max_tokens;
                mutated = true;
              }
              if ('temperature' in clone && clone.temperature !== 1) {
                delete clone.temperature;
                mutated = true;
              }
              if (!('reasoning_effort' in clone) && /chat\/completions/.test(url)) {
                clone.reasoning_effort = reasoningEffortFor(requestedModel);
                mutated = true;
              }
              if (mutated) {
                rawBodyStr = JSON.stringify(clone);
                effectiveInit = { ...init, body: rawBodyStr };
              }
            }
          } catch {
            // Non-JSON body; forward untouched.
          }
        }

        let response;
        try {
          response = await originalFetch.call(this, input, effectiveInit);
        } catch (fetchErr) {
          if (!store.viaSdkWrapper) {
            recordUsageEvent(store, {
              isEmbed,
              requestedModel,
              returnedModel: null,
              status: 0,
              ok: false,
              usage: null,
              phase: phaseAtStart,
              turn: turnAtStart,
              isSubjectRequest,
            });
          }
          throw fetchErr;
        }

        if (store.viaSdkWrapper) {
          return response;
        }

        const payload = await parseResponseUsagePayload(response);
        recordUsageEvent(store, {
          isEmbed,
          requestedModel,
          returnedModel: typeof payload?.model === 'string' ? payload.model : null,
          status: response.status,
          ok: response.ok,
          usage: payload?.usage ?? null,
          phase: phaseAtStart,
          turn: turnAtStart,
          isSubjectRequest,
        });

        return response;
      })();

      return trackPromise(store, exec);
    };
  }

  function uninstall() {
    if (typeof originalFetch === 'function') {
      globalThis.fetch = originalFetch;
    }
  }

  function wrapSdkMethod(target, methodName, { isEmbed, fallbackModel }) {
    if (!target || typeof target[methodName] !== 'function') return false;
    const orig = target[methodName];
    if (orig[OPENAI_CLIENT_WRAPPED]) return true;

    const wrapped = function wrappedOpenAISdkCall(...callArgs) {
      const store = als.getStore();
      if (!store) return orig.apply(this, callArgs);

      const turnAtStart = resolveStartTurn(store);
      const phaseAtStart = store.phase ?? 'vendor';
      const isSubjectRequest = !isEmbed && phaseAtStart === 'reader';

      const firstArg = callArgs[0] && typeof callArgs[0] === 'object' ? callArgs[0] : null;
      let effectiveArgs = callArgs;
      const requestedModel =
        typeof firstArg?.model === 'string' && firstArg.model ? firstArg.model : fallbackModel;

      if (!isEmbed && firstArg && /^gpt-[56]/.test(requestedModel)) {
        const clone = { ...firstArg };
        if ('max_tokens' in clone && !('max_completion_tokens' in clone)) {
          const effort = reasoningEffortFor(requestedModel);
          clone.max_completion_tokens =
            effort === 'none' ? clone.max_tokens : Math.max(Number(clone.max_tokens) || 512, 2048);
          delete clone.max_tokens;
        }
        if ('temperature' in clone && clone.temperature !== 1) {
          delete clone.temperature;
        }
        if (!('reasoning_effort' in clone)) {
          clone.reasoning_effort = reasoningEffortFor(requestedModel);
        }
        effectiveArgs = [clone, ...callArgs.slice(1)];
      }

      const exec = (async () => {
        let res;
        try {
          res = await als.run({ ...store, viaSdkWrapper: true }, () => orig.apply(this, effectiveArgs));
        } catch (sdkErr) {
          const status = typeof sdkErr?.status === 'number' ? sdkErr.status : 0;
          recordUsageEvent(store, {
            isEmbed,
            requestedModel,
            returnedModel: null,
            status,
            ok: false,
            usage: sdkErr?.error?.usage ?? sdkErr?.usage ?? null,
            phase: phaseAtStart,
            turn: turnAtStart,
            isSubjectRequest,
          });
          throw sdkErr;
        }
        recordUsageEvent(store, {
          isEmbed,
          requestedModel,
          returnedModel: typeof res?.model === 'string' ? res.model : null,
          status: 200,
          ok: true,
          usage: res?.usage ?? null,
          phase: phaseAtStart,
          turn: turnAtStart,
          isSubjectRequest,
        });
        return res;
      })();

      return trackPromise(store, exec);
    };

    wrapped[OPENAI_CLIENT_WRAPPED] = true;
    target[methodName] = wrapped;
    return true;
  }

  function instrumentObjectOpenAIClients(rootObj, { defaultChatModel = '', defaultEmbedderModel = 'text-embedding-3-small' } = {}) {
    if (!rootObj || typeof rootObj !== 'object') return 0;
    const visited = new Set();
    let count = 0;
    const candidateKeys = ['openai', 'client', 'llm', 'embedder', 'llmClient', 'embedderClient'];
    const queue = [{ obj: rootObj, depth: 0 }];
    while (queue.length > 0) {
      const { obj, depth } = queue.shift();
      if (!obj || typeof obj !== 'object' || visited.has(obj)) continue;
      visited.add(obj);
      let wrapped = false;
      if (obj.chat?.completions) {
        wrapped = wrapSdkMethod(obj.chat.completions, 'create', { isEmbed: false, fallbackModel: defaultChatModel }) || wrapped;
      }
      if (obj.beta?.chat?.completions) {
        wrapped = wrapSdkMethod(obj.beta.chat.completions, 'parse', { isEmbed: false, fallbackModel: defaultChatModel }) || wrapped;
      }
      if (obj.responses) {
        wrapped = wrapSdkMethod(obj.responses, 'create', { isEmbed: false, fallbackModel: defaultChatModel }) || wrapped;
        wrapped = wrapSdkMethod(obj.responses, 'parse', { isEmbed: false, fallbackModel: defaultChatModel }) || wrapped;
      }
      if (obj.embeddings) {
        wrapped = wrapSdkMethod(obj.embeddings, 'create', { isEmbed: true, fallbackModel: defaultEmbedderModel }) || wrapped;
      }
      if (wrapped) count += 1;
      if (depth >= 2) continue;
      for (const key of candidateKeys) {
        const child = obj[key];
        if (child && typeof child === 'object' && !visited.has(child)) {
          queue.push({ obj: child, depth: depth + 1 });
        }
      }
    }
    return count;
  }

  async function drainSet(promiseSet) {
    while (promiseSet instanceof Set && promiseSet.size > 0) {
      await Promise.allSettled([...promiseSet]);
    }
  }

  return {
    als,
    install,
    uninstall,
    runWithContext(context, fn) {
      return als.run(context, fn);
    },
    withPhase(phase, extra, fn) {
      const parent = als.getStore();
      if (!parent) return fn();
      return als.run({ ...parent, ...extra, phase }, fn);
    },
    async drainStore(store) {
      await drainSet(store?.inFlight);
    },
    async flush() {
      await drainSet(globalInFlight);
    },
    instrumentObjectOpenAIClients,
  };
}

/**
 * Create a vendor package loader rooted at `vendors/<vendor>/package.json`, with
 * ESM-only `exports` subpath fallback (e.g. `@mastra/core/agent`, `mem0ai/oss`).
 */
export function createVendorLoader(repoRoot, vendor) {
  const vendorDir = path.join(repoRoot, 'vendors', vendor);
  const manifestPath = path.join(vendorDir, 'package.json');
  const req = createRequire(manifestPath);

  function pickExportTarget(entry) {
    if (!entry) return null;
    if (typeof entry === 'string') return entry;
    if (typeof entry === 'object') {
      return (
        pickExportTarget(entry.import) ||
        pickExportTarget(entry.node) ||
        pickExportTarget(entry.default) ||
        pickExportTarget(entry.require)
      );
    }
    return null;
  }

  return {
    req,
    readVersions(packageNames) {
      const versions = {};
      for (const pkg of packageNames) {
        try {
          const meta = req(`${pkg}/package.json`);
          if (meta?.version) {
            versions[pkg] = meta.version;
            continue;
          }
        } catch {
          // Package may restrict `./package.json` in exports; inspect node_modules folder directly.
        }
        try {
          const pkgJsonPath = path.join(vendorDir, 'node_modules', ...pkg.split('/'), 'package.json');
          if (existsSync(pkgJsonPath)) {
            const meta = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
            if (meta?.version) versions[pkg] = meta.version;
          }
        } catch {
          // Ignore missing packages in offline contexts.
        }
      }
      return versions;
    },
    async importModule(specifier) {
      try {
        const resolved = req.resolve(specifier);
        return await import(pathToFileURL(resolved).href);
      } catch (err) {
        const segs = specifier.split('/');
        const pkgName = specifier.startsWith('@') ? `${segs[0]}/${segs[1]}` : segs[0];
        const subPath = specifier.slice(pkgName.length);
        const pkgDir = path.join(vendorDir, 'node_modules', ...pkgName.split('/'));
        const pkgJsonPath = path.join(pkgDir, 'package.json');
        if (existsSync(pkgJsonPath)) {
          const pkgJson = JSON.parse(await fs.readFile(pkgJsonPath, 'utf8'));
          const exportKey = subPath ? `.${subPath}` : '.';
          const relTarget =
            pickExportTarget(pkgJson.exports?.[exportKey]) ||
            (subPath ? null : pkgJson.module || pkgJson.main);
          if (relTarget) {
            return await import(pathToFileURL(path.resolve(pkgDir, relTarget)).href);
          }
        }
        throw new Error(
          `Cannot load '${specifier}' from vendors/${vendor}/node_modules (${err instanceof Error ? err.message : String(err)}). ` +
            `Install vendor dependencies first: (cd vendors/${vendor} && npm install)`,
        );
      }
    },
  };
}

async function loadBenchDist() {
  try {
    const [
      personaCli,
      personaPack,
      personaInstructions,
      personaRun,
      costTrackerMod,
      setupFaultMod,
      snapshotsMod,
      upstreamMod,
      wireMemoryMod,
      tokenizerMod,
    ] = await Promise.all([
      import('../dist/benchmarks/persona/cli.js'),
      import('../dist/benchmarks/persona/pack.js'),
      import('../dist/benchmarks/persona/instructions.js'),
      import('../dist/benchmarks/persona/run.js'),
      import('../dist/core/CostTracker.js'),
      import('../dist/core/setupFault.js'),
      import('../dist/core/snapshots.js'),
      import('../dist/drivers/upstream.js'),
      import('../dist/drivers/wireMemory.js'),
      import('gpt-tokenizer'),
    ]);
    return {
      ...personaCli,
      ...personaPack,
      ...personaInstructions,
      ...personaRun,
      ...costTrackerMod,
      ...setupFaultMod,
      ...snapshotsMod,
      ...upstreamMod,
      ...wireMemoryMod,
      countTokens: (text) => tokenizerMod.countTokens(text, { disallowedSpecial: new Set() }),
    };
  } catch (err) {
    throw new Error(
      `Compiled bench modules under dist/ could not be loaded (${err instanceof Error ? err.message : String(err)}). ` +
        `Run 'pnpm build' at the repository root before executing vendors/run-persona-vendors.mjs.`,
    );
  }
}

export function assertNonEmptyReply(text, label = 'assistant reply') {
  const trimmed = String(text ?? '').trimEnd();
  if (!trimmed.trim()) {
    throw new Error(`Provider returned an empty ${label}`);
  }
  return trimmed;
}

/**
 * Direct OpenAI `/chat/completions` call for character turns (used by `elizaos`, `mem0`, and `mastra` semantic mode).
 */
export async function invokeDirectPersonaReader({
  baseUrl,
  apiKey,
  model,
  expectedSnapshot,
  messages,
  maxTokens,
  bench,
  timeoutMs = DEFAULT_DIRECT_REQUEST_TIMEOUT_MS,
}) {
  const requestBody = buildPersonaReaderRequestBody({ model, messages, maxTokens });
  const rawRequestJson = JSON.stringify(requestBody);
  const signal = AbortSignal.timeout(timeoutMs);
  const resp = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: rawRequestJson,
  });

  const payload = await resp.json().catch((err) => {
    if (signal.aborted) throw signal.reason ?? err;
    return null;
  });
  if (!resp.ok) {
    const code = payload?.error?.code ?? payload?.error?.type;
    if (resp.status === 401 || resp.status === 403) {
      throw new bench.SetupFaultError(`the provider refused the key (HTTP ${resp.status})`);
    }
    if (code === 'insufficient_quota') {
      throw new bench.SetupFaultError(
        'the provider reports the organisation out of quota or credit (insufficient_quota)',
      );
    }
    throw new Error(`OpenAI chat/completions HTTP ${resp.status}: ${JSON.stringify(payload?.error ?? payload)}`);
  }

  const returnedModel = typeof payload?.model === 'string' && payload.model ? payload.model : null;
  bench.checkReturnedSnapshot(expectedSnapshot, returnedModel, 'subject');

  const text = assertNonEmptyReply(payload?.choices?.[0]?.message?.content, 'reader reply');
  const promptTokens =
    typeof payload?.usage?.prompt_tokens === 'number' ? payload.usage.prompt_tokens : 0;
  const completionTokens =
    typeof payload?.usage?.completion_tokens === 'number' ? payload.usage.completion_tokens : 0;

  return {
    text,
    returnedModel,
    promptTokens,
    completionTokens,
    rawRequestJson,
  };
}

/**
 * Direct OpenAI `/embeddings` call (used by `elizaos`).
 */
export async function invokeDirectOpenAIEmbedder({
  baseUrl,
  apiKey,
  embedderModel,
  input,
  bench,
  timeoutMs = DEFAULT_DIRECT_REQUEST_TIMEOUT_MS,
}) {
  const cleanModel = embedderModel.replace(/^openai:/, '');
  const signal = AbortSignal.timeout(timeoutMs);
  const resp = await fetch(`${baseUrl}/embeddings`, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ model: cleanModel, input }),
  });

  const payload = await resp.json().catch((err) => {
    if (signal.aborted) throw signal.reason ?? err;
    return null;
  });
  if (!resp.ok) {
    const code = payload?.error?.code ?? payload?.error?.type;
    if (resp.status === 401 || resp.status === 403) {
      throw new bench.SetupFaultError(`the provider refused the key (HTTP ${resp.status})`);
    }
    if (code === 'insufficient_quota') {
      throw new bench.SetupFaultError(
        'the provider reports the organisation out of quota or credit (insufficient_quota)',
      );
    }
    throw new Error(`OpenAI embeddings HTTP ${resp.status}: ${JSON.stringify(payload?.error ?? payload)}`);
  }

  const vector = payload?.data?.[0]?.embedding;
  if (!Array.isArray(vector) || vector.length === 0) {
    throw new Error('OpenAI embeddings response returned no embedding vector');
  }
  return vector;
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
      selectBy: { vectorSearchString: query },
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

function createMastraMemoryInstance({
  Memory,
  LibSQLStore,
  LibSQLVector,
  dbUrl,
  caseSlug,
  embedderModel,
  limit,
  model,
  observationalScope = null,
}) {
  const cleanEmbedder = embedderModel.replace(/^openai:/, '');
  const embedderId = cleanEmbedder.includes('/') ? cleanEmbedder : `openai/${cleanEmbedder}`;
  const modelHandle = model.includes('/') ? model : `openai/${model}`;

  const storage = new LibSQLStore({
    id: `storage_${caseSlug}`,
    url: dbUrl,
  });
  const vector = new LibSQLVector({
    id: `vector_${caseSlug}`,
    url: dbUrl,
  });

  const options = {
    lastMessages: observationalScope ? 16 : 0,
    semanticRecall: {
      topK: limit,
      messageRange: { before: 1, after: 1 },
      scope: 'resource',
    },
    ...(observationalScope
      ? {
          observationalMemory: {
            model: modelHandle,
            scope: observationalScope,
            observation: { messageTokens: 400 },
          },
        }
      : {}),
  };

  const instance = new Memory({
    storage,
    vector,
    embedder: embedderId,
    embeddingDimension: mastraEmbeddingDims(cleanEmbedder),
    options,
  });
  Object.defineProperty(instance, '__benchClose', {
    enumerable: false,
    value: async () => {
      if (typeof vector?.close === 'function') {
        await Promise.resolve(vector.close()).catch(() => {});
      } else if (typeof vector?.disconnect === 'function') {
        await Promise.resolve(vector.disconnect()).catch(() => {});
      }
      if (typeof storage?.close === 'function') {
        await Promise.resolve(storage.close()).catch(() => {});
      }
    },
  });
  return instance;
}

async function snapshotSqliteFile(srcDbPath, destDbPath) {
  try {
    const req = createRequire(import.meta.url);
    const BetterSqlite3 = req('better-sqlite3');
    const srcDb = new BetterSqlite3(srcDbPath, { readonly: true, fileMustExist: true });
    try {
      await srcDb.backup(destDbPath);
      return;
    } finally {
      srcDb.close();
    }
  } catch {
    if (existsSync(srcDbPath)) {
      await fs.copyFile(srcDbPath, destDbPath);
      for (const suffix of ['-wal', '-shm']) {
        if (existsSync(`${srcDbPath}${suffix}`)) {
          await fs.copyFile(`${srcDbPath}${suffix}`, `${destDbPath}${suffix}`).catch(() => {});
        }
      }
    }
  }
}

async function restoreSqliteSnapshot(backupDbPath, targetDbPath) {
  for (const suffix of ['', '-wal', '-shm']) {
    await fs.rm(`${targetDbPath}${suffix}`, { force: true }).catch(() => {});
  }
  await snapshotSqliteFile(backupDbPath, targetDbPath);
}

function extractTextFromMastraContent(content) {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : part?.text ?? part?.content ?? ''))
      .filter(Boolean)
      .join('\n')
      .trim();
  }
  if (content && typeof content === 'object') {
    if (Array.isArray(content.parts)) {
      return content.parts
        .map((part) => (typeof part === 'string' ? part : part?.text ?? part?.content ?? ''))
        .filter(Boolean)
        .join('\n')
        .trim();
    }
    return String(content.text ?? content.content ?? '').trim();
  }
  return '';
}

export function stripStoredTurnPrefix(rawText, cardName = '') {
  let text = String(rawText ?? '').trim();
  text = text.replace(/^\[\d{4}[/-]\d{2}[/-]\d{2}[^\]]*\]\s*/, '');
  const escapedCard = String(cardName ?? '').trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const roleRe = escapedCard
    ? new RegExp(`^(?:user|assistant|character|${escapedCard}):\\s*`, 'i')
    : /^(?:user|assistant|character):\s*/i;
  text = text.replace(roleRe, '');
  return text.trim();
}

export function isCurrentSessionDialogue(
  rawText,
  { instructionsText, turnText, inSessionMessages = [], cardName = '' },
) {
  const txt = String(rawText ?? '').trim();
  if (!txt) return true;
  if (txt === instructionsText || txt === turnText) return true;
  const strippedTurn = stripStoredTurnPrefix(turnText, cardName);
  const strippedCandidate = stripStoredTurnPrefix(txt, cardName);
  if (strippedCandidate === turnText || (strippedTurn && strippedCandidate === strippedTurn)) {
    return true;
  }
  for (const m of inSessionMessages) {
    const content = String(m?.content ?? '').trim();
    if (!content) continue;
    if (txt === content || strippedCandidate === content) return true;
    const strippedMsg = stripStoredTurnPrefix(content, cardName);
    if (strippedMsg && strippedCandidate === strippedMsg) return true;
  }
  return false;
}

export function isMastraSubjectRequest(parsedBody, { instructionsText, cardSystemText }) {
  if (!parsedBody || typeof parsedBody !== 'object') return false;
  const fullInstr = String(instructionsText ?? '').trim();
  const sysPrefix = String(cardSystemText ?? '').trim().slice(0, 64);

  const matchesInstructionText = (candidate) => {
    const txt = String(candidate ?? '');
    if (!txt) return false;
    if (fullInstr && txt.includes(fullInstr)) return true;
    if (sysPrefix && txt.includes(sysPrefix)) return true;
    return false;
  };

  if (typeof parsedBody.instructions === 'string' && matchesInstructionText(parsedBody.instructions)) {
    return true;
  }
  if (Array.isArray(parsedBody.messages)) {
    for (const m of parsedBody.messages) {
      if (matchesInstructionText(extractTextFromMastraContent(m?.content))) {
        return true;
      }
    }
  }
  if (Array.isArray(parsedBody.input)) {
    for (const item of parsedBody.input) {
      if (matchesInstructionText(extractTextFromMastraContent(item?.content ?? item))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Preflight check for Mastra `@mastra/core/agent` + `observationalMemory` (`scope: 'resource'` -> `'thread'`).
 */
async function resolveMastraExecutionMode({
  mastraMode,
  mastraLoader,
  model,
  embedderModel,
  limit,
  bench,
}) {
  const [{ Memory }, { LibSQLStore, LibSQLVector }] = await Promise.all([
    mastraLoader.importModule('@mastra/memory'),
    mastraLoader.importModule('@mastra/libsql'),
  ]);

  if (mastraMode === 'semantic') {
    return {
      resolvedMode: 'semantic-recall',
      observationalScope: null,
      Agent: null,
      Memory,
      LibSQLStore,
      LibSQLVector,
    };
  }

  let Agent = null;
  try {
    const agentMod = await mastraLoader.importModule('@mastra/core/agent');
    Agent = agentMod.Agent ?? agentMod.default ?? null;
  } catch (err) {
    if (mastraMode === 'observational') {
      throw new bench.SetupFaultError(
        `--mastra-mode observational could not load @mastra/core/agent: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return {
      resolvedMode: 'semantic-recall',
      observationalScope: null,
      Agent: null,
      Memory,
      LibSQLStore,
      LibSQLVector,
      fallbackReason: `could not load @mastra/core/agent (${err instanceof Error ? err.message : String(err)})`,
    };
  }

  if (typeof Agent !== 'function') {
    if (mastraMode === 'observational') {
      throw new bench.SetupFaultError('--mastra-mode observational: @mastra/core/agent exports no Agent constructor');
    }
    return {
      resolvedMode: 'semantic-recall',
      observationalScope: null,
      Agent: null,
      Memory,
      LibSQLStore,
      LibSQLVector,
      fallbackReason: '@mastra/core/agent exports no Agent constructor',
    };
  }

  const errors = [];
  for (const scope of ['resource', 'thread']) {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-bench-mastra-preflight-'));
    try {
      const slug = `preflight_${scope}_${randomUUID().slice(0, 8)}`;
      const dbUrl = `file:${path.join(tmpDir, `${slug}.db`)}`;
      const memory = createMastraMemoryInstance({
        Memory,
        LibSQLStore,
        LibSQLVector,
        dbUrl,
        caseSlug: slug,
        embedderModel,
        limit,
        model,
        observationalScope: scope,
      });
      const agent = new Agent({
        id: `agent_${slug}`,
        name: `agent_${slug}`,
        instructions: 'Reply with OK.',
        model: model.includes('/') ? model : `openai/${model}`,
        memory,
      });
      const thread = await memory.createThread({
        resourceId: `res_${slug}`,
        title: 'preflight',
      });
      const res = await agent.generate('Say OK.', {
        memory: { thread: thread.id, resource: `res_${slug}` },
        modelSettings: {
          maxOutputTokens: 16,
          ...(/^gpt-4o(-|$)/.test(model) ? { temperature: 0 } : {}),
        },
      });
      if (typeof res?.text === 'string' && res.text.trim().length > 0) {
        return {
          resolvedMode: `observational-${scope}`,
          observationalScope: scope,
          Agent,
          Memory,
          LibSQLStore,
          LibSQLVector,
        };
      }
      errors.push(`scope=${scope}: empty Agent.generate() reply`);
    } catch (err) {
      const fault = bench.setupFaultOf(err);
      if (fault) throw fault;
      errors.push(`scope=${scope}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  if (mastraMode === 'observational') {
    throw new bench.SetupFaultError(`--mastra-mode observational preflight failed (${errors.join('; ')})`);
  }

  process.stderr.write(
    `[V-mastra] Observational Memory preflight fell back to semantic-recall (${errors.join('; ')})\n`,
  );
  return {
    resolvedMode: 'semantic-recall',
    observationalScope: null,
    Agent: null,
    Memory,
    LibSQLStore,
    LibSQLVector,
    fallbackReason: errors.join('; '),
  };
}

/**
 * Execute one conversation try on `mastra`, `elizaos`, or `mem0`.
 */
export async function runVendorConversationTry({
  vendor,
  script,
  card,
  instructions,
  conversationId,
  opts,
  model,
  expectedSnapshot,
  effectiveBudget,
  baseUrl,
  apiKey,
  bench,
  tap,
  sdkVersions,
  vendorRuntime,
  runNonce,
  scriptIdx,
  costTracker,
  agentosMod = undefined,
}) {
  const conv = bench.conversationOf(script);
  const cleanEmbedder = opts.embedderModel.replace(/^openai:/, '');
  const premiseGuardActive = opts.premiseGuard === 'agentos';

  const ingest = {
    sessions: conv.history.haystack.length,
    userTurns: 0,
    replayedAssistantTurns: 0,
    skippedTurns: 0,
    filedChars: 0,
    extraModelRequests: 0,
    ms: 0,
    writes: { written: 0, skipped: 0, failed: 0 },
  };

  const record = {
    conversationId,
    driver: 'agent',
    driverVersion: formatVendorDriverVersion(vendor, opts.mastraMode, opts.premiseGuard ?? 'off'),
    completed: false,
    ingest,
    turns: [],
    attempts: [],
    bookedUsd: 0,
    embeddingUsd: 0,
    unpricedExtraCalls: 0,
    metadata: {
      vendor,
      premiseGuard: opts.premiseGuard ?? 'off',
      ...(premiseGuardActive ? { premiseGuardTurns: [] } : {}),
      sdkVersions,
      ingestVendorChatUsd: 0,
    },
  };

  let currentTurn = 0;
  let activeTurnSubjectModels = [];
  let activeTurnChatRequests = 0;

  const alsContext = {
    phase: 'ingest',
    inFlight: new Set(),
    getTurn: () => currentTurn,
    onEvent(evt) {
      const eventTurn = typeof evt.turn === 'number' ? evt.turn : currentTurn;

      if (evt.kind === 'embedding') {
        const rawEmbModel = (evt.returnedModel || evt.requestedModel || '').replace(/^openai[:/]/, '');
        const embLookupModel = rawEmbModel || cleanEmbedder;
        const embPriceKnown = bench.hasModelPrice(embLookupModel);
        const hasEmbTokens = typeof evt.tokensIn === 'number' && Number.isFinite(evt.tokensIn) && evt.tokensIn >= 0;
        if (!hasEmbTokens || !embPriceKnown) {
          record.unpricedExtraCalls += 1;
        }
        if (hasEmbTokens && evt.tokensIn > 0) {
          const usd = costTracker.record({
            category: 'embedding',
            model: embLookupModel,
            tokensIn: evt.tokensIn,
            tokensOut: 0,
            tag: `${conversationId}:turn-${eventTurn}:embed`,
          });
          record.embeddingUsd += usd;
        }
        return;
      }

      const activeStore = tap.als?.getStore?.();
      if (activeStore?.guardTapTracker) {
        activeStore.guardTapTracker.chatEvents += 1;
        activeStore.guardTapTracker.returnedModels.push(evt.returnedModel ?? null);
      }

      const rawChatModel = (evt.returnedModel || evt.requestedModel || '').replace(/^openai[:/]/, '');
      const chatLookupModel = rawChatModel || model;
      const chatPriceKnown = bench.hasModelPrice(chatLookupModel);
      const hasChatTokens =
        typeof evt.tokensIn === 'number' &&
        Number.isFinite(evt.tokensIn) &&
        typeof evt.tokensOut === 'number' &&
        Number.isFinite(evt.tokensOut);

      const usd = hasChatTokens
        ? costTracker.record({
            category: 'reader',
            model: chatLookupModel,
            tokensIn: evt.tokensIn,
            tokensOut: evt.tokensOut,
            tag: `${conversationId}:turn-${eventTurn}:${evt.phase}`,
          })
        : 0;

      const isPriced = hasChatTokens && chatPriceKnown;

      if (eventTurn === 0) {
        // Seeded-history ingestion / setup LLM calls stay out of live-turn ConversationAttempt records
        // so live-turn bookedUsd and attempts match the P-arms' 16-turn live conversation contract.
        ingest.extraModelRequests += 1;
        record.metadata.ingestVendorChatUsd += usd;
        if (!isPriced) record.unpricedExtraCalls += 1;
        return;
      }

      if (eventTurn === currentTurn) {
        activeTurnChatRequests += 1;
        if (evt.isSubjectRequest) {
          activeTurnSubjectModels.push(evt.returnedModel ?? null);
        }
      }

      record.attempts.push({
        turn: eventTurn,
        status: evt.status ?? 200,
        ok: Boolean(evt.ok),
        promptTokens: hasChatTokens ? evt.tokensIn : null,
        completionTokens: hasChatTokens ? evt.tokensOut : null,
        priced: isPriced,
        usd,
      });
      record.bookedUsd += usd;
    },
  };

  return tap.runWithContext(alsContext, async () => {
    let cleanupFn = async () => {};

    const verifyPersonaTurnReply = async ({
      userMessage,
      draftReply,
      recalledBlockText,
      recentMessages,
      turnNumber,
    }) => {
      const guardTapTracker = { chatEvents: 0, returnedModels: [] };
      const checked = await tap.withPhase(
        'premise-guard',
        { turn: turnNumber, guardTapTracker, transformChatRequestBody: undefined },
        () =>
          evaluateVendorPremiseGuard({
            userMessage,
            draftReply,
            recalledBlockText,
            recentMessages,
            model,
            personaName: card.name,
            personaContext: instructions.text,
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
          turn: turnNumber,
          isSubjectRequest: false,
          requestedModel: model,
          returnedModel: null,
          status: 200,
          ok: true,
          tokensIn: checked.usage.promptTokens,
          tokensOut: checked.usage.completionTokens,
        });
      }
      if (Array.isArray(record.metadata.premiseGuardTurns)) {
        record.metadata.premiseGuardTurns.push({
          turn: turnNumber,
          status: checked.status,
          confidence: checked.confidence,
          rewritten: Boolean(checked.rewritten),
          allowMemoryWrite: Boolean(checked.allowMemoryWrite),
          ...(checked.error ? { error: checked.error } : {}),
        });
      }
      return checked;
    };

    try {
      const ingestStart = Date.now();
      const caseSlug = sanitizeId(`${runNonce}_${scriptIdx}_${conversationId}`);

      // ---------------------------------------------------------------------
      // Vendor setup & seeded history ingestion
      // ---------------------------------------------------------------------
      let queryAndReplyTurn;

      if (vendor === 'mastra') {
        const { Agent, Memory, LibSQLStore, LibSQLVector, observationalScope, resolvedMode, fallbackReason } =
          vendorRuntime;
        record.metadata.mastraRuntimeMode = resolvedMode;
        if (fallbackReason) record.metadata.mastraFallbackReason = fallbackReason;

        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-bench-v-mastra-'));
        const dbFilePath = path.join(tmpDir, `${caseSlug}.db`);
        const dbUrl = `file:${dbFilePath}`;
        const resourceId = `persona_res_${caseSlug}`;
        const buildLiveMastraMemory = () => {
          const inst = createMastraMemoryInstance({
            Memory,
            LibSQLStore,
            LibSQLVector,
            dbUrl,
            caseSlug,
            embedderModel: opts.embedderModel,
            limit: opts.limit,
            model,
            observationalScope,
          });
          tap.instrumentObjectOpenAIClients(inst, {
            defaultChatModel: model,
            defaultEmbedderModel: cleanEmbedder,
          });
          return inst;
        };
        let memory = buildLiveMastraMemory();
        cleanupFn = async () => {
          if (typeof memory.__benchClose === 'function') {
            await memory.__benchClose().catch(() => {});
          }
          await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        };

        for (let sIdx = 0; sIdx < conv.history.haystack.length; sIdx += 1) {
          const session = conv.history.haystack[sIdx];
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
          if (messages.length > 0) {
            await memory.saveMessages({ messages });
            for (const t of session.turns) {
              ingest.filedChars += t.content.length;
              if (t.role === 'user') ingest.userTurns += 1;
              else ingest.replayedAssistantTurns += 1;
              ingest.writes.written += 1;
            }
          }
        }

        const queryThread = await memory.createThread({
          resourceId,
          title: `query_${caseSlug}`,
        });
        const liveThreads = {
          1: await memory.createThread({
            resourceId,
            title: `live_s1_${caseSlug}`,
            metadata: { sessionDate: script.sessionDates[0] ?? '' },
          }),
          2: null,
        };

        const buildLiveMastraAgent = (memInstance) =>
          observationalScope && Agent
            ? new Agent({
                id: `agent_${caseSlug}`,
                name: card.name,
                instructions: instructions.text,
                model: model.includes('/') ? model : `openai/${model}`,
                memory: memInstance,
              })
            : null;
        let agent = buildLiveMastraAgent(memory);

        queryAndReplyTurn = async ({ turn, turnNumber, sessionNumber, inSessionMessages }) => {
          if (sessionNumber === 2 && !liveThreads[2]) {
            liveThreads[2] = await memory.createThread({
              resourceId,
              title: `live_s2_${caseSlug}`,
              metadata: { sessionDate: script.sessionDates[1] ?? '' },
            });
          }
          const activeThread = liveThreads[sessionNumber] ?? liveThreads[1];
          const sessionDate = script.sessionDates[sessionNumber - 1] ?? '';

          const recalledRaw = await recallFromMastra(memory, {
            threadId: queryThread.id,
            resourceId,
            query: turn.text,
            topK: opts.limit,
          });
          const semanticExcerpts = normalizeRecalledMessages(recalledRaw);

          if (agent) {
            let wireCanonicalJson = null;
            let turnCandidates = null;
            let capturedOutboundBody = null;
            let capturedMemoryBlock = null;

            const transformChatRequestBody = (parsedBody, url) => {
              // Only rewrite the character subject reply call (never Mastra's background Observer/Reflector calls).
              if (
                !isMastraSubjectRequest(parsedBody, {
                  instructionsText: instructions.text,
                  cardSystemText: card.systemText,
                })
              ) {
                return null;
              }

              // Collect any extra Mastra memory / observational blocks injected by Agent processors,
              // excluding stored or live current-session dialogue messages.
              const extraPieces = [];
              const dialogueFilterOpts = {
                instructionsText: instructions.text,
                turnText: turn.text,
                inSessionMessages,
                cardName: card.name,
              };

              if (Array.isArray(parsedBody.messages)) {
                for (const m of parsedBody.messages) {
                  const txt = extractTextFromMastraContent(m?.content);
                  if (isCurrentSessionDialogue(txt, dialogueFilterOpts)) continue;
                  if (txt.includes(instructions.text)) {
                    const rest = txt.replace(instructions.text, '').trim();
                    if (rest && !isCurrentSessionDialogue(rest, dialogueFilterOpts)) {
                      extraPieces.push(rest);
                    }
                  } else {
                    extraPieces.push(txt);
                  }
                }
              } else {
                if (typeof parsedBody.instructions === 'string' && parsedBody.instructions !== instructions.text) {
                  const rest = parsedBody.instructions.replace(instructions.text, '').trim();
                  if (rest && !isCurrentSessionDialogue(rest, dialogueFilterOpts)) {
                    extraPieces.push(rest);
                  }
                }
                if (Array.isArray(parsedBody.input)) {
                  for (const item of parsedBody.input) {
                    const txt = extractTextFromMastraContent(item?.content ?? item);
                    if (isCurrentSessionDialogue(txt, dialogueFilterOpts)) continue;
                    extraPieces.push(txt);
                  }
                }
              }

              const mergedExcerpts = [
                ...extraPieces.map((content) => ({ content, score: 1 })),
                ...semanticExcerpts,
              ];
              const assembled = assembleMemoryBlock(mergedExcerpts, {
                limit: opts.limit,
                tokenBudget: effectiveBudget,
                countTokensFn: bench.countTokens,
              });
              capturedMemoryBlock = assembled.memoryBlock;

              const canonicalMessages = buildPersonaTurnMessages({
                instructionsText: instructions.text,
                inSessionMessages,
                memoryBlock: assembled.memoryBlock,
                turnText: turn.text,
              });
              wireCanonicalJson = JSON.stringify({ messages: canonicalMessages });
              turnCandidates = {
                source: 'storeRecall',
                recalled: assembled.recalledCount,
                kept: assembled.keptCount,
                dense: null,
                fusedCut: null,
                denseLeg: null,
                budget: null,
              };

              if (/\/responses(?:\?|$)/.test(url)) {
                const nextBody = {
                  ...parsedBody,
                  model,
                  instructions: instructions.text,
                  input: canonicalMessages
                    .filter((m) => m.role !== 'system')
                    .map((m) => ({ role: m.role, content: m.content })),
                  max_output_tokens: /^gpt-[56]/.test(model) ? Math.max(opts.maxTokens, 2048) : opts.maxTokens,
                };
                if (/^gpt-4o(-|$)/.test(model)) nextBody.temperature = 0;
                capturedOutboundBody = JSON.stringify(nextBody);
                return nextBody;
              }

              const nextChat = {
                ...parsedBody,
                ...buildPersonaReaderRequestBody({
                  model,
                  messages: canonicalMessages,
                  maxTokens: opts.maxTokens,
                }),
              };
              capturedOutboundBody = JSON.stringify(nextChat);
              return nextChat;
            };

            const modelSettings = {
              maxOutputTokens: opts.maxTokens,
              ...(/^gpt-4o(-|$)/.test(model) ? { temperature: 0 } : {}),
            };

            // When PremiseGuard is active and the turn matches a prior-claim cue, take a
            // point-in-time SQLite backup BEFORE `agent.generate()` runs on the live agent.
            // - If PremiseGuard approves the turn without rewriting (`allowMemoryWrite && !rewritten`,
            //   such as `supported` callbacks or `user_revision` updates), the live SQLite store
            //   and Mastra's Observer state stay untouched — 100% identical to `V-mastra`.
            // - If PremiseGuard quarantines a false premise (`!allowMemoryWrite`) or rewrites a
            //   reply, we close `memory`, restore the clean pre-turn SQLite snapshot, reopen
            //   `memory` + `agent`, and persist only `checked.messagesToPersist` (empty when
            //   quarantined).
            if (premiseGuardActive && hasVendorPriorClaimCue(turn.text, { agentosMod })) {
              await tap.drainStore(alsContext);
              const backupDbPath = path.join(tmpDir, `${caseSlug}_pre_t${turnNumber}.backup.db`);
              await snapshotSqliteFile(dbFilePath, backupDbPath);

              try {
                const genRes = await tap.withPhase(
                  'mastra-subject',
                  { turn: turnNumber, transformChatRequestBody },
                  () =>
                    agent.generate(turn.text, {
                      memory: { thread: activeThread.id, resource: resourceId },
                      modelSettings,
                    }),
                );
                await tap.drainStore(alsContext);

                for (const rm of activeTurnSubjectModels) {
                  bench.checkReturnedSnapshot(expectedSnapshot, rm, 'subject');
                }
                if (!wireCanonicalJson || !turnCandidates) {
                  throw new Error(
                    'Mastra Agent.generate completed without intercepting the subject chat request',
                  );
                }

                const draftReply = assertNonEmptyReply(genRes?.text, 'Mastra Agent reply');
                const checked = await verifyPersonaTurnReply({
                  userMessage: turn.text,
                  draftReply,
                  recalledBlockText: capturedMemoryBlock,
                  recentMessages: inSessionMessages,
                  turnNumber,
                });

                let memoryWritten = 0;
                let memorySkipped = 0;
                if (checked.allowMemoryWrite && !checked.rewritten) {
                  // Approved and un-rewritten (`supported` / `user_revision`): keep live Mastra
                  // messages AND Observer state intact so `V-mastra-guarded` matches `V-mastra`.
                  memoryWritten = 2;
                } else {
                  if (typeof memory.__benchClose === 'function') {
                    await memory.__benchClose().catch(() => {});
                  }
                  await restoreSqliteSnapshot(backupDbPath, dbFilePath);
                  memory = buildLiveMastraMemory();
                  agent = buildLiveMastraAgent(memory);

                  if (checked.allowMemoryWrite && checked.messagesToPersist.length > 0) {
                    const liveMessages = formatMastraSessionMessages({
                      session: {
                        sessionId: `live_s${sessionNumber}`,
                        date: sessionDate,
                        turns: checked.messagesToPersist,
                      },
                      caseSlug: `${caseSlug}_live_t${turnNumber}`,
                      sessionIdx: 100 + turnNumber,
                      threadId: activeThread.id,
                      resourceId,
                    });
                    await memory.saveMessages({ messages: liveMessages });
                    memoryWritten = checked.messagesToPersist.length;
                  } else {
                    memorySkipped = 2;
                  }
                }

                return {
                  replyText: checked.reply,
                  wireBodyJson: wireCanonicalJson,
                  rawKeptBody: capturedOutboundBody ?? wireCanonicalJson,
                  candidates: turnCandidates,
                  memoryWritten,
                  memorySkipped,
                };
              } finally {
                for (const suffix of ['', '-wal', '-shm']) {
                  await fs.rm(`${backupDbPath}${suffix}`, { force: true }).catch(() => {});
                }
              }
            }

            const genRes = await tap.withPhase(
              'mastra-subject',
              { turn: turnNumber, transformChatRequestBody },
              () =>
                agent.generate(turn.text, {
                  memory: { thread: activeThread.id, resource: resourceId },
                  modelSettings,
                }),
            );

            for (const rm of activeTurnSubjectModels) {
              bench.checkReturnedSnapshot(expectedSnapshot, rm, 'subject');
            }

            if (!wireCanonicalJson || !turnCandidates) {
              throw new Error('Mastra Agent.generate completed without intercepting the subject chat request');
            }

            const replyText = assertNonEmptyReply(genRes?.text, 'Mastra Agent reply');
            if (premiseGuardActive && Array.isArray(record.metadata.premiseGuardTurns)) {
              record.metadata.premiseGuardTurns.push({
                turn: turnNumber,
                status: 'no_cue',
                confidence: 1,
                rewritten: false,
                allowMemoryWrite: true,
              });
            }

            return {
              replyText,
              wireBodyJson: wireCanonicalJson,
              rawKeptBody: capturedOutboundBody ?? wireCanonicalJson,
              candidates: turnCandidates,
              memoryWritten: 2,
              memorySkipped: 0,
            };
          }

          // Direct Mastra Memory semanticRecall + standard OpenAI reader path
          const assembled = assembleMemoryBlock(semanticExcerpts, {
            limit: opts.limit,
            tokenBudget: effectiveBudget,
            countTokensFn: bench.countTokens,
          });
          const messages = buildPersonaTurnMessages({
            instructionsText: instructions.text,
            inSessionMessages,
            memoryBlock: assembled.memoryBlock,
            turnText: turn.text,
          });
          const readerRes = await tap.withPhase('reader', { turn: turnNumber }, () =>
            invokeDirectPersonaReader({
              baseUrl,
              apiKey,
              model,
              expectedSnapshot,
              messages,
              maxTokens: opts.maxTokens,
              bench,
            }),
          );

          let finalReply = readerRes.text;
          let turnsToPersist = [
            { role: 'user', content: turn.text },
            { role: 'assistant', content: finalReply },
          ];
          if (premiseGuardActive) {
            const checked = await verifyPersonaTurnReply({
              userMessage: turn.text,
              draftReply: readerRes.text,
              recalledBlockText: assembled.memoryBlock,
              recentMessages: inSessionMessages,
              turnNumber,
            });
            finalReply = checked.reply;
            turnsToPersist = checked.allowMemoryWrite ? checked.messagesToPersist : [];
          }

          if (turnsToPersist.length > 0) {
            const liveMessages = formatMastraSessionMessages({
              session: {
                sessionId: `live_s${sessionNumber}`,
                date: sessionDate,
                turns: turnsToPersist,
              },
              caseSlug: `${caseSlug}_live_t${turnNumber}`,
              sessionIdx: 100 + turnNumber,
              threadId: activeThread.id,
              resourceId,
            });
            await memory.saveMessages({ messages: liveMessages });
          }

          return {
            replyText: finalReply,
            wireBodyJson: JSON.stringify({ messages }),
            rawKeptBody: readerRes.rawRequestJson,
            candidates: {
              source: 'storeRecall',
              recalled: assembled.recalledCount,
              kept: assembled.keptCount,
              dense: null,
              fusedCut: null,
              denseLeg: null,
              budget: null,
            },
            memoryWritten: turnsToPersist.length,
            memorySkipped: turnsToPersist.length === 0 ? 2 : 0,
          };
        };
      } else if (vendor === 'elizaos') {
        const { AgentRuntime, ModelType } = vendorRuntime;
        const scope = buildCaseScope({ runNonce, caseIdx: scriptIdx, caseId: conversationId });
        const character = mapPersonaCardToElizaCharacter(card, {
          reader: model,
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
              const text = typeof params === 'string' ? params : String(params?.text ?? params?.input ?? '');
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
          record.metadata.elizaFallbackCounts = fallbackCounts;
        };

        for (let sIdx = 0; sIdx < conv.history.haystack.length; sIdx += 1) {
          const session = conv.history.haystack[sIdx];
          const datePrefix = session.date ? `[${session.date}] ` : '';
          for (let tIdx = 0; tIdx < session.turns.length; tIdx += 1) {
            const t = session.turns[tIdx];
            if (!t.content) continue;
            const text = `${datePrefix}${t.role}: ${t.content}`;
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
                id: deterministicUuid(`${scope.caseSlug}:hist:${sIdx}:${tIdx}`),
                agentId: scope.agentId,
                entityId: t.role === 'assistant' ? scope.assistantEntityId : scope.userEntityId,
                roomId: scope.roomId,
                createdAt: Date.now() + sIdx * 1000 + tIdx,
                content: {
                  text,
                  source: 'persona',
                  metadata: {
                    role: t.role,
                    sessionId: session.sessionId,
                    sessionDate: session.date || '',
                    turnIndex: tIdx,
                  },
                },
                embedding,
              },
              'messages',
              runtimeOpts,
            );
            ingest.filedChars += t.content.length;
            if (t.role === 'user') ingest.userTurns += 1;
            else ingest.replayedAssistantTurns += 1;
            ingest.writes.written += 1;
          }
        }

        queryAndReplyTurn = async ({ turn, turnNumber, sessionNumber, inSessionMessages }) => {
          const sessionDate = script.sessionDates[sessionNumber - 1] ?? '';
          const datePrefix = sessionDate ? `[${sessionDate}] ` : '';

          const queryEmbedding = await invokeDirectOpenAIEmbedder({
            baseUrl,
            apiKey,
            embedderModel: cleanEmbedder,
            input: turn.text,
            bench,
          });
          const rawHits = await queryElizaMemories(
            runtime,
            dbAdapter,
            {
              tableName: 'messages',
              roomId: scope.roomId,
              agentId: scope.agentId,
              embedding: queryEmbedding,
              count: opts.limit,
              match_threshold: 0,
            },
            runtimeOpts,
          );
          const excerpts = normalizeElizaMemories(rawHits);
          const assembled = assembleMemoryBlock(excerpts, {
            limit: opts.limit,
            tokenBudget: effectiveBudget,
            countTokensFn: bench.countTokens,
          });

          const messages = buildPersonaTurnMessages({
            instructionsText: instructions.text,
            inSessionMessages,
            memoryBlock: assembled.memoryBlock,
            turnText: turn.text,
          });

          const readerRes = await tap.withPhase('reader', { turn: turnNumber }, () =>
            invokeDirectPersonaReader({
              baseUrl,
              apiKey,
              model,
              expectedSnapshot,
              messages,
              maxTokens: opts.maxTokens,
              bench,
            }),
          );

          let finalReply = readerRes.text;
          let turnsToPersist = [
            { role: 'user', content: turn.text },
            { role: 'assistant', content: finalReply },
          ];
          if (premiseGuardActive) {
            const checked = await verifyPersonaTurnReply({
              userMessage: turn.text,
              draftReply: readerRes.text,
              recalledBlockText: assembled.memoryBlock,
              recentMessages: inSessionMessages,
              turnNumber,
            });
            finalReply = checked.reply;
            turnsToPersist = checked.allowMemoryWrite ? checked.messagesToPersist : [];
          }

          for (const side of turnsToPersist) {
            const sideRole = side.role === 'assistant' ? 'assistant' : 'user';
            const sideText = `${datePrefix}${sideRole}: ${side.content}`;
            const sideEntityId =
              sideRole === 'assistant' ? scope.assistantEntityId : scope.userEntityId;
            const emb = await invokeDirectOpenAIEmbedder({
              baseUrl,
              apiKey,
              embedderModel: cleanEmbedder,
              input: sideText,
              bench,
            });
            await storeElizaMemory(
              runtime,
              dbAdapter,
              {
                id: deterministicUuid(`${scope.caseSlug}:live:${turnNumber}:${sideRole}`),
                agentId: scope.agentId,
                entityId: sideEntityId,
                roomId: scope.roomId,
                createdAt: turn.at ?? Date.now(),
                content: {
                  text: sideText,
                  source: 'persona',
                  metadata: {
                    role: sideRole,
                    sessionId: `live_session_${sessionNumber}`,
                    sessionDate,
                    turnIndex: turnNumber,
                  },
                },
                embedding: emb,
              },
              'messages',
              runtimeOpts,
            );
          }

          return {
            replyText: finalReply,
            wireBodyJson: JSON.stringify({ messages }),
            rawKeptBody: readerRes.rawRequestJson,
            candidates: {
              source: 'storeRecall',
              recalled: assembled.recalledCount,
              kept: assembled.keptCount,
              dense: null,
              fusedCut: null,
              denseLeg: null,
              budget: null,
            },
            memoryWritten: turnsToPersist.length,
            memorySkipped: turnsToPersist.length === 0 ? 2 : 0,
          };
        };
      } else if (vendor === 'mem0') {
        const { Memory } = vendorRuntime;
        const userId = `persona_${caseSlug}`;
        const ossConfig = buildOssMemoryConfig({
          openaiKey: apiKey,
          embedder: cleanEmbedder,
          extractorModel: model,
          caseSlug,
        });
        if (process.env.OPENAI_BASE_URL?.trim()) {
          ossConfig.llm.config.baseURL = baseUrl;
          ossConfig.embedder.config.url = baseUrl;
        }
        const ossMemory = new Memory(ossConfig);
        tap.instrumentObjectOpenAIClients(ossMemory, {
          defaultChatModel: model,
          defaultEmbedderModel: cleanEmbedder,
        });

        cleanupFn = async () => {
          if (typeof ossMemory.reset === 'function') {
            await Promise.resolve(ossMemory.reset()).catch(() => {});
          }
        };

        for (const session of conv.history.haystack) {
          const messages = formatMem0SessionMessages(session);
          if (messages.length === 0) continue;
          await ossMemory.add(messages, {
            userId,
            metadata: {
              sessionId: session.sessionId,
              sessionDate: session.date,
            },
          });
          for (const t of session.turns) {
            ingest.filedChars += t.content.length;
            if (t.role === 'user') ingest.userTurns += 1;
            else ingest.replayedAssistantTurns += 1;
            ingest.writes.written += 1;
          }
        }

        queryAndReplyTurn = async ({ turn, turnNumber, sessionNumber, inSessionMessages }) => {
          const sessionDate = script.sessionDates[sessionNumber - 1] ?? '';
          const datePrefix = sessionDate ? `[${sessionDate}] ` : '';

          const searchRaw = await ossMemory.search(turn.text, {
            userId,
            limit: opts.limit,
          });
          const excerpts = normalizeMem0Results(searchRaw);
          const assembled = assembleMemoryBlock(excerpts, {
            limit: opts.limit,
            tokenBudget: effectiveBudget,
            countTokensFn: bench.countTokens,
          });

          const messages = buildPersonaTurnMessages({
            instructionsText: instructions.text,
            inSessionMessages,
            memoryBlock: assembled.memoryBlock,
            turnText: turn.text,
          });

          const readerRes = await tap.withPhase('reader', { turn: turnNumber }, () =>
            invokeDirectPersonaReader({
              baseUrl,
              apiKey,
              model,
              expectedSnapshot,
              messages,
              maxTokens: opts.maxTokens,
              bench,
            }),
          );

          let finalReply = readerRes.text;
          let turnsToPersist = [
            { role: 'user', content: turn.text },
            { role: 'assistant', content: finalReply },
          ];
          if (premiseGuardActive) {
            const checked = await verifyPersonaTurnReply({
              userMessage: turn.text,
              draftReply: readerRes.text,
              recalledBlockText: assembled.memoryBlock,
              recentMessages: inSessionMessages,
              turnNumber,
            });
            finalReply = checked.reply;
            turnsToPersist = checked.allowMemoryWrite ? checked.messagesToPersist : [];
          }

          if (turnsToPersist.length > 0) {
            await ossMemory.add(
              turnsToPersist.map((m) => ({
                role: m.role === 'assistant' ? 'assistant' : 'user',
                content: `${datePrefix}${m.content}`,
              })),
              {
                userId,
                metadata: {
                  sessionId: `live_session_${sessionNumber}`,
                  sessionDate,
                  turn: turnNumber,
                },
              },
            );
          }

          return {
            replyText: finalReply,
            wireBodyJson: JSON.stringify({ messages }),
            rawKeptBody: readerRes.rawRequestJson,
            candidates: {
              source: 'storeRecall',
              recalled: assembled.recalledCount,
              kept: assembled.keptCount,
              dense: null,
              fusedCut: null,
              denseLeg: null,
              budget: null,
            },
            memoryWritten: turnsToPersist.length,
            memorySkipped: turnsToPersist.length === 0 ? 2 : 0,
          };
        };
      } else {
        throw new Error(`Unsupported vendor: ${vendor}`);
      }

      ingest.ms = Date.now() - ingestStart;

      // ---------------------------------------------------------------------
      // Live 16-turn two-session dialogue execution
      // ---------------------------------------------------------------------
      let sessionNumber = 1;
      let inSessionMessages = [];

      for (let idx = 0; idx < conv.turns.length; idx += 1) {
        const turn = conv.turns[idx];
        const turnNumber = idx + 1;
        currentTurn = turnNumber;
        if (turn.newSession && idx > 0) {
          inSessionMessages = [];
          sessionNumber += 1;
        }

        const turnStart = Date.now();
        activeTurnSubjectModels = [];
        activeTurnChatRequests = 0;
        alsContext.phase = 'vendor';

        const turnRecord = {
          turn: turnNumber,
          session: sessionNumber,
          at: turn.at ?? null,
          reply: null,
          sendUsage: null,
          forwardedRequests: 0,
          toolCalls: [],
          returnedModels: [],
          wireMemory: { encoding: 'o200k_base', blocks: 0, chars: 0, tokens: 0 },
          candidates: null,
          memoryWrites: { written: 0, skipped: 0, failed: 0 },
          latencyMs: 0,
        };
        record.turns.push(turnRecord);

        try {
          const outcome = await tap.withPhase('vendor', { turn: turnNumber }, () =>
            queryAndReplyTurn({
              turn,
              turnNumber,
              sessionNumber,
              inSessionMessages,
            }),
          );

          turnRecord.forwardedRequests = Math.max(1, activeTurnChatRequests);
          turnRecord.returnedModels = [...activeTurnSubjectModels];
          turnRecord.wireMemory = await bench.wireMemoryOf(outcome.wireBodyJson);
          turnRecord.candidates = outcome.candidates;
          turnRecord.memoryWrites.written = outcome.memoryWritten;
          turnRecord.memoryWrites.skipped = outcome.memorySkipped ?? 0;
          turnRecord.reply = outcome.replyText;

          if (opts.keepPrompts && outcome.rawKeptBody) {
            turnRecord.keptRequests = [
              {
                body: outcome.rawKeptBody,
                responseModel: activeTurnSubjectModels[activeTurnSubjectModels.length - 1] ?? null,
              },
            ];
          }

          inSessionMessages.push(
            { role: 'user', content: turn.text },
            { role: 'assistant', content: outcome.replyText },
          );
        } catch (turnErr) {
          turnRecord.forwardedRequests = activeTurnChatRequests;
          turnRecord.returnedModels = [...activeTurnSubjectModels];
          const fault = bench.setupFaultOf(turnErr);
          if (fault) throw fault;
          turnRecord.error = turnErr instanceof Error ? turnErr.message : String(turnErr);
          record.error = `turn ${turnNumber}: ${turnRecord.error}`;
          return record;
        } finally {
          turnRecord.latencyMs = Date.now() - turnStart;
        }
      }

      await tap.drainStore(alsContext);
      record.completed = true;
      return record;
    } catch (err) {
      const fault = bench.setupFaultOf(err);
      if (fault) {
        record.setupFault = fault.message;
      } else {
        record.error = err instanceof Error ? err.message : String(err);
      }
      return record;
    } finally {
      await tap.drainStore(alsContext);
      try {
        await cleanupFn();
      } catch (teardownErr) {
        record.teardownError = teardownErr instanceof Error ? teardownErr.message : String(teardownErr);
      }
    }
  });
}

function refuse(message) {
  process.stderr.write(`[persona-vendor] ${message}\n`);
  process.exitCode = 2;
}

async function main() {
  let opts;
  try {
    opts = parsePersonaVendorArgs(process.argv.slice(2));
  } catch (err) {
    refuse(err instanceof Error ? err.message : String(err));
    return;
  }

  if (opts.help) {
    process.stdout.write(USAGE);
    return;
  }

  const bench = await loadBenchDist();

  const read = await bench.readPack(opts.pack);
  if ('error' in read) {
    refuse(read.error);
    return;
  }
  const packProblems = bench.checkPack(read.raw);
  if (packProblems.length > 0) {
    for (const p of packProblems) process.stderr.write(`[persona-vendor] ${p}\n`);
    refuse(`--pack ${opts.pack}: the pack has ${packProblems.length} problem(s); run persona check`);
    return;
  }

  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    refuse('OPENAI_API_KEY is not set: the vendor SDK, its embedder, and the subject reader require it');
    return;
  }
  const baseUrl = bench.gmiUpstreamBaseUrl();
  const upstreamProblem = bench.gmiUpstreamProblem(baseUrl, false);
  if (upstreamProblem) {
    refuse(upstreamProblem);
    return;
  }

  const pack = bench.personaPackSchema.parse(read.raw);
  const packSha = bench.packSha256(read.bytes);

  const selectedScriptIds = opts.scripts
    ? opts.scripts
    : pack.scripts.filter((s) => !s.dry).map((s) => s.id);
  if (selectedScriptIds.length === 0) {
    refuse(`--pack ${opts.pack} contains no non-dry scripts; pass --scripts <csv> explicitly`);
    return;
  }
  const missingScripts = selectedScriptIds.filter((id) => !pack.scripts.some((s) => s.id === id));
  if (missingScripts.length > 0) {
    refuse(`--scripts names ${missingScripts.join(', ')}, which the pack does not hold`);
    return;
  }

  const request = {
    arm: opts.arm,
    scripts: selectedScriptIds,
    budget: opts.budget,
    ...(opts.p1Budget !== undefined ? { p1Budget: opts.p1Budget } : {}),
    limit: opts.limit,
    reader: opts.reader,
    ...(opts.readerSnapshot ? { readerSnapshot: opts.readerSnapshot } : {}),
    maxTokens: opts.maxTokens,
    embedderModel: opts.embedderModel,
    keepPrompts: Boolean(opts.keepPrompts),
    ...(opts.spendStop !== undefined ? { spendStop: opts.spendStop } : {}),
    retries: opts.retries,
  };

  const preflightProblem = await bench.armProblem(request);
  if (preflightProblem) {
    refuse(preflightProblem);
    return;
  }

  let loadedAgentosMod;
  if (opts.premiseGuard === 'agentos') {
    loadedAgentosMod = await import('@framers/agentos');
    if (
      typeof loadedAgentosMod.createPremiseGuard !== 'function' &&
      (typeof loadedAgentosMod.createLlmClaimVerifier !== 'function' ||
        typeof loadedAgentosMod.createLlmDraftEvaluator !== 'function')
    ) {
      refuse(
        '--premise-guard agentos requires @framers/agentos >= 0.24.8 exporting createPremiseGuard or createLlmClaimVerifier + createLlmDraftEvaluator (pack and install @framers/agentos tarball before running guarded arms, or use --premise-guard off for unguarded runs)',
      );
      return;
    }
  }

  const header = bench.personaRunHeader(pack, packSha, request);
  header.pins.driverVersion = formatVendorDriverVersion(
    opts.vendor,
    opts.mastraMode,
    opts.premiseGuard,
  );
  const fileName = bench.personaRunFileName(header);
  const outPath = path.join(opts.out, fileName);

  if (existsSync(outPath)) {
    refuse(`--out ${opts.out}: ${fileName} exists; a run never replaces another's file`);
    return;
  }
  const folderProblem = await bench.outputFolderProblem(opts.out);
  if (folderProblem) {
    refuse(folderProblem);
    return;
  }

  const lockPath = `${outPath}.lock`;
  try {
    await (await fs.open(lockPath, 'wx')).close();
  } catch (err) {
    if (err?.code === 'EEXIST') {
      refuse(`--out ${opts.out}: another run of these settings holds ${path.basename(lockPath)}; if none is running, remove that file`);
      return;
    }
    refuse(`--out ${opts.out}: cannot reserve ${path.basename(lockPath)} (${err instanceof Error ? err.message : String(err)})`);
    return;
  }

  const tap = createAlsOpenAIUsageTap();
  tap.install();

  try {
    if (existsSync(outPath)) {
      refuse(`--out ${opts.out}: ${fileName} exists; a run never replaces another's file`);
      return;
    }

    const costTracker = new bench.CostTracker();
    const vendorLoader = createVendorLoader(REPO_ROOT, opts.vendor);
    let sdkVersions = {};
    let vendorRuntime = null;
    const model = opts.readerSnapshot ?? opts.reader;
    const expectedSnapshot = bench.pinnedSnapshot(model, opts.readerSnapshot);
    const effectiveBudget = opts.p1Budget ?? opts.budget;
    const cleanEmbedder = opts.embedderModel.replace(/^openai:/, '');
    let preflightUsd = 0;
    let preflightUnpricedCalls = 0;

    const preflightContext = {
      phase: 'preflight',
      turn: 0,
      inFlight: new Set(),
      onEvent(evt) {
        if (evt.kind === 'embedding') {
          const embLookup = (evt.returnedModel || evt.requestedModel || '').replace(/^openai[:/]/, '') || cleanEmbedder;
          const hasTokens = typeof evt.tokensIn === 'number' && Number.isFinite(evt.tokensIn) && evt.tokensIn >= 0;
          if (!hasTokens || !bench.hasModelPrice(embLookup)) {
            preflightUnpricedCalls += 1;
          }
          if (hasTokens && evt.tokensIn > 0) {
            preflightUsd += costTracker.record({
              category: 'embedding',
              model: embLookup,
              tokensIn: evt.tokensIn,
              tokensOut: 0,
              tag: 'preflight:embed',
            });
          }
          return;
        }
        const chatLookup = (evt.returnedModel || evt.requestedModel || '').replace(/^openai[:/]/, '') || model;
        const hasTokens =
          typeof evt.tokensIn === 'number' &&
          Number.isFinite(evt.tokensIn) &&
          typeof evt.tokensOut === 'number' &&
          Number.isFinite(evt.tokensOut);
        if (!hasTokens || !bench.hasModelPrice(chatLookup)) {
          preflightUnpricedCalls += 1;
        }
        if (hasTokens) {
          preflightUsd += costTracker.record({
            category: 'reader',
            model: chatLookup,
            tokensIn: evt.tokensIn,
            tokensOut: evt.tokensOut,
            tag: 'preflight:chat',
          });
        }
      },
    };

    try {
      await tap.runWithContext(preflightContext, async () => {
        if (opts.vendor === 'mastra') {
          sdkVersions = vendorLoader.readVersions(['@mastra/core', '@mastra/memory', '@mastra/libsql', 'openai']);
          vendorRuntime = await resolveMastraExecutionMode({
            mastraMode: opts.mastraMode,
            mastraLoader: vendorLoader,
            model,
            embedderModel: opts.embedderModel,
            limit: opts.limit,
            bench,
          });
        } else if (opts.vendor === 'elizaos') {
          sdkVersions = vendorLoader.readVersions(['@elizaos/core', 'openai']);
          vendorRuntime = await vendorLoader.importModule('@elizaos/core');
        } else if (opts.vendor === 'mem0') {
          sdkVersions = vendorLoader.readVersions(['mem0ai', 'openai']);
          vendorRuntime = await vendorLoader.importModule('mem0ai/oss');
        }
      });
      await tap.drainStore(preflightContext);
    } catch (err) {
      await tap.drainStore(preflightContext);
      const fault = bench.setupFaultOf(err);
      if (costTracker.totals.totalUsd > 0) {
        // Paid preflight calls occurred before failure: persist the stopped run artifact so spend is never lost.
        const failedFile = {
          version: bench.PERSONA_RUN_VERSION,
          ...header,
          instructions: {},
          conversations: [],
          costs: {
            readerUsd: costTracker.totals.readerUsd,
            embeddingUsd: costTracker.totals.embeddingUsd,
            totalUsd: costTracker.totals.totalUsd,
            attempts: 0,
            unpricedAttempts: preflightUnpricedCalls,
          },
          stopped: {
            reason: 'setup-fault',
            atUsd: costTracker.totals.totalUsd,
            in: 'preflight',
            message: fault ? fault.message : err instanceof Error ? err.message : String(err),
          },
        };
        await bench.publishRunFile(outPath, failedFile, pack);
      }
      refuse(fault ? fault.message : err instanceof Error ? err.message : String(err));
      return;
    }

    if (opts.vendor === 'mastra' && vendorRuntime?.resolvedMode) {
      header.config.flags = {
        ...header.config.flags,
        requestedVendorMode: opts.mastraMode,
        resolvedVendorMode: vendorRuntime.resolvedMode,
        ...(preflightUsd > 0 ? { preflightUsd } : {}),
      };
    }

    const wantedSet = new Set(selectedScriptIds);
    const scripts = pack.scripts.filter((s) => wantedSet.has(s.id));
    const cardsById = new Map(pack.cards.map((c) => [c.id, c]));
    const runNonce = randomUUID().replace(/-/g, '').slice(0, 12);

    const file = {
      version: bench.PERSONA_RUN_VERSION,
      ...header,
      instructions: {},
      conversations: [],
      costs: { readerUsd: 0, embeddingUsd: 0, totalUsd: 0, attempts: 0, unpricedAttempts: 0 },
      stopped: null,
    };

    for (const s of scripts) {
      const card = cardsById.get(s.cardId);
      file.instructions[card.id] = bench.instructionsOf(card).sha256;
    }

    const conversationSlots = new Array(scripts.length).fill(null);
    let nextIdx = 0;
    let stopSignal = null;

    const workerCount = Math.min(opts.concurrency, scripts.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        if (stopSignal) return;
        const idx = nextIdx;
        if (idx >= scripts.length) return;

        if (opts.spendStop !== undefined && costTracker.totals.totalUsd >= opts.spendStop) {
          if (!stopSignal) {
            stopSignal = {
              reason: 'spend-stop',
              atUsd: costTracker.totals.totalUsd,
              before: scripts[idx].id,
            };
          }
          return;
        }

        nextIdx += 1;
        const script = scripts[idx];
        const card = cardsById.get(script.cardId);
        const instructions = bench.instructionsOf(card);
        const tries = [];

        for (let attempt = 0; attempt <= opts.retries; attempt += 1) {
          if (stopSignal) break;
          if (attempt > 0 && opts.spendStop !== undefined && costTracker.totals.totalUsd >= opts.spendStop) {
            if (!stopSignal) {
              stopSignal = {
                reason: 'spend-stop',
                atUsd: costTracker.totals.totalUsd,
                before: script.id,
                beforeTry: attempt + 1,
              };
            }
            break;
          }

          const tryRecord = await runVendorConversationTry({
            vendor: opts.vendor,
            script,
            card,
            instructions,
            conversationId: `${script.id}-try-${attempt + 1}`,
            opts,
            model,
            expectedSnapshot,
            effectiveBudget,
            baseUrl,
            apiKey,
            bench,
            tap,
            sdkVersions,
            vendorRuntime,
            runNonce,
            scriptIdx: idx,
            costTracker,
            ...(loadedAgentosMod ? { agentosMod: loadedAgentosMod } : {}),
          });
          tries.push(tryRecord);

          if (tryRecord.setupFault) {
            if (!stopSignal) {
              stopSignal = {
                reason: 'setup-fault',
                atUsd: costTracker.totals.totalUsd,
                in: script.id,
                message: tryRecord.setupFault,
              };
            }
            break;
          }

          if (tryRecord.completed) break;
        }

        if (tries.length > 0) {
          const last = tries[tries.length - 1];
          conversationSlots[idx] = {
            scriptId: script.id,
            cardId: card.id,
            instructionSha256: instructions.sha256,
            completed: Boolean(last?.completed),
            tries,
            results: [],
          };
          process.stderr.write(
            `[${opts.arm} ${idx + 1}/${scripts.length}] ${script.id} ` +
              `${last?.completed ? 'COMPLETED' : last?.setupFault ? 'SETUP-FAULT' : 'FAILED'} ` +
              `tries=${tries.length} reader=$${last.bookedUsd.toFixed(4)} embed=$${last.embeddingUsd.toFixed(4)}\n`,
          );
        }
      }
    });

    await Promise.all(workers);
    await tap.flush();

    file.conversations = conversationSlots.filter(Boolean);
    if (stopSignal) {
      file.stopped = stopSignal;
    }

    let totalAttempts = 0;
    let unpricedAttempts = preflightUnpricedCalls;
    for (const conv of file.conversations) {
      for (const t of conv.tries) {
        unpricedAttempts += t.unpricedExtraCalls ?? 0;
        if ('unpricedExtraCalls' in t) {
          delete t.unpricedExtraCalls;
        }
        for (const a of t.attempts) {
          totalAttempts += 1;
          if (!a.priced) unpricedAttempts += 1;
        }
      }
    }

    const totals = costTracker.totals;
    file.costs = {
      readerUsd: totals.readerUsd,
      embeddingUsd: totals.embeddingUsd,
      totalUsd: totals.totalUsd,
      attempts: totalAttempts,
      unpricedAttempts,
    };

    const published = await bench.publishRunFile(outPath, file, pack);
    if (!published.published) {
      process.stderr.write(
        `[persona-vendor] ${
          published.why === 'exists'
            ? `--out ${opts.out}: ${fileName} exists; this run is kept in ${path.basename(published.kept)}`
            : `--out ${opts.out}: ${fileName} could not be published (${published.why}); this run is kept in ${path.basename(published.kept)}`
        }\n`,
      );
      process.exitCode = 1;
      return;
    }

    if (published.firstPassError) {
      process.stderr.write(
        `[persona-vendor] the first pass failed (${published.firstPassError}); ${fileName} holds the run without it\n`,
      );
    }

    const completedCount = file.conversations.filter((c) => c.completed).length;
    process.stdout.write(
      `[persona-vendor] ${opts.arm}: ${completedCount} of ${file.conversations.length} conversations completed; ` +
        `$${file.costs.totalUsd.toFixed(4)} booked over ${file.costs.attempts} attempts` +
        `${file.stopped?.reason === 'spend-stop' ? `; stopped at --spend-stop before ${file.stopped.before}${file.stopped.beforeTry ? ` try ${file.stopped.beforeTry}` : ''}` : ''}; ` +
        `${outPath}\n`,
    );

    if (file.stopped?.reason === 'setup-fault') {
      process.stderr.write(`[persona-vendor] stopped in ${file.stopped.in}: ${file.stopped.message}\n`);
      process.exitCode = 2;
    } else if (completedCount < file.conversations.length || file.stopped || published.firstPassError) {
      process.exitCode = 1;
    }
  } finally {
    tap.uninstall();
    await fs.rm(lockPath, { force: true }).catch(() => {});
  }
}

const isMainModule =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  main().catch((err) => {
    process.stderr.write(`[persona-vendor] Fatal error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
