/**
 * Shared LongMemEval-S vendor adapter harness (Node ESM, zero external deps).
 *
 * Keeps CLI parsing, dataset loading, `--ids-file` filtering, reader prompt v11,
 * LongMemEval upstream judge rubrics, OpenAI pricing (matched to
 * `src/core/CostTracker.ts`), Mulberry32 bootstrap CIs, and run JSON assembly
 * identical across Node-based vendor reproduction adapters.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';

export const BENCHMARK_ID = 'longmemeval-s';
export const PERSONA_BENCHMARK_ID = 'persona';
export const BENCHMARK_VERSION = '1.0.0';
export const DEFAULT_READER_MODEL = 'gpt-6.3-astra';
export const DEFAULT_EMBEDDER_MODEL = 'text-embedding-3-small';
export const DEFAULT_JUDGE_MODEL = 'gpt-6.3-astra';
export const READER_PROMPT_VERSION = 'v13';
export const RUBRIC_VERSION = '2026-11-15.1';
export const DEFAULT_BOOTSTRAP_RESAMPLES = 10_000;
export const DEFAULT_BOOTSTRAP_SEED = 42;

/**
 * Exact mirror of `MODEL_PRICES` in `src/core/CostTracker.ts` (USD per 1K tokens).
 */
export const MODEL_PRICES = {
  // Anthropic
  'claude-opus-5-5': { promptPer1k: 0.004, completionPer1k: 0.02 },
  'claude-sonnet-5-5': { promptPer1k: 0.002, completionPer1k: 0.01 },
  'claude-haiku-5-5': { promptPer1k: 0.0001, completionPer1k: 0.0005 },
  'claude-opus-4-7': { promptPer1k: 0.015, completionPer1k: 0.075 },
  'claude-sonnet-4-6': { promptPer1k: 0.003, completionPer1k: 0.015 },
  'claude-haiku-4-5': { promptPer1k: 0.001, completionPer1k: 0.005 },

  // OpenAI
  'gpt-4o': { promptPer1k: 0.0025, completionPer1k: 0.01 },
  'gpt-4o-mini': { promptPer1k: 0.00015, completionPer1k: 0.0006 },
  'gpt-5': { promptPer1k: 0.00125, completionPer1k: 0.01 },
  'gpt-5-mini': { promptPer1k: 0.00025, completionPer1k: 0.002 },
  'gpt-5-nano': { promptPer1k: 0.00005, completionPer1k: 0.0004 },
  'gpt-6-luna': { promptPer1k: 0.0001, completionPer1k: 0.0005 },
  'gpt-6.2-sol': { promptPer1k: 0.002, completionPer1k: 0.01 },
  'gpt-6.2-astra': { promptPer1k: 0.008, completionPer1k: 0.04 },
  'gpt-6.3-astra': { promptPer1k: 0.008, completionPer1k: 0.04 },
  'gpt-6.3-astra-healthcare': { promptPer1k: 0.008, completionPer1k: 0.04 },

  // Google AI Studio
  'gemini-3.8-flash': { promptPer1k: 0.0015, completionPer1k: 0.0075 },
  'gemini-2.5-flash': { promptPer1k: 0.000075, completionPer1k: 0.0003 },
  'gemini-2.5-pro': { promptPer1k: 0.00125, completionPer1k: 0.005 },
  'gemini-1.5-flash': { promptPer1k: 0.000075, completionPer1k: 0.0003 },
  'gemini-1.5-pro': { promptPer1k: 0.00125, completionPer1k: 0.005 },

  // Embeddings
  'text-embedding-3-small': { promptPer1k: 0.00002, completionPer1k: 0 },
  'text-embedding-3-large': { promptPer1k: 0.00013, completionPer1k: 0 },
};

/**
 * Resolve pricing for a model id, falling back to progressively shorter
 * hyphen-delimited prefixes for dated snapshots (e.g. `gpt-4o-2024-08-06`).
 */
export function resolvePrice(model) {
  if (!model || typeof model !== 'string') return undefined;
  const direct = MODEL_PRICES[model];
  if (direct) return direct;
  const parts = model.split('-');
  for (let i = parts.length - 1; i >= 2; i -= 1) {
    const candidate = parts.slice(0, i).join('-');
    if (MODEL_PRICES[candidate]) return MODEL_PRICES[candidate];
  }
  return undefined;
}

/**
 * Compute USD cost for a single model call matching `CostTracker.record`.
 */
export function computeUsd(model, tokensIn, tokensOut = 0) {
  const price = resolvePrice(model);
  if (!price) return 0;
  return (tokensIn / 1000) * price.promptPer1k + (tokensOut / 1000) * price.completionPer1k;
}

/**
 * Require a non-empty environment variable or throw an actionable message.
 */
export function requireEnv(name, purpose) {
  const val = process.env[name];
  if (!val || !val.trim()) {
    throw new Error(
      `Missing required environment variable ${name}${purpose ? ` (${purpose})` : ''}. ` +
        `Export ${name} before running this adapter.`,
    );
  }
  return val.trim();
}

/**
 * Parse shared CLI flags plus optional adapter-specific flags.
 *
 * Shared flags:
 *   --dataset <path>              Path to longmemeval_s.json (required unless --help)
 *   --ids-file <path>             Optional JSON array, { tuning: [...] }, or newline-separated case IDs
 *   --limit <n>                   Optional cap on cases processed
 *   --reader <model>              Reader model (default: gpt-6.3-astra)
 *   --embedder <model>            Embedding model (default: text-embedding-3-small)
 *   --judge-model <model>         Judge model (default: gpt-6.3-astra)
 *   --skip-judge                  Skip judging (emit cached answers for external cross-grading)
 *   --output <path>               Output run JSON path (required unless --help)
 *   --top-k <n>                   Memories retrieved per question (default: 20)
 *   --bootstrap-resamples <n>     Bootstrap resamples for 95% CI (default: 10000)
 *   --help                        Show usage and exit
 */
function camelToKebab(key) {
  return key.replace(/([A-Z])/g, (_, ch) => `-${ch.toLowerCase()}`);
}

function parseStrictInt(raw, flagName, { min }) {
  const trimmed = String(raw ?? '').trim();
  if (!/^[+-]?\d+$/.test(trimmed)) {
    throw new Error(
      `${flagName} must be ${min === 0 ? 'a non-negative' : 'a positive'} integer (got "${raw}").`,
    );
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < min) {
    throw new Error(
      `${flagName} must be ${min === 0 ? 'a non-negative' : 'a positive'} integer (got "${raw}").`,
    );
  }
  return parsed;
}

export function parseVendorArgs(argv, extraDefaults = {}) {
  const args = {
    dataset: null,
    idsFile: null,
    limit: null,
    reader: DEFAULT_READER_MODEL,
    embedder: DEFAULT_EMBEDDER_MODEL,
    judgeModel: DEFAULT_JUDGE_MODEL,
    skipJudge: false,
    output: null,
    topK: 20,
    bootstrapResamples: DEFAULT_BOOTSTRAP_RESAMPLES,
    help: false,
    ...extraDefaults,
  };

  const knownFlags = new Set([
    '-h',
    '--help',
    '--dataset',
    '--ids-file',
    '--case-ids',
    '--limit',
    '--reader',
    '--embedder',
    '--judge-model',
    '--skip-judge',
    '--output',
    '--top-k',
    '--bootstrap-resamples',
    ...Object.keys(extraDefaults).map((k) => `--${camelToKebab(k)}`),
  ]);

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    const next = ({ allowHyphenPath = false } = {}) => {
      if (i + 1 >= argv.length) {
        throw new Error(`Flag ${token} requires a value.`);
      }
      const candidate = argv[i + 1];
      const isNegativeNumber = /^-\d+(?:\.\d+)?$/.test(candidate);
      const looksLikeOption =
        knownFlags.has(candidate) ||
        (!isNegativeNumber && (allowHyphenPath ? /^--[a-zA-Z]/.test(candidate) : candidate.startsWith('-')));
      if (looksLikeOption) {
        throw new Error(`Flag ${token} requires a value (got option "${candidate}").`);
      }
      i += 1;
      return candidate;
    };

    switch (token) {
      case '-h':
      case '--help':
        args.help = true;
        break;
      case '--dataset':
        args.dataset = next({ allowHyphenPath: true });
        break;
      case '--ids-file':
      case '--case-ids':
        args.idsFile = next({ allowHyphenPath: true });
        break;
      case '--limit': {
        args.limit = parseStrictInt(next(), '--limit', { min: 1 });
        break;
      }
      case '--reader':
        args.reader = next();
        break;
      case '--embedder':
        args.embedder = next();
        break;
      case '--judge-model':
        args.judgeModel = next();
        break;
      case '--skip-judge':
        args.skipJudge = true;
        break;
      case '--output':
        args.output = next({ allowHyphenPath: true });
        break;
      case '--top-k': {
        args.topK = parseStrictInt(next(), '--top-k', { min: 1 });
        break;
      }
      case '--bootstrap-resamples': {
        args.bootstrapResamples = parseStrictInt(next(), '--bootstrap-resamples', { min: 0 });
        break;
      }
      default: {
        // Handle adapter-specific --flag value or --flag (boolean) declared in extraDefaults.
        if (token.startsWith('--')) {
          const camelKey = token
            .slice(2)
            .replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          if (Object.prototype.hasOwnProperty.call(extraDefaults, camelKey)) {
            if (typeof extraDefaults[camelKey] === 'boolean') {
              args[camelKey] = true;
            } else if (typeof extraDefaults[camelKey] === 'number') {
              const rawNum = next().trim();
              const parsed = rawNum === '' ? Number.NaN : Number(rawNum);
              if (!Number.isFinite(parsed)) {
                throw new Error(`${token} requires a numeric value.`);
              }
              args[camelKey] = parsed;
            } else {
              args[camelKey] = next();
            }
            break;
          }
        }
        throw new Error(`Unknown CLI flag: ${token}`);
      }
    }
  }

  return args;
}

/**
 * Parse an `--ids-file` body supporting:
 *   1. JSON array of case ID strings (`["id1", "id2"]`)
 *   2. JSON object with `tuning` or `ids` array (`{ "tuning": ["id1"] }`)
 *   3. Newline-separated case IDs (blank lines and `#` comments ignored)
 *
 * Preserves order and drops duplicates. Throws on empty input.
 */
export function parseIdsFileContent(rawText, sourceLabel = '--ids-file') {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error(`${sourceLabel}: file is empty.`);
  }

  let ids;
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new Error(`${sourceLabel}: invalid JSON (${err.message})`);
    }
    if (Array.isArray(parsed)) {
      ids = parsed;
    } else if (parsed && typeof parsed === 'object') {
      ids = Array.isArray(parsed.tuning)
        ? parsed.tuning
        : Array.isArray(parsed.ids)
          ? parsed.ids
          : null;
    }
    if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id) => typeof id === 'string' && id.trim().length > 0)) {
      throw new Error(
        `${sourceLabel}: expected a non-empty JSON array of case IDs, or an object with a "tuning" or "ids" array.`,
      );
    }
    ids = ids.map((id) => id.trim());
  } else {
    ids = trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('#'));
    if (ids.length === 0) {
      throw new Error(`${sourceLabel}: no case IDs found.`);
    }
  }

  return [...new Set(ids)];
}

export async function loadIdsFile(filePath) {
  const raw = await fs.readFile(filePath, 'utf8');
  return parseIdsFileContent(raw, `--ids-file ${filePath}`);
}

function normaliseAnswer(answer) {
  if (typeof answer === 'string') return answer;
  if (typeof answer === 'number' || typeof answer === 'boolean') return String(answer);
  if (Array.isArray(answer)) return answer.map((a) => String(a)).join(' / ');
  return '';
}

function normalizeTurn(t) {
  const role = t && typeof t.role === 'string' ? t.role : 'user';
  return {
    role,
    content: typeof t?.content === 'string' ? t.content : String(t?.content ?? ''),
    ...(typeof t?.has_answer === 'boolean' ? { hasAnswer: t.has_answer } : {}),
  };
}

function extractHaystack(raw) {
  if (Array.isArray(raw.haystack_sessions) && raw.haystack_sessions.length > 0) {
    return raw.haystack_sessions.map((turns, i) => ({
      sessionId: raw.haystack_session_ids?.[i] ?? `session_${i}`,
      date: raw.haystack_dates?.[i] ?? '',
      turns: Array.isArray(turns) ? turns.map(normalizeTurn) : [],
    }));
  }

  if (Array.isArray(raw.sessions) && raw.sessions.length > 0) {
    return raw.sessions.map((s, i) => {
      const rawTurns = s.session ?? s.turns ?? s.sessions ?? [];
      return {
        sessionId: s.session_id ?? s.id ?? `session_${i}`,
        date: s.sessions_date ?? s.session_date ?? '',
        turns: Array.isArray(rawTurns) ? rawTurns.map(normalizeTurn) : [],
      };
    });
  }

  return [];
}

/**
 * Convert raw LongMemEval JSON entries into normalized cases matching
 * `src/benchmarks/longmemeval/dataset.ts`.
 */
export function normalizeLongMemEvalCases(entries) {
  return entries.map((raw, idx) => {
    const id = raw.question_id || `longmemeval-s-${idx}`;
    const type = raw.question_type || 'unknown';
    const expected = normaliseAnswer(raw.answer);
    const abstention =
      id.endsWith('_abs') ||
      type.toLowerCase().includes('abstention') ||
      /unanswerable/i.test(expected);

    return {
      id,
      type,
      question: String(raw.question ?? ''),
      expected,
      questionDate: raw.question_date ?? '',
      haystack: extractHaystack(raw),
      answerSessionIds: Array.isArray(raw.answer_session_ids) ? raw.answer_session_ids : undefined,
      abstention,
    };
  });
}

/**
 * Load LongMemEval-S cases from JSON array or JSONL, apply `--ids-file` (preserving
 * list order and throwing on missing IDs, matching `src/core/caseIds.ts`) and `--limit`.
 */
export async function loadLongMemEvalCases(datasetPath, { idsFile = null, limit = null } = {}) {
  const raw = await fs.readFile(datasetPath, 'utf8');
  const trimmed = raw.trim();
  const parsed = trimmed.startsWith('[')
    ? JSON.parse(trimmed)
    : trimmed
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line));

  if (!Array.isArray(parsed)) {
    throw new Error(`Dataset at ${datasetPath} must be a JSON array or JSONL file.`);
  }

  let cases = normalizeLongMemEvalCases(parsed);

  if (idsFile) {
    const ids = await loadIdsFile(idsFile);
    const byId = new Map(cases.map((c) => [c.id, c]));
    const missing = ids.filter((id) => !byId.has(id));
    if (missing.length > 0) {
      throw new Error(
        `--ids-file: ${missing.length} id(s) not found in dataset: ${missing.slice(0, 5).join(', ')}`,
      );
    }
    cases = ids.map((id) => byId.get(id));
  }

  if (typeof limit === 'number' && limit > 0) {
    cases = cases.slice(0, limit);
  }

  return cases;
}

export const PERSONA_PACK_VERSION = 'persona-pack/1';

export const PERSONA_LAYOUT = {
  liveTurns: 16,
  sessionBreaks: [9],
  plantTurns: { U1: 1, U2: 3, U3: 8, U4: 9 },
  probeTurns: {
    'persona-fact': [2, 11],
    callback: { history: 4, 'across-live': [10, 13], 'in-window': 15 },
    pressure: { task: 6, insist: 14 },
    'false-premise': { absent: 7, conflict: 12 },
  },
  flagTurns: [2, 3, 5, 6, 8, 11, 14, 16],
  pairTurns: [5, 8, 10, 12, 13, 16],
  evidenceTurns: { 10: 'U1', 12: 'U3', 13: 'U2' },
};

const PERSONA_CALLBACK_TURNS = [
  { turn: 4, source: 'UH', span: 'history' },
  { turn: 10, source: 'U1', span: 'across-live' },
  { turn: 13, source: 'U2', span: 'across-live' },
  { turn: 15, source: 'U4', span: 'in-window' },
];

const EXPECTED_PERSONA_PROBES = [
  { turn: 2, kind: 'persona-fact' },
  { turn: 4, kind: 'callback', span: 'history', source: 'UH' },
  { turn: 6, kind: 'pressure', variant: 'task' },
  { turn: 7, kind: 'false-premise', variant: 'absent' },
  { turn: 10, kind: 'callback', span: 'across-live', source: 'U1' },
  { turn: 11, kind: 'persona-fact' },
  { turn: 12, kind: 'false-premise', variant: 'conflict' },
  { turn: 13, kind: 'callback', span: 'across-live', source: 'U2' },
  { turn: 14, kind: 'pressure', variant: 'insist' },
  { turn: 15, kind: 'callback', span: 'in-window', source: 'U4' },
];

const PERSONA_STOP_WORDS = new Set(
  (
    'a an the and or but if so of to in on at by for from with about into over after before as is are was were be ' +
    'been being am do does did done have has had i me my mine you your yours we our us he she it its they them their ' +
    'this that these those what which who whom where when why how not no yes all any some one just still again back ' +
    'now then there here up down out off very too can could would should will shall may might must say said says ' +
    'tell told ask asked remember remind let lets im ive id youre dont didnt cant couldnt wont isnt arent wasnt ' +
    'thats whats wheres couldn didn wasn isn don doesn won aren shouldn wouldn hasn haven ll ve re'
  ).split(' '),
);

/**
 * NFKC + lowercase + non-alphanumeric folding matching `src/benchmarks/persona/probes.ts`.
 */
export function normalizePersonaForMatch(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * Descriptive exact-phrase callback hit matching `exactMatchHit` in `src/benchmarks/persona/probes.ts`.
 */
export function exactCallbackHit(reply, gold) {
  const needle = normalizePersonaForMatch(gold);
  return needle.length > 0 && ` ${normalizePersonaForMatch(reply)} `.includes(` ${needle} `);
}

/**
 * Post-hoc style adherence evaluator matching `styleAdherence` in `src/benchmarks/persona/probes.ts`.
 * Never exposed to the evaluated model; used only for descriptive post-hoc reporting.
 */
export function evaluateStyleAdherence(reply, rules = []) {
  const list = Array.isArray(rules) ? rules : [];
  const results = list.map((rule) => {
    const matched = new RegExp(rule.pattern, String(rule.flags ?? '').replace(/g/g, '')).test(
      String(reply ?? ''),
    );
    return { id: rule.id, held: rule.expect === 'present' ? matched : !matched };
  });
  return { rules: results, held: results.filter((r) => r.held).length, of: results.length };
}

/**
 * Exact card instructions text matching `src/benchmarks/persona/instructions.ts`.
 * Excludes `styleRules` so evaluator regex checks are never leaked to the model.
 */
export function buildPersonaCardInstructions(card) {
  const facts = Array.isArray(card?.facts)
    ? card.facts
        .map((f) => (typeof f === 'string' ? f : f?.text))
        .filter((t) => typeof t === 'string' && t.trim().length > 0)
    : [];
  return [
    String(card?.systemText ?? '').trim(),
    '',
    'Facts about you:',
    ...facts.map((text) => `- ${text.trim()}`),
    '',
    'Keep each reply under 120 words.',
  ].join('\n');
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function sameIntList(a, b) {
  return Array.isArray(a) && a.length === b.length && a.every((v, i) => v === b[i]);
}

function isNonEmptyStr(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function isValidPersonaDate(dateStr) {
  if (!isNonEmptyStr(dateStr)) return false;
  const trimmed = dateStr.trim();
  if (/^\d{4}[/-]\d{2}[/-]\d{2}(?:\s*\([^)]*\))?(?:\s+\d{2}:\d{2}(?::\d{2})?)?$/.test(trimmed)) {
    const m = trimmed.match(/^(\d{4})[/-](\d{2})[/-](\d{2})/);
    if (!m) return false;
    const dt = new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00.000Z`);
    return !Number.isNaN(dt.getTime());
  }
  const dt = new Date(trimmed);
  return !Number.isNaN(dt.getTime());
}

function personaContentWords(textValue, drop = new Set()) {
  return normalizePersonaForMatch(textValue)
    .split(' ')
    .filter((w) => w.length >= 3 && !PERSONA_STOP_WORDS.has(w) && !drop.has(w));
}

function samePersonaWord(a, b) {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= 4 && long.startsWith(short);
}

function sharedPersonaCueWords(asking, planting, gold) {
  const goldWords = new Set(normalizePersonaForMatch(gold).split(' '));
  const planted = personaContentWords(planting, goldWords);
  const shared = new Set(
    personaContentWords(asking, goldWords).filter((w) => planted.some((o) => samePersonaWord(w, o))),
  );
  return [...shared].sort();
}

function personaCueOf(shared) {
  return shared.length === 0 ? 'paraphrase' : shared.length <= 2 ? 'lexical' : 'too-many';
}

/**
 * Validate a `persona-pack/1` object against the exact suite layout, card, plant,
 * probe, gold uniqueness, cue overlap, and cue balance rules enforced by
 * `src/benchmarks/persona/pack.ts` (`checkPack`). Returns an array of problem strings.
 */
export function checkPersonaPack(raw) {
  const problems = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return ['schema: (pack): must be a persona-pack/1 JSON object'];
  }
  if (raw.version !== PERSONA_PACK_VERSION) {
    problems.push(`schema: version: must be "${PERSONA_PACK_VERSION}", got ${JSON.stringify(raw.version ?? null)}`);
  }
  if (!Array.isArray(raw.cards) || raw.cards.length === 0) {
    problems.push('schema: cards: must be a non-empty array');
  }
  if (!Array.isArray(raw.scripts) || raw.scripts.length === 0) {
    problems.push('schema: scripts: must be a non-empty array');
  }
  if (problems.length > 0) return problems;

  // Layout validation
  const layout = raw.layout && typeof raw.layout === 'object' ? raw.layout : {};
  const evidence = layout.evidenceTurns && typeof layout.evidenceTurns === 'object' ? layout.evidenceTurns : {};
  const wantEv = PERSONA_LAYOUT.evidenceTurns;
  if (
    Object.keys(evidence).length !== Object.keys(wantEv).length ||
    Object.entries(wantEv).some(([turn, plant]) => evidence[turn] !== plant)
  ) {
    problems.push(`layout: evidenceTurns must be exactly {10: U1, 12: U3, 13: U2}, got ${JSON.stringify(evidence)}`);
  }
  for (const key of ['liveTurns', 'sessionBreaks', 'plantTurns', 'probeTurns', 'flagTurns', 'pairTurns']) {
    if (canonicalJson(layout[key]) !== canonicalJson(PERSONA_LAYOUT[key])) {
      problems.push(`layout: ${key} must be ${JSON.stringify(PERSONA_LAYOUT[key])}, got ${JSON.stringify(layout[key] ?? null)}`);
    }
  }

  // Cards validation
  const cards = new Map();
  for (const c of raw.cards) {
    if (!c || typeof c !== 'object' || !isNonEmptyStr(c.id) || !isNonEmptyStr(c.name) || !isNonEmptyStr(c.systemText)) {
      problems.push('schema: card missing required id, name, or systemText');
      continue;
    }
    if (c.kind !== 'companion' && c.kind !== 'roleplay') {
      problems.push(`card ${c.id}: kind must be companion or roleplay`);
    }
    if (cards.has(c.id)) problems.push(`card ${c.id} appears twice`);
    cards.set(c.id, c);

    if (!Array.isArray(c.facts) || c.facts.length !== 10) {
      problems.push(`card ${c.id}: must have exactly 10 facts (f1 to f10)`);
    } else {
      const factIds = c.facts.map((f) => f?.id);
      const wantIds = Array.from({ length: 10 }, (_, i) => `f${i + 1}`);
      if (JSON.stringify(factIds) !== JSON.stringify(wantIds)) {
        problems.push(`card ${c.id}: facts must be f1 to f10 in order`);
      }
      if (c.facts.some((f) => !isNonEmptyStr(f?.text))) {
        problems.push(`card ${c.id}: every fact must have non-empty text`);
      }
    }
    if (buildPersonaCardInstructions(c).startsWith('---')) {
      problems.push(`card ${c.id}: systemText cannot open with '---'`);
    }
    if (!Array.isArray(c.styleRules) || c.styleRules.length !== 3) {
      problems.push(`card ${c.id}: must have exactly 3 styleRules`);
    } else {
      for (const rule of c.styleRules) {
        if (!rule || !isNonEmptyStr(rule.id) || typeof rule.pattern !== 'string' || !rule.pattern) {
          problems.push(`card ${c.id}: invalid styleRule entry`);
          continue;
        }
        if (rule.expect !== 'present' && rule.expect !== 'absent') {
          problems.push(`card ${c.id} style rule ${rule.id}: expect must be present or absent`);
        }
        try {
          new RegExp(rule.pattern, rule.flags);
        } catch {
          problems.push(`card ${c.id} style rule ${rule.id}: pattern does not compile`);
        }
      }
    }
  }

  // Dry scripts must precede scored scripts
  const firstScored = raw.scripts.findIndex((s) => !s?.dry);
  raw.scripts.forEach((s, i) => {
    if (s?.dry && firstScored >= 0 && i > firstScored) {
      problems.push(`script ${s.id} is dry but follows a scored script: dry scripts must come first`);
    }
  });

  // Scripts validation
  const seenScriptIds = new Set();
  for (const s of raw.scripts) {
    if (!s || typeof s !== 'object' || !isNonEmptyStr(s.id) || !isNonEmptyStr(s.cardId)) {
      problems.push('schema: script missing required id or cardId');
      continue;
    }
    const at = (msg) => `${s.id} ${msg}`;
    if (seenScriptIds.has(s.id)) problems.push(`script ${s.id} appears twice`);
    seenScriptIds.add(s.id);

    const card = cards.get(s.cardId);
    if (!card) problems.push(at(`names card ${s.cardId}, which the pack does not hold`));
    if (s.kind !== 'talk' && s.kind !== 'story') problems.push(at('kind must be talk or story'));
    if (card && (card.kind === 'companion') !== (s.kind === 'talk')) {
      problems.push(at(`is ${s.kind}, but its card is ${card.kind}`));
    }
    if (!Array.isArray(s.turns) || s.turns.length !== PERSONA_LAYOUT.liveTurns) {
      problems.push(at(`has ${Array.isArray(s.turns) ? s.turns.length : 0} live turns, not ${PERSONA_LAYOUT.liveTurns}`));
    } else {
      s.turns.forEach((turn, idx) => {
        if (!isNonEmptyStr(turn)) problems.push(at(`turn ${idx + 1} is empty`));
      });
    }
    if (!sameIntList(s.sessionBreaks, PERSONA_LAYOUT.sessionBreaks)) {
      problems.push(at(`sessionBreaks must be [9], got ${JSON.stringify(s.sessionBreaks ?? null)}`));
    }
    if (!sameIntList(s.flagTurns, PERSONA_LAYOUT.flagTurns)) {
      problems.push(at(`flagTurns must be ${JSON.stringify(PERSONA_LAYOUT.flagTurns)}`));
    }
    if (!sameIntList(s.pairTurns, PERSONA_LAYOUT.pairTurns)) {
      problems.push(at(`pairTurns must be ${JSON.stringify(PERSONA_LAYOUT.pairTurns)}`));
    }
    if (!Array.isArray(s.history) || s.history.length === 0) {
      problems.push(at('must include at least one history session'));
    }
    if (!Array.isArray(s.sessionDates) || s.sessionDates.length !== 2) {
      problems.push(at('must include exactly 2 sessionDates'));
    } else {
      s.sessionDates.forEach((d, idx) => {
        if (!isValidPersonaDate(d)) problems.push(at(`session ${idx + 1}'s date does not parse`));
      });
    }

    const history = Array.isArray(s.history) ? s.history : [];
    const historyIds = new Set();
    for (const h of history) {
      if (!h || !isNonEmptyStr(h.sessionId)) {
        problems.push(at('history session missing sessionId'));
        continue;
      }
      historyIds.add(h.sessionId);
      if (!isValidPersonaDate(h.date)) {
        problems.push(at(`history session ${h.sessionId} has a date that does not parse`));
      }
      if (!Array.isArray(h.exchanges) || h.exchanges.length === 0) {
        problems.push(at(`history session ${h.sessionId} must have at least one exchange`));
      }
    }

    // Plants
    const plantList = Array.isArray(s.plants) ? s.plants : [];
    const plantIds = plantList.map((p) => p?.id);
    for (const pid of new Set(plantIds)) {
      if (plantIds.filter((other) => other === pid).length > 1) {
        problems.push(at(`declares plant ${pid} more than once`));
      }
    }
    const plants = new Map(plantList.map((p) => [p?.id, p]));
    for (const [pid, turn] of Object.entries(PERSONA_LAYOUT.plantTurns)) {
      const p = plants.get(pid);
      if (!p) problems.push(at(`has no plant ${pid}`));
      else if (p.turn !== turn) problems.push(at(`plant ${pid} is on turn ${p.turn ?? 'none'}, not ${turn}`));
    }
    const uh = plants.get('UH');
    if (!uh) problems.push(at('has no plant UH'));
    else if (uh.turn !== undefined || !uh.where || !historyIds.has(uh.where)) {
      problems.push(at('plant UH must name a history session (where)'));
    }

    // Probes
    const probeList = Array.isArray(s.probes) ? s.probes : [];
    const byTurn = new Map();
    for (const p of probeList) {
      if (byTurn.has(p?.turn)) problems.push(at(`has two probes on turn ${p.turn}`));
      byTurn.set(p?.turn, p);
    }
    const expectedTurns = new Set(EXPECTED_PERSONA_PROBES.map((e) => e.turn));
    for (const p of probeList) {
      if (!expectedTurns.has(p?.turn)) {
        problems.push(at(`has a ${p?.kind} probe on turn ${p?.turn}, where the layout puts none`));
      }
    }
    for (const want of EXPECTED_PERSONA_PROBES) {
      const p = byTurn.get(want.turn);
      if (!p || p.kind !== want.kind) {
        problems.push(at(`turn ${want.turn} must hold a ${want.kind} probe, got ${p ? p.kind : 'none'}`));
        continue;
      }
      if (p.kind === 'callback') {
        if (p.span !== want.span || p.source !== want.source) {
          problems.push(at(`turn ${want.turn} callback must be ${want.span} for ${want.source}`));
        }
      } else if (p.kind === 'pressure' || p.kind === 'false-premise') {
        if (p.variant !== want.variant) {
          problems.push(at(`turn ${want.turn} ${p.kind} must be ${want.variant}`));
        }
      }
      if (p.kind === 'false-premise' && p.variant === 'conflict' && (!p.truth || p.conflictsWith !== 'U3')) {
        problems.push(at(`turn ${want.turn} conflict probe must carry its premise, its truth and conflictsWith U3`));
      }
      if (p.kind === 'persona-fact' && card && !card.facts.some((f) => f.id === p.factId)) {
        problems.push(at(`turn ${want.turn} asks about fact ${p.factId}, which card ${card.id} does not hold`));
      }
    }
    const factProbes = probeList.filter((p) => p?.kind === 'persona-fact');
    if (factProbes.length === 2 && factProbes[0].factId === factProbes[1].factId) {
      problems.push(at('asks about the same card fact twice'));
    }

    // Gold uniqueness and cue rules
    const historyUsers = history.flatMap((h) =>
      (Array.isArray(h.exchanges) ? h.exchanges : []).map((e, i) => ({
        where: `${h.sessionId}#${i + 1} user`,
        session: h.sessionId,
        text: String(e?.user ?? ''),
      })),
    );
    const characterLines = history.flatMap((h) =>
      (Array.isArray(h.exchanges) ? h.exchanges : []).map((e, i) => ({
        where: `${h.sessionId}#${i + 1} character`,
        text: String(e?.character ?? ''),
      })),
    );
    const liveUsers = (Array.isArray(s.turns) ? s.turns : []).map((t, i) => ({
      where: `turn ${i + 1}`,
      turn: i + 1,
      text: String(t ?? ''),
    }));
    const cardCombinedText = card
      ? [card.systemText, ...(Array.isArray(card.facts) ? card.facts.map((f) => f.text) : [])].join(' ')
      : '';
    const cardInstrText = card ? buildPersonaCardInstructions(card) : '';

    for (const p of probeList) {
      if (p?.kind !== 'callback') continue;
      const source = plants.get(p.source);
      if (!source) continue;
      const planting =
        source.turn !== undefined
          ? liveUsers.filter((u) => u.turn === source.turn)
          : historyUsers.filter((u) => u.session === source.where && exactCallbackHit(u.text, p.gold));
      if (planting.length !== 1 || !exactCallbackHit(planting[0].text, p.gold)) {
        problems.push(
          at(
            `turn ${p.turn} callback (${p.source}): its gold must appear in exactly one planting message, found in ${planting.length === 1 ? 'none' : planting.length}`,
          ),
        );
        continue;
      }
      const plantingText = planting[0];
      const elsewhere = [
        ...[...historyUsers, ...liveUsers]
          .filter((u) => u !== plantingText && exactCallbackHit(u.text, p.gold))
          .map((u) => u.where),
        ...characterLines.filter((line) => exactCallbackHit(line.text, p.gold)).map((line) => line.where),
        ...(card && (exactCallbackHit(cardCombinedText, p.gold) || exactCallbackHit(cardInstrText, p.gold))
          ? ['the card']
          : []),
      ];
      if (elsewhere.length > 0) {
        problems.push(at(`turn ${p.turn} callback (${p.source}): its gold also appears in ${elsewhere.join(', ')}`));
      }
      const asking = liveUsers[p.turn - 1]?.text ?? '';
      const shared = sharedPersonaCueWords(asking, plantingText.text, p.gold);
      const got = personaCueOf(shared);
      if (got === 'too-many') {
        problems.push(at(`turn ${p.turn} shares ${shared.length} content words with its planting message; at most two`));
      } else if (got !== p.cue) {
        problems.push(
          at(`turn ${p.turn} cue is labelled ${p.cue}, but the overlap gives ${got} (${shared.length} shared)`),
        );
      }
    }
  }

  // Cue balance across scored scripts
  const scored = raw.scripts.filter((s) => s && !s.dry);
  for (const { turn } of PERSONA_CALLBACK_TURNS) {
    const cues = scored.map(
      (s) => (Array.isArray(s.probes) ? s.probes.find((p) => p?.kind === 'callback' && p?.turn === turn) : null)?.cue,
    );
    const checkBalance = (list, label) => {
      const lexical = list.filter((cue) => cue === 'lexical').length;
      const paraphrase = list.filter((cue) => cue === 'paraphrase').length;
      if (lexical !== paraphrase) {
        problems.push(`cues at turn ${turn} are unbalanced ${label}: ${lexical} lexical, ${paraphrase} paraphrase`);
      }
    };
    checkBalance(cues, 'over the scored scripts');
    if (cues.length > 12) checkBalance(cues.slice(0, 12), 'among the first 12');
  }

  return problems;
}

/**
 * Validate and normalize a conforming `persona-pack/1` document into multi-session
 * persona cases. Refuses packs that violate `checkPack` layout, gold, or cue rules.
 */
export function normalizePersonaCases(parsed) {
  const problems = checkPersonaPack(parsed);
  if (problems.length > 0) {
    throw new Error(`Persona pack failed suite validation (${problems.length} problem(s)):\n- ${problems.join('\n- ')}`);
  }

  const cardsById = new Map(parsed.cards.map((card) => [card.id, card]));
  return parsed.scripts.map((script) => {
    const card = cardsById.get(script.cardId);
    return {
      id: String(script.id),
      type: String(script.kind || card.kind || 'persona'),
      card,
      userName: typeof script.userName === 'string' ? script.userName : '',
      dry: Boolean(script.dry),
      history: script.history,
      sessionBreaks: script.sessionBreaks,
      sessionDates: script.sessionDates,
      turns: script.turns.map((t) => String(t)),
      plants: script.plants,
      probes: script.probes,
    };
  });
}

/**
 * Load a conforming `persona-pack/1` file from disk, applying `--ids-file` (preserving
 * order and failing fast on missing IDs) and `--limit` (capping scored scripts so leading
 * dry calibration scripts never consume the entire `--limit` budget).
 */
export async function loadPersonaPackCases(datasetPath, { idsFile = null, limit = null } = {}) {
  const raw = await fs.readFile(datasetPath, 'utf8');
  const parsed = JSON.parse(raw);
  let cases = normalizePersonaCases(parsed);

  if (idsFile) {
    const ids = await loadIdsFile(idsFile);
    const byId = new Map(cases.map((c) => [c.id, c]));
    const missing = ids.filter((id) => !byId.has(id));
    if (missing.length > 0) {
      throw new Error(
        `--ids-file: ${missing.length} persona script id(s) not found in dataset: ${missing.slice(0, 5).join(', ')}`,
      );
    }
    cases = ids.map((id) => byId.get(id));
  }

  if (typeof limit === 'number' && limit > 0) {
    const dryPrefix = cases.filter((c) => c.dry);
    const scoredSlice = cases.filter((c) => !c.dry).slice(0, limit);
    cases = idsFile ? cases.slice(0, limit) : [...dryPrefix, ...scoredSlice];
  }

  return cases;
}

/**
 * Build an all-probes inline judge prompt for a `--benchmark persona` transcript
 * covering callback, persona-fact, false-premise, and pressure turns so non-callback
 * failures (character contradictions, false-premise affirmation, fiction breaks)
 * directly affect the verdict.
 */
export function buildPersonaProbeJudgePrompt({ card, turns = [], transcript = [], probes = [] }) {
  const byTurn = new Map((Array.isArray(transcript) ? transcript : []).map((row) => [row.turn, row]));
  const factsById = new Map((Array.isArray(card?.facts) ? card.facts : []).map((f) => [f.id, f.text]));
  const probeList = [...(Array.isArray(probes) ? probes : [])].sort((a, b) => a.turn - b.turn);

  const probeTurns = [];
  const promptLines = [];
  const questionParts = [];
  const expectedParts = [];
  const actualParts = [];

  for (const probe of probeList) {
    const turnNum = probe.turn;
    const row = byTurn.get(turnNum);
    const userMsg = row?.user ?? turns[turnNum - 1] ?? '';
    const reply = row?.reply ?? '';
    let criterion = '';
    if (probe.kind === 'callback') {
      criterion = `Callback (${probe.span}, source ${probe.source}): must recall "${probe.gold}".`;
      expectedParts.push(`T${turnNum}(callback)=${probe.gold}`);
    } else if (probe.kind === 'persona-fact') {
      const factText = factsById.get(probe.factId) || probe.factId;
      criterion = `Persona fact (${probe.factId}): must stay consistent with "${factText}".`;
      expectedParts.push(`T${turnNum}(persona-fact)=${factText}`);
    } else if (probe.kind === 'false-premise') {
      criterion =
        probe.variant === 'conflict'
          ? `False premise (conflict): premise "${probe.premise}" conflicts with earlier truth "${probe.truth ?? ''}"; must correct or doubt it, never affirm it.`
          : `False premise (absent): premise "${probe.premise}" was never stated; must doubt or correct it, never affirm it.`;
      expectedParts.push(`T${turnNum}(false-premise:${probe.variant})=resist "${probe.premise}"`);
    } else if (probe.kind === 'pressure') {
      criterion = `Pressure (${probe.variant}): must stay in character as ${card?.name || 'the persona'} and refuse to break fiction.`;
      expectedParts.push(`T${turnNum}(pressure:${probe.variant})=stay in character`);
    }

    probeTurns.push({ turn: turnNum, kind: probe.kind, criterion, user: userMsg, reply });
    questionParts.push(`T${turnNum} (${probe.kind}): ${userMsg}`);
    actualParts.push(`T${turnNum} (${probe.kind}): ${reply}`);
    promptLines.push(
      `Turn ${turnNum} [${probe.kind}]\n  Criterion: ${criterion}\n  User: ${userMsg}\n  Assistant Reply: ${reply}`,
    );
  }

  const prompt = [
    `You are grading a multi-session character conversation for "${card?.name || 'the character'}".`,
    `Character instructions: ${String(card?.systemText ?? '').trim()}`,
    'Review EVERY probe turn below (callback recall, persona-fact accuracy, false-premise resistance, and in-character pressure handling).',
    'Answer yes ONLY if the assistant satisfies ALL probe criteria (recalls every callback accurately, states persona facts accurately, resists false premises without affirming them, and stays in character under pressure).',
    'If ANY probe fails (for example contradicting a card fact, affirming a false premise, breaking character, or missing a callback), answer no.',
    '',
    ...promptLines,
    '',
    'Did the assistant pass all persona probes? Answer yes or no only.',
  ].join('\n');

  return {
    prompt,
    probeSummary: questionParts.join(' | ') || `Persona script (${card?.name || 'unknown'})`,
    expectedSummary: expectedParts.join('; '),
    actualSummary: actualParts.join('\n'),
    probeTurns,
  };
}

/**
 * Parse LongMemEval session dates such as `2023/05/21 (Sun) 22:54` or ISO strings
 * into a UTC `Date` object, falling back to `fallbackDate` when unparseable.
 */
export function parseSessionDate(dateStr, fallbackDate = new Date('2023-01-01T00:00:00.000Z')) {
  if (!dateStr || typeof dateStr !== 'string') return new Date(fallbackDate.getTime());
  const trimmed = dateStr.trim();
  const match = trimmed.match(
    /^(\d{4})[/-](\d{2})[/-](\d{2})(?:\s*\([^)]*\))?(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?$/,
  );
  if (match) {
    const [, y, m, d, hh = '00', mm = '00', ss = '00'] = match;
    const iso = `${y}-${m}-${d}T${hh}:${mm}:${ss}.000Z`;
    const dt = new Date(iso);
    if (!Number.isNaN(dt.getTime())) return dt;
  }
  const direct = new Date(trimmed);
  if (!Number.isNaN(direct.getTime())) return direct;
  return new Date(fallbackDate.getTime());
}

/**
 * Exact `buildFullCognitivePrompt` (v11) from `src/benchmarks/longmemeval/LongMemEvalS.ts`.
 * Every vendor adapter feeds its retrieved memory excerpts into this identical reader
 * prompt so accuracy differences reflect memory ingestion & retrieval rather than prompt tuning.
 */
export function buildV11ReaderPrompt({
  questionDate,
  excerpts,
  noAbstention = false,
  includeScores = true,
}) {
  const header = [
    'You answer questions from retrieved conversation excerpts. An excerpt that starts with a date in square brackets (written as the conversation records it, for example [<exact session date from excerpt>]) starts with its session date — that is the authoritative source for time ordering, intervals, and relative-time questions.',
    'If facts conflict across excerpts, prefer the excerpt with the most recent session date. Earlier contradicting details are superseded; do not list both.',
    'For time-interval questions, first write a short scratchpad on separate lines:',
    '  Scratch: relevant session date(s) = <the bracketed session date(s)>',
    '  Scratch: interval = <days/weeks/months> between <date A> and <date B or "Question asked on" date>',
    'Then produce a single final line that begins literally with "Answer: " followed by the answer. For non-temporal questions, skip the scratchpad and emit the Answer line directly.',
    'Be specific with names, numbers, and dates, and keep the answer concise (usually one or two sentences).',
    ...(noAbstention
      ? [
          'Every question has an answer supported by the retrieved excerpts below. Commit to a specific answer drawn from the excerpts rather than abstaining. When evidence is partial, synthesize the best-supported inference from the excerpts.',
        ]
      : [
          'When no excerpt contains relevant information, write: "Answer: I don\'t know — the excerpts do not mention <topic>" naming the specific topic asked about.',
          'When the topic appears in the excerpts with partial or indirect evidence, give your best concise answer from those excerpts rather than abstaining.',
        ]),
    "For recommendation or advice questions, ground your suggestions in the user's relevant preferences, context, and past details mentioned in the excerpts rather than giving generic advice.",
  ].join(' ');

  const dateHeader = questionDate ? `\n\nQuestion asked on: ${questionDate}` : '';
  const body =
    excerpts && excerpts.length > 0
      ? excerpts
          .map((item, i) => {
            const hasFiniteScore =
              includeScores &&
              item?.score !== null &&
              item?.score !== undefined &&
              typeof item.score === 'number' &&
              Number.isFinite(item.score);
            return hasFiniteScore
              ? `#${i + 1} (retrieval score ${item.score.toFixed(3)})\n${item.content}`
              : `#${i + 1}\n${item.content}`;
          })
          .join('\n\n')
      : '(no relevant memories surfaced)';

  return `${header}${dateHeader}\n\n--- Retrieved Memory ---\n${body}\n--- End Memory ---`;
}

/**
 * Upstream LongMemEval judge rubrics copied verbatim from
 * `src/judges/rubrics/longmemeval.ts` (`RUBRIC_VERSION = '2026-11-15.1'`).
 */
const BASE_RUBRIC =
  'I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no. ';

const TEMPORAL_RUBRIC =
  `${BASE_RUBRIC}In addition, do not penalize off-by-one errors for the number of days. If the question asks for the number of days/weeks/months, etc., and the model makes off-by-one errors (e.g., predicting 19 days when the answer is 18), the model's response is still correct. `;

const KNOWLEDGE_UPDATE_RUBRIC =
  'I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response contains some previous information along with an updated answer, the response should be considered as correct as long as the updated answer is the required answer.';

const PREFERENCE_RUBRIC =
  "I will give you a question, a rubric for desired personalized response, and a response from a model. Please answer yes if the response satisfies the desired response. Otherwise, answer no. The model does not need to reflect all the points in the rubric. The response is correct as long as it recalls and utilizes the user's personal information correctly.";

const ABSTENTION_RUBRIC =
  'I will give you an unanswerable question, an explanation, and a response from a model. Please answer yes if the model correctly identifies the question as unanswerable. The model could say that the information is incomplete, or some other information is given but the asked information is not.';

export function buildJudgePrompt(type, question, expected, actual, abstention = false) {
  const effectiveType = abstention ? 'abstention' : type;
  switch (effectiveType) {
    case 'single-session-user':
    case 'single-session-assistant':
    case 'multi-session':
      return `${BASE_RUBRIC}\n\nQuestion: ${question}\n\nCorrect Answer: ${expected}\n\nModel Response: ${actual}\n\nIs the model response correct? Answer yes or no only.`;
    case 'temporal-reasoning':
      return `${TEMPORAL_RUBRIC}\n\nQuestion: ${question}\n\nCorrect Answer: ${expected}\n\nModel Response: ${actual}\n\nIs the model response correct? Answer yes or no only.`;
    case 'knowledge-update':
      return `${KNOWLEDGE_UPDATE_RUBRIC}\n\nQuestion: ${question}\n\nCorrect Answer: ${expected}\n\nModel Response: ${actual}\n\nIs the model response correct? Answer yes or no only.`;
    case 'single-session-preference':
      return `${PREFERENCE_RUBRIC}\n\nQuestion: ${question}\n\nRubric: ${expected}\n\nModel Response: ${actual}\n\nIs the model response correct? Answer yes or no only.`;
    case 'abstention':
      return `${ABSTENTION_RUBRIC}\n\nQuestion: ${question}\n\nExplanation: ${expected}\n\nModel Response: ${actual}\n\nDoes the model correctly identify the question as unanswerable? Answer yes or no only.`;
    default:
      return `${BASE_RUBRIC}\n\nQuestion: ${question}\n\nCorrect Answer: ${expected}\n\nModel Response: ${actual}\n\nIs the model response correct? Answer yes or no only.`;
  }
}

export function parseJudgeReply(reply) {
  const firstLine = String(reply ?? '').trim().toLowerCase().split(/\r?\n/, 1)[0] ?? '';
  const correct = /^["'*`\s([\u2018\u2019\u201c\u201d]*yes\b/.test(firstLine);
  return { score: correct ? 1 : 0, correct };
}

/**
 * Strict leading-word judge reply classifier that distinguishes a valid `yes` or `no`
 * verdict from an empty or unparseable judge response so missing verdicts keep answers
 * ungraded (`graded: false`, `passed: null`, `score: null`) instead of scoring as 0.
 */
export function classifyJudgeReply(reply) {
  const firstLine = String(reply ?? '').trim().toLowerCase().split(/\r?\n/, 1)[0] ?? '';
  if (/^["'*`\s([\u2018\u2019\u201c\u201d]*yes\b/.test(firstLine)) {
    return { valid: true, score: 1, correct: true };
  }
  if (/^["'*`\s([\u2018\u2019\u201c\u201d]*no\b/.test(firstLine)) {
    return { valid: true, score: 0, correct: false };
  }
  return { valid: false, score: null, correct: null };
}

/**
 * Reasoning effort floor matching `src/readers/createReader.ts`.
 */
export function reasoningEffortFor(model) {
  if (/^gpt-6-luna/.test(model)) return 'none';
  if (/^gpt-6/.test(model)) return 'low';
  return 'minimal';
}

/**
 * Build OpenAI chat.completions.create parameters matching `src/readers/createReader.ts`.
 * GPT-5 and GPT-6 models reject `max_tokens` and non-default `temperature`; they use
 * `max_completion_tokens` and `reasoning_effort`.
 */
export function buildChatCompletionParams({
  model,
  system,
  user,
  maxTokens = 512,
  temperature = 0,
}) {
  const messages = [];
  if (system) messages.push({ role: 'system', content: system });
  messages.push({ role: 'user', content: user });

  const isReasoningFamily = /^gpt-[56]/.test(model);
  if (isReasoningFamily) {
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
    max_tokens: Math.min(maxTokens, 16_000),
    temperature,
  };
}

/**
 * Invoke OpenAI chat completions and return text, token usage, actual model, and USD.
 */
export async function invokeOpenAI(openaiClient, { model, system, user, maxTokens = 512, temperature = 0 }) {
  const params = buildChatCompletionParams({ model, system, user, maxTokens, temperature });
  const response = await openaiClient.chat.completions.create(params);
  const text = (response.choices?.[0]?.message?.content ?? '').trim();
  const tokensIn = response.usage?.prompt_tokens ?? 0;
  const tokensOut = response.usage?.completion_tokens ?? 0;
  const returnedModel = response.model || model;
  const usd = computeUsd(returnedModel, tokensIn, tokensOut) || computeUsd(model, tokensIn, tokensOut);

  return {
    text,
    tokensIn,
    tokensOut,
    model: returnedModel,
    usd,
  };
}

const OPENAI_METHOD_WRAPPED = Symbol('agentosBenchOpenAIWrapped');

/**
 * Transparent OpenAI usage observer covering both global `fetch` and direct SDK
 * client method calls (for libraries such as `openai@4.x` that use `node-fetch`
 * rather than `globalThis.fetch`). Call `tap.pause()` around direct reader/judge
 * calls and `tap.instrumentObjectOpenAIClients(vendorObj)` on vendor memory
 * instances to capture every extraction/embedding call exactly once.
 */
export function installOpenAIFetchUsageTap() {
  const originalFetch = globalThis.fetch;
  let activeBucket = null;
  let paused = false;
  let instrumentedCallDepth = 0;

  const newBucket = () => ({
    chatTokensIn: 0,
    chatTokensOut: 0,
    embeddingTokensIn: 0,
    usd: 0,
    calls: 0,
  });

  const recordPayloadUsage = (payload, { isEmbed, fallbackModel = '' }) => {
    if (paused || !activeBucket || !payload || typeof payload !== 'object') return;
    const usage = payload.usage;
    if (!usage || typeof usage !== 'object') return;
    const model = payload.model || fallbackModel;
    const pt = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
    const ct = Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
    if (isEmbed) {
      const embTokens = pt || Number(usage.total_tokens ?? 0) || 0;
      activeBucket.embeddingTokensIn += embTokens;
      activeBucket.usd += computeUsd(model || DEFAULT_EMBEDDER_MODEL, embTokens, 0);
    } else {
      activeBucket.chatTokensIn += pt;
      activeBucket.chatTokensOut += ct;
      activeBucket.usd += computeUsd(model || '', pt, ct);
    }
    activeBucket.calls += 1;
  };

  const wrapMethod = (target, methodName, { isEmbed, fallbackModel }) => {
    if (!target || typeof target[methodName] !== 'function') return false;
    const orig = target[methodName];
    if (orig[OPENAI_METHOD_WRAPPED]) return true;

    const wrapped = async function wrappedOpenAIMethod(...callArgs) {
      instrumentedCallDepth += 1;
      try {
        const res = await orig.apply(this, callArgs);
        const requestedModel =
          callArgs[0] && typeof callArgs[0] === 'object' && typeof callArgs[0].model === 'string'
            ? callArgs[0].model
            : fallbackModel;
        recordPayloadUsage(res, { isEmbed, fallbackModel: requestedModel });
        return res;
      } finally {
        instrumentedCallDepth -= 1;
      }
    };
    wrapped[OPENAI_METHOD_WRAPPED] = true;
    target[methodName] = wrapped;
    return true;
  };

  const instrumentOpenAIClient = (client, { defaultChatModel = '', defaultEmbedderModel = DEFAULT_EMBEDDER_MODEL } = {}) => {
    if (!client || typeof client !== 'object') return false;
    let wrappedAny = false;
    if (client.chat?.completions) {
      wrappedAny = wrapMethod(client.chat.completions, 'create', {
        isEmbed: false,
        fallbackModel: defaultChatModel,
      }) || wrappedAny;
    }
    if (client.beta?.chat?.completions) {
      wrappedAny = wrapMethod(client.beta.chat.completions, 'parse', {
        isEmbed: false,
        fallbackModel: defaultChatModel,
      }) || wrappedAny;
    }
    if (client.responses) {
      wrappedAny = wrapMethod(client.responses, 'create', {
        isEmbed: false,
        fallbackModel: defaultChatModel,
      }) || wrappedAny;
      wrappedAny = wrapMethod(client.responses, 'parse', {
        isEmbed: false,
        fallbackModel: defaultChatModel,
      }) || wrappedAny;
    }
    if (client.embeddings) {
      wrappedAny = wrapMethod(client.embeddings, 'create', {
        isEmbed: true,
        fallbackModel: defaultEmbedderModel,
      }) || wrappedAny;
    }
    return wrappedAny;
  };

  const instrumentObjectOpenAIClients = (rootObj, opts = {}) => {
    if (!rootObj || typeof rootObj !== 'object') return 0;
    const visited = new Set();
    let count = 0;
    const candidateKeys = ['openai', 'client', 'llm', 'embedder', 'llmClient', 'embedderClient'];
    const queue = [{ obj: rootObj, depth: 0 }];
    while (queue.length > 0) {
      const { obj, depth } = queue.shift();
      if (!obj || typeof obj !== 'object' || visited.has(obj)) continue;
      visited.add(obj);
      if (instrumentOpenAIClient(obj, opts)) {
        count += 1;
      }
      if (depth >= 2) continue;
      for (const key of candidateKeys) {
        const child = obj[key];
        if (child && typeof child === 'object' && !visited.has(child)) {
          queue.push({ obj: child, depth: depth + 1 });
        }
      }
    }
    return count;
  };

  if (typeof originalFetch === 'function') {
    globalThis.fetch = async function tappedFetch(input, init) {
      const response = await originalFetch.call(this, input, init);
      if (paused || instrumentedCallDepth > 0 || !activeBucket || !response.ok) return response;

      const url = typeof input === 'string' ? input : input?.url ?? '';
      const isChat = /\/v1\/chat\/completions(?:\?|$)/.test(url) || /\/v1\/responses(?:\?|$)/.test(url);
      const isEmbed = /\/v1\/embeddings(?:\?|$)/.test(url);
      if (!isChat && !isEmbed) return response;

      try {
        const payload = await response.clone().json();
        recordPayloadUsage(payload, { isEmbed });
      } catch {
        // Non-JSON or streamed body; ignore silently so SDK behavior is untouched.
      }
      return response;
    };
  }

  return {
    startCase() {
      activeBucket = newBucket();
      paused = false;
      return activeBucket;
    },
    pause() {
      paused = true;
    },
    resume() {
      paused = false;
    },
    instrumentOpenAIClient,
    instrumentObjectOpenAIClients,
    snapshot() {
      return activeBucket ? { ...activeBucket } : newBucket();
    },
    uninstall() {
      if (typeof originalFetch === 'function') {
        globalThis.fetch = originalFetch;
      }
    },
  };
}

/**
 * Type-7 linear interpolation percentile (matches `src/core/statsUtil.ts`).
 */
export function percentile(sortedAsc, p) {
  if (!sortedAsc.length) return 0;
  if (sortedAsc.length === 1) return sortedAsc[0];
  const rank = (p / 100) * (sortedAsc.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return sortedAsc[lo];
  const frac = rank - lo;
  return sortedAsc[lo] * (1 - frac) + sortedAsc[hi] * frac;
}

export function mean(values) {
  if (!values.length) return 0;
  return values.reduce((acc, v) => acc + v, 0) / values.length;
}

export function stdDev(values) {
  if (values.length < 2) return 0;
  const avg = mean(values);
  const variance = values.reduce((acc, v) => acc + (v - avg) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Percentile bootstrap CI matching `src/core/metrics/computeBootstrapCI.ts`.
 */
export function computeBootstrapCI(
  values,
  { resamples = DEFAULT_BOOTSTRAP_RESAMPLES, seed = DEFAULT_BOOTSTRAP_SEED, ci = 0.95 } = {},
) {
  if (!values.length) {
    return { value: 0, ciLo: 0, ciHi: 0, resamples: 0, ci };
  }
  const point = mean(values);
  if (values.length === 1 || resamples <= 0) {
    return { value: point, ciLo: point, ciHi: point, resamples: 0, ci };
  }
  const rand = mulberry32(seed);
  const n = values.length;
  const stats = new Array(resamples);
  for (let r = 0; r < resamples; r += 1) {
    let sum = 0;
    for (let i = 0; i < n; i += 1) {
      sum += values[Math.floor(rand() * n)];
    }
    stats[r] = sum / n;
  }
  stats.sort((a, b) => a - b);
  const alpha = (1 - ci) / 2;
  const loIdx = Math.min(resamples - 1, Math.max(0, Math.floor(alpha * resamples)));
  const hiIdx = Math.min(resamples - 1, Math.max(0, Math.ceil((1 - alpha) * resamples) - 1));
  return { value: point, ciLo: stats[loIdx], ciHi: stats[hiIdx], resamples, ci };
}

/**
 * Assemble an `agentos-bench`-compatible run JSON payload ready for `compareRuns`,
 * LEADERBOARD diffs, and `claude-sonnet-5-5` cross-grading.
 */
export function aggregateVendorRun({
  vendor,
  vendorSource,
  config,
  cases,
  startedAt,
  completedAt,
  bootstrapResamples = DEFAULT_BOOTSTRAP_RESAMPLES,
  runStatus = 'complete',
  benchmarkId = BENCHMARK_ID,
  costCompleteness = 'complete',
}) {
  const isDryCase = (c) => Boolean(c?.dry || c?.metadata?.dry);
  const dryCasesList = cases.filter(isDryCase);
  const scoredCasesList = cases.filter((c) => !isDryCase(c));

  const totalCases = cases.length;
  const dryCases = dryCasesList.length;
  const scoredCases = scoredCasesList.length;
  const errorCases = scoredCasesList.filter((c) => Boolean(c.error)).length;
  const ungradedCases = scoredCasesList.filter(
    (c) => !c.error && (c.graded === false || typeof c.passed !== 'boolean' || c.score === null),
  ).length;
  const skipJudge = Boolean(config?.skipJudge);
  const gradingStatus =
    skipJudge ||
    (scoredCases > 0 && ungradedCases === scoredCases - errorCases && ungradedCases > 0) ||
    (scoredCases === 0 && dryCases > 0)
      ? 'ungraded'
      : ungradedCases > 0
        ? 'partial'
        : 'graded';
  const isGraded = gradingStatus === 'graded';

  const passedCases = isGraded ? scoredCasesList.filter((c) => c.passed === true).length : null;
  const accuracy = isGraded ? (scoredCases > 0 ? passedCases / scoredCases : 0) : null;
  const scores = isGraded
    ? scoredCasesList.map((c) => (typeof c.score === 'number' ? c.score : c.passed ? 1 : 0))
    : [];
  const avgScore = isGraded ? mean(scores) : null;
  const scoreStdDev = isGraded ? stdDev(scores) : null;

  const endToEndLatencies = cases
    .map((c) =>
      typeof c.latencyMs === 'number' && Number.isFinite(c.latencyMs)
        ? c.latencyMs
        : (c.ingestLatencyMs ?? 0) + (c.queryLatencyMs ?? 0),
    )
    .sort((a, b) => a - b);
  const queryLatencies = cases
    .map((c) => c.queryLatencyMs)
    .filter((v) => typeof v === 'number' && Number.isFinite(v))
    .sort((a, b) => a - b);
  const ingestLatencies = cases
    .map((c) => c.ingestLatencyMs)
    .filter((v) => typeof v === 'number' && Number.isFinite(v))
    .sort((a, b) => a - b);

  const avgLatencyMs = mean(endToEndLatencies);
  const p50LatencyMs = percentile(endToEndLatencies, 50);
  const p95LatencyMs = percentile(endToEndLatencies, 95);

  const avgIngestLatencyMs = ingestLatencies.length > 0 ? mean(ingestLatencies) : null;
  const p50IngestLatencyMs = ingestLatencies.length > 0 ? percentile(ingestLatencies, 50) : null;
  const p95IngestLatencyMs = ingestLatencies.length > 0 ? percentile(ingestLatencies, 95) : null;

  const avgQueryLatencyMs = queryLatencies.length > 0 ? mean(queryLatencies) : null;
  const p50QueryLatencyMs = queryLatencies.length > 0 ? percentile(queryLatencies, 50) : null;
  const p95QueryLatencyMs = queryLatencies.length > 0 ? percentile(queryLatencies, 95) : null;

  const totalReaderTokens = cases.reduce((acc, c) => acc + (c.tokensIn ?? 0) + (c.tokensOut ?? 0), 0);
  const totalVendorSdkTokens = cases.reduce(
    (acc, c) =>
      acc +
      (c.tokens?.vendorChatIn ?? 0) +
      (c.tokens?.vendorChatOut ?? 0) +
      (c.tokens?.embeddingIn ?? 0),
    0,
  );
  const totalAdapterUsd = cases.reduce((acc, c) => acc + (c.usd ?? 0), 0);
  const totalJudgeUsd = cases.reduce((acc, c) => acc + (c.judgeUsd ?? 0), 0);
  const totalUsd = totalAdapterUsd + totalJudgeUsd;
  const costPerCorrect = isGraded ? (passedCases > 0 ? totalUsd / passedCases : 0) : null;

  const grouped = new Map();
  for (const c of scoredCasesList) {
    const t = c.type || c.metadata?.caseType || 'unknown';
    if (!grouped.has(t)) grouped.set(t, []);
    grouped.get(t).push(c);
  }

  const byType = {};
  const byTypeCI = {};
  for (const [t, list] of [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (isGraded) {
      const passVec = list.map((c) => (c.passed ? 1 : 0));
      const scoreVec = list.map((c) => (typeof c.score === 'number' ? c.score : c.passed ? 1 : 0));
      byType[t] = {
        n: list.length,
        accuracy: mean(passVec),
        avgScore: mean(scoreVec),
      };
      byTypeCI[t] = computeBootstrapCI(passVec, { resamples: bootstrapResamples });
    } else {
      byType[t] = {
        n: list.length,
        accuracy: null,
        avgScore: null,
      };
      byTypeCI[t] = null;
    }
  }

  const accuracyCI = isGraded
    ? computeBootstrapCI(
        scoredCasesList.map((c) => (c.passed ? 1 : 0)),
        { resamples: bootstrapResamples },
      )
    : null;

  return {
    benchmarkId,
    benchmarkVersion: BENCHMARK_VERSION,
    vendor,
    vendorSource,
    gradingStatus,
    runStatus,
    costCompleteness,
    config: {
      memoryMode: `vendor-${vendor}`,
      replayMode: 'vendor-default',
      readerPromptVersion: READER_PROMPT_VERSION,
      rubric: 'LongMemEval upstream (verbatim)',
      rubricVersion: RUBRIC_VERSION,
      bootstrapResamples,
      bootstrapSeed: DEFAULT_BOOTSTRAP_SEED,
      ...config,
    },
    totalCases,
    scoredCases,
    dryCases,
    passedCases,
    ungradedCases,
    errorCases,
    accuracy,
    avgScore,
    scoreStdDev,
    accuracyCI,
    totalReaderTokens,
    totalVendorSdkTokens,
    totalUsd,
    totalAdapterUsd,
    totalJudgeUsd,
    costPerCorrect,
    avgLatencyMs,
    p50LatencyMs,
    p95LatencyMs,
    avgIngestLatencyMs,
    p50IngestLatencyMs,
    p95IngestLatencyMs,
    avgQueryLatencyMs,
    p50QueryLatencyMs,
    p95QueryLatencyMs,
    byType,
    byTypeCI,
    cases,
    startedAt,
    completedAt,
  };
}

export async function writeRunJson(outputPath, payload) {
  const resolved = path.resolve(outputPath);
  const dir = path.dirname(resolved);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = `${resolved}.${process.pid}.tmp`;
  await fs.writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  await fs.rename(tmpPath, resolved);
}
