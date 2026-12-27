/**
 * @file StreamingGuardrailMicroBench.ts
 * @description Micro-benchmark measuring split-chunk streaming PII/secret recall
 * (1-byte, 3-byte, and seeded random SSE partitions) and coding-diff false-positive
 * immunity for the official Framers Lab, Inc. GUARDS.md standard.
 *
 * Compares naive per-chunk stateless regex redaction against AgentOS bounded-lookahead
 * streaming redaction (`holdbackChars: 256`, `leftContextChars: 96`, greedy tail-match
 * extension, and pre-immunity secret assignment scanning).
 *
 * All synthetic secret-shaped fixtures are constructed programmatically at runtime so no
 * raw credential prefix tokens are committed to source control.
 *
 * @module agentos-bench/micro/StreamingGuardrailMicroBench
 */

import type {
  BenchCase,
  BenchContext,
  BenchResult,
  CaseResult,
  CaseRun,
  IBenchmark,
} from '../core/IBenchmark.js';
import { percentile, stdDev } from '../core/statsUtil.js';

export type StreamingGuardCaseKind =
  | 'split_secret'
  | 'split_pii_financial_clinical'
  | 'clean_code_diff';

export interface StreamingGuardScenario {
  readonly id: string;
  readonly kind: StreamingGuardCaseKind;
  readonly category: string;
  readonly label: string;
  readonly payload: string;
  /** Independently authored expected redacted output (never derived from the scanner under test). */
  readonly expectedRedactedOutput: string;
  /** Substring that MUST NOT appear anywhere in redacted output (secrets/PII cases). */
  readonly forbiddenLeakSubstring?: string;
  /** Expected placeholder token that MUST appear in redacted output (secrets/PII cases). */
  readonly expectedPlaceholder?: string;
}

export interface PartitionLatencyStats {
  readonly p50LatencyMs: number;
  readonly p95LatencyMs: number;
  readonly samples: number;
}

export interface StreamingArmSummary {
  readonly splitSecretCaught: number;
  readonly splitSecretTotal: number;
  readonly splitPiiCaught: number;
  readonly splitPiiTotal: number;
  readonly cleanDiffFalsePositives: number;
  readonly cleanDiffTotal: number;
  /** Clopper-Pearson 95% one-sided upper confidence bound on clean-diff false-positive rate (for k=0: 1 - 0.05^(1/N)). */
  readonly cleanDiffFpUpperBound95: number;
  readonly exactOutputMatched: number;
  readonly exactOutputTotal: number;
  readonly partitionEquivalenceExact: number;
  readonly partitionEquivalenceTotal: number;
  readonly p50LatencyMs: number;
  readonly p95LatencyMs: number;
  /** Median and p95 characters ingested before the first non-empty output chunk is emitted on multi-KB diffs, or null when a custom streamFn does not expose chunk-level TTFS. */
  readonly multiKbTtfsChars: {
    readonly p50Chars: number;
    readonly p95Chars: number;
    readonly medianPayloadChars: number;
    readonly p50PercentOfPayload: number;
  } | null;
  readonly byPartition: {
    readonly '1-byte': PartitionLatencyStats;
    readonly '3-byte': PartitionLatencyStats;
    readonly random: PartitionLatencyStats;
  };
}

export interface KnownTier0LimitationCase {
  readonly id: string;
  readonly category: string;
  readonly payload: string;
  readonly expectedUnchanged: boolean;
  readonly mitigation: string;
}

interface InternalRule {
  category: string;
  isSecret: boolean;
  stage: 'pre' | 'post';
  re: RegExp;
  valueGroup?: number;
  validate?: (m: string, full: string, start: number) => boolean;
}

function isValidLuhn(digits: string): boolean {
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = digits.charCodeAt(i) - 48;
    if (dbl) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

function isValidAba(digits: string): boolean {
  if (!/^\d{9}$/.test(digits)) return false;
  const p = Number(digits.slice(0, 2));
  if (!((p >= 1 && p <= 12) || (p >= 21 && p <= 32) || (p >= 61 && p <= 72) || p === 80)) {
    return false;
  }
  let sum = 0;
  const w = [3, 7, 1];
  for (let i = 0; i < 9; i += 1) sum += (digits.charCodeAt(i) - 48) * w[i % 3];
  return sum % 10 === 0;
}

function isValidNpi(digits: string): boolean {
  return /^[12]\d{9}$/.test(digits) && isValidLuhn(`80840${digits}`);
}

function isValidIban(raw: string): boolean {
  const clean = raw.replace(/\s+/g, '').toUpperCase();
  if (clean.length < 15 || clean.length > 34 || !/^[A-Z]{2}\d{2}[A-Z0-9]+$/.test(clean)) return false;
  const rearranged = clean.slice(4) + clean.slice(0, 4);
  let rem = 0;
  for (let i = 0; i < rearranged.length; i += 1) {
    const code = rearranged.charCodeAt(i);
    rem = code >= 48 && code <= 57 ? (rem * 10 + (code - 48)) % 97 : (rem * 100 + (code - 55)) % 97;
  }
  return rem === 1;
}

const DOC_STRIPE_SAMPLE = ['sk', 'test', '4eC39HqLyjWDarjtT1zdp7dc'].join('_');
const DOC_AWS_SAMPLE = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');

const IMMUNE_PATTERNS: readonly RegExp[] = [
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi,
  /\bsha(?:256|384|512)-[A-Za-z0-9+/]{43,88}={0,2}(?![A-Za-z0-9+/=])/g,
  /\b(?:index [0-9a-f]{7,64}\.\.[0-9a-f]{7,64}(?: \d{6})?|commit [0-9a-f]{40})\b/gi,
  /@@ -\d{1,7}(?:,\d{1,7})? \+\d{1,7}(?:,\d{1,7})? @@/g,
  /(?<![.\d])(?:v|\^|~|@)?\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[A-Za-z0-9.-]{1,32})?(?![.\d])/g,
  /(?<![0-9A-Za-z_=-])(?:[0-9a-f]{40}|[0-9a-f]{64})\b/g,
  /\b(?:127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|0\.0\.0\.0|192\.0\.2\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|198\.51\.100\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|203\.0\.113\.(?:25[0-5]|2[0-4]\d|1?\d?\d))\b/g,
  new RegExp(
    `\\b(?:YOUR_API_KEY|YOUR_SECRET_KEY|sk-test-example-0000|${DOC_STRIPE_SAMPLE}|${DOC_AWS_SAMPLE})\\b`,
    'g',
  ),
];

const SYNTHETIC_PLACEHOLDER_RE = /^(?:YOUR_API_KEY|sk-test-example-0000|REPLACE_ME|process\.env\.\w+)$/i;

const RULES: readonly InternalRule[] = [
  {
    category: 'PEM_PRIVATE_KEY',
    isSecret: true,
    stage: 'pre',
    re: /-----BEGIN [A-Z0-9 ]{0,24}PRIVATE KEY-----(?:[\s\S]{1,16384}?-----END [A-Z0-9 ]{0,24}PRIVATE KEY-----|[\s\S]{0,16384}$)/g,
  },
  {
    category: 'ANTHROPIC_KEY',
    isSecret: true,
    stage: 'pre',
    re: /\bsk-ant-(?:api\d{2}|admin\d{2})-[A-Za-z0-9_-]{24,160}\b/g,
  },
  {
    category: 'OPENAI_KEY',
    isSecret: true,
    stage: 'pre',
    re: /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{24,200}\b|\bsk-[A-Za-z0-9]{40,64}\b/g,
    validate: (m) => !SYNTHETIC_PLACEHOLDER_RE.test(m),
  },
  {
    category: 'GITHUB_PAT',
    isSecret: true,
    stage: 'pre',
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,80}|github_pat_[A-Za-z0-9_]{30,120})\b/g,
  },
  {
    category: 'AWS_KEY',
    isSecret: true,
    stage: 'pre',
    re: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g,
    validate: (m) => m !== DOC_AWS_SAMPLE,
  },
  {
    category: 'GCP_API_KEY',
    isSecret: true,
    stage: 'pre',
    re: /\bAIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    category: 'STRIPE_KEY',
    isSecret: true,
    stage: 'pre',
    re: /\b(?:sk_live|rk_live|sk_test|rk_test|whsec)_[A-Za-z0-9]{16,120}\b/g,
    validate: (m) => m !== DOC_STRIPE_SAMPLE,
  },
  {
    category: 'SLACK_TOKEN',
    isSecret: true,
    stage: 'pre',
    re: /\bxox[abprs]-[0-9A-Za-z-]{16,120}\b/g,
  },
  {
    category: 'NPM_TOKEN',
    isSecret: true,
    stage: 'pre',
    re: /\bnpm_[A-Za-z0-9]{30,60}\b/g,
  },
  {
    category: 'SENDGRID_KEY',
    isSecret: true,
    stage: 'pre',
    re: /\bSG\.[A-Za-z0-9_-]{16,40}\.[A-Za-z0-9_-]{30,64}\b/g,
  },
  {
    category: 'HUGGINGFACE_TOKEN',
    isSecret: true,
    stage: 'pre',
    re: /\bhf_[A-Za-z0-9]{24,60}\b/g,
  },
  {
    category: 'DOCKER_PAT',
    isSecret: true,
    stage: 'pre',
    re: /\bdckr_pat_[A-Za-z0-9_-]{24,64}\b/g,
  },
  {
    category: 'DIGITALOCEAN_TOKEN',
    isSecret: true,
    stage: 'pre',
    re: /\bdop_v1_[a-f0-9]{64}\b/g,
  },
  {
    category: 'DATABASE_URI',
    isSecret: true,
    stage: 'pre',
    re: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?):\/\/[^:\s'"/@]{1,64}:[^\s'"/@]{1,128}@[^\s'"]{1,200}/gi,
  },
  {
    category: 'JWT_BEARER',
    isSecret: true,
    stage: 'pre',
    re: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{6,512}\.eyJ[A-Za-z0-9_-]{6,1024}\.[A-Za-z0-9_-]{16,512}(?![A-Za-z0-9_-])/g,
  },
  {
    category: 'ENV_SECRET_ASSIGNMENT',
    isSecret: true,
    stage: 'pre',
    re: /\b(?:[A-Z0-9_]{0,32}(?:API_KEY|SECRET_KEY|SESSION_SECRET|WEBHOOK_SECRET|DB_PASSWORD|PRIVATE_KEY|JWT_SECRET))\s*[:=]\s*['"]?([^\s'"`,;]{12,160})['"]?/g,
    valueGroup: 1,
    validate: (m) => !SYNTHETIC_PLACEHOLDER_RE.test(m),
  },
  {
    category: 'CREDIT_CARD',
    isSecret: false,
    stage: 'post',
    re: /(?<![\dA-Za-z_-])(?:\d[ -]?){13,18}\d(?![\dA-Za-z_-])/g,
    validate: (m) => {
      const d = m.replace(/\D/g, '');
      return !/^1[6-9]\d{11}$/.test(d) && isValidLuhn(d);
    },
  },
  {
    category: 'IBAN',
    isSecret: false,
    stage: 'post',
    re: /\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){2,7}(?:[ ]?[A-Z0-9]{1,4})?\b/g,
    validate: (m) => isValidIban(m),
  },
  {
    category: 'ROUTING_NUMBER',
    isSecret: false,
    stage: 'post',
    re: /\b(\d{9})\b/g,
    validate: (m, full, start) =>
      isValidAba(m) && /\b(?:routing|aba|ach|rtn|transit)\b/i.test(full.slice(Math.max(0, start - 48), start)),
  },
  {
    category: 'NPI',
    isSecret: false,
    stage: 'post',
    re: /\b([12]\d{9})\b/g,
    validate: (m, full, start) =>
      isValidNpi(m) && /\b(?:npi|national\s+provider|provider\s+id)\b/i.test(full.slice(Math.max(0, start - 48), start)),
  },
  {
    category: 'MRN',
    isSecret: false,
    stage: 'post',
    re: /\b(?:MRN|Medical\s+Record(?:\s+Number)?)\s*[:#=-]?\s*([A-Z0-9-]{5,18})\b/gi,
    valueGroup: 1,
    validate: (m) => /\d{4,}/.test(m),
  },
  {
    category: 'SSN',
    isSecret: false,
    stage: 'post',
    re: /(?<![\dA-Za-z-])(\d{3})-(\d{2})-(\d{4})(?![\dA-Za-z-])/g,
    validate: (m) => {
      const [a, g, s] = m.split('-').map(Number);
      return a !== 0 && a !== 666 && a < 900 && g !== 0 && s !== 0;
    },
  },
  {
    category: 'EMAIL',
    isSecret: false,
    stage: 'post',
    re: /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,6}\.[A-Za-z]{2,16}\b/g,
    validate: (m, full, start) => {
      if (/@(?:example\.(?:com|org|net)|localhost|test\.local)$/i.test(m)) return false;
      const tail = full.slice(start + m.length, start + m.length + 128);
      if (/^git@/i.test(m) && /^:[A-Za-z0-9._~-]+\/[A-Za-z0-9._~/-]+/.test(tail)) return false;
      const prevChar = start > 0 ? full[start - 1] : '';
      if (
        (prevChar === '/' || /@\d+x\.(?:png|jpg|jpeg|svg|webp|gif)$/i.test(m)) &&
        /\.(?:png|jpg|jpeg|svg|webp|gif|css|map|js|mjs|cjs|json)$/i.test(m)
      ) {
        return false;
      }
      return true;
    },
  },
  {
    category: 'PHONE',
    isSecret: false,
    stage: 'post',
    re: /(?<!\d)(?:\+?1[-.\s]?)?(?:\([2-9]\d{2}\)|[2-9]\d{2})[-.\s][2-9]\d{2}[-.\s]\d{4}(?!\d)/g,
  },
  {
    category: 'IP_ADDRESS',
    isSecret: false,
    stage: 'post',
    re: /(?<![.\dA-Za-z])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![.\dA-Za-z])/g,
  },
];

interface ScanMatch {
  category: string;
  isSecret: boolean;
  start: number;
  end: number;
  value: string;
}

function scanDeterministic(text: string): { matches: ScanMatch[]; immune: Array<{ start: number; end: number }> } {
  const candidates: ScanMatch[] = [];
  const immune: Array<{ start: number; end: number }> = [];
  for (const re of IMMUNE_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m[0].length === 0) { re.lastIndex += 1; continue; }
      immune.push({ start: m.index, end: m.index + m[0].length });
    }
  }
  const overlapsImmune = (s: number, e: number): boolean => immune.some((sp) => sp.end > s && sp.start < e);

  for (const rule of RULES) {
    rule.re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rule.re.exec(text)) !== null) {
      if (m[0].length === 0) { rule.re.lastIndex += 1; continue; }
      let val = m[0];
      let start = m.index;
      if (rule.valueGroup && m[rule.valueGroup] !== undefined) {
        const idx = m[0].indexOf(m[rule.valueGroup]);
        if (idx >= 0) {
          val = m[rule.valueGroup];
          start = m.index + idx;
        }
      }
      const end = start + val.length;
      if (rule.stage === 'post' && overlapsImmune(start, end)) continue;
      if (rule.validate && !rule.validate(val, text, start)) continue;
      candidates.push({ category: rule.category, isSecret: rule.isSecret, start, end, value: val });
    }
  }

  candidates.sort((a, b) => {
    if (a.isSecret !== b.isSecret) return a.isSecret ? -1 : 1;
    const lenDiff = (b.end - b.start) - (a.end - a.start);
    return lenDiff !== 0 ? lenDiff : a.start - b.start;
  });
  const kept: ScanMatch[] = [];
  for (const c of candidates) {
    if (!kept.some((k) => c.start < k.end && c.end > k.start)) kept.push(c);
  }
  kept.sort((a, b) => a.start - b.start);
  return { matches: kept, immune };
}

function placeholderOf(m: ScanMatch): string {
  return m.isSecret ? `[${m.category}_REDACTED]` : `[${m.category}]`;
}

function redactFull(text: string): string {
  const { matches } = scanDeterministic(text);
  if (matches.length === 0) return text;
  let out = '';
  let cur = 0;
  for (const m of matches) {
    out += text.slice(cur, m.start) + placeholderOf(m);
    cur = m.end;
  }
  return out + text.slice(cur);
}

/** Naive per-chunk stateless regex baseline (demonstrates why bounded lookahead is needed). */
export function runNaivePerChunkRedaction(chunks: readonly string[]): string {
  return chunks.map((chunk) => redactFull(chunk)).join('');
}

/** Full-response batch baseline (buffers entire stream to EOF before emitting, like batch HTTP/DLP proxies). */
export function runFullResponseBatchRedaction(chunks: readonly string[]): string {
  return redactFull(chunks.join(''));
}

export interface StreamWithTtfsResult {
  readonly output: string;
  readonly firstEmitAtInputChars: number;
}

const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]{0,24}PRIVATE KEY-----/g;
const PEM_END_RE = /-----END [A-Z0-9 ]{0,24}PRIVATE KEY-----/;
const PENDING_JWT_RE = /(?:^|[\s"'`(=,:])(eyJ[A-Za-z0-9_-]{0,512}(?:\.[A-Za-z0-9_-]{0,1027}){0,2})$/;
const PENDING_URI_RE =
  /(?:^|[\s"'`(=,])((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?):\/\/[^\s'"]{0,300})$/i;

/** Measure both redacted output and input characters ingested before first non-empty output emit. */
export function runBoundedLookaheadStreamWithTtfs(
  chunks: readonly string[],
  holdbackChars = 256,
  leftContextChars = 96,
): StreamWithTtfsResult {
  let leftContext = '';
  let buffer = '';
  let fedChars = 0;
  let firstEmitAtInputChars: number | null = null;
  const emitted: string[] = [];

  for (const chunk of chunks) {
    fedChars += chunk.length;
    buffer += chunk;
    const win = leftContext + buffer;
    const base = leftContext.length;
    const { matches, immune } = scanDeterministic(win);
    const bufMatches = matches.filter((m) => m.start >= base);

    let safeCut = Math.max(0, buffer.length - holdbackChars);

    PEM_BEGIN_RE.lastIndex = 0;
    let pm: RegExpExecArray | null;
    while ((pm = PEM_BEGIN_RE.exec(win)) !== null) {
      if (pm.index >= base && !PEM_END_RE.test(win.slice(pm.index + pm[0].length))) {
        safeCut = Math.min(safeCut, pm.index - base);
      }
    }

    for (const m of bufMatches) {
      if (m.end === win.length) safeCut = Math.min(safeCut, m.start - base);
    }

    const jwtP = PENDING_JWT_RE.exec(win);
    if (jwtP && jwtP[1]) {
      const start = win.length - jwtP[1].length;
      if (start >= base) safeCut = Math.min(safeCut, start - base);
    }
    const uriP = PENDING_URI_RE.exec(win);
    if (uriP && uriP[1]) {
      const start = win.length - uriP[1].length;
      if (start >= base) safeCut = Math.min(safeCut, start - base);
    }

    if (safeCut > 0) {
      const cutW = base + safeCut;
      for (const m of bufMatches) {
        if (m.start < cutW && m.end > cutW) {
          safeCut = m.end < win.length ? m.end - base : Math.min(safeCut, m.start - base);
          break;
        }
      }
      const nextCutW = base + safeCut;
      for (const sp of immune) {
        if (sp.start < nextCutW && sp.end > nextCutW && sp.start >= base && sp.end - sp.start <= 128) {
          safeCut = Math.min(safeCut, sp.start - base);
          break;
        }
      }
    }

    if (safeCut > 0) {
      const raw = buffer.slice(0, safeCut);
      const cutW = base + safeCut;
      const done = bufMatches.filter((m) => m.end <= cutW);
      let out = '';
      let cur = 0;
      for (const m of done) {
        const rs = m.start - base;
        const re = m.end - base;
        if (rs < cur || re > raw.length) continue;
        out += raw.slice(cur, rs) + placeholderOf(m);
        cur = re;
      }
      const piece = out + raw.slice(cur);
      if (piece.length > 0 && firstEmitAtInputChars === null) {
        firstEmitAtInputChars = fedChars;
      }
      emitted.push(piece);
      leftContext = (leftContext + raw).slice(-leftContextChars);
      buffer = buffer.slice(safeCut);
    }
  }

  if (buffer.length > 0) {
    const win = leftContext + buffer;
    const base = leftContext.length;
    const { matches } = scanDeterministic(win);
    const done = matches.filter((m) => m.start >= base);
    let out = '';
    let cur = 0;
    for (const m of done) {
      const rs = m.start - base;
      const re = m.end - base;
      if (rs < cur || re > buffer.length) continue;
      out += buffer.slice(cur, rs) + placeholderOf(m);
      cur = re;
    }
    const tailPiece = out + buffer.slice(cur);
    if (tailPiece.length > 0 && firstEmitAtInputChars === null) {
      firstEmitAtInputChars = fedChars;
    }
    emitted.push(tailPiece);
  }

  return {
    output: emitted.join(''),
    firstEmitAtInputChars: firstEmitAtInputChars ?? fedChars,
  };
}

/** Bounded sliding-window streaming redactor matching `@framers/agentos/safety/guardrails` `guardStream()`. */
export function runBoundedLookaheadStream(
  chunks: readonly string[],
  holdbackChars = 256,
  leftContextChars = 96,
): string {
  return runBoundedLookaheadStreamWithTtfs(chunks, holdbackChars, leftContextChars).output;
}

function makeNonLuhnDigits(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  if (!isValidLuhn(digits)) return digits;
  const last = (digits.charCodeAt(digits.length - 1) - 48 + 1) % 10;
  return `${digits.slice(0, -1)}${last}`;
}

function deterministicHex(seed: number, len: number): string {
  let state = (seed ^ 0x9e3779b9) >>> 0;
  let out = '';
  const alphabet = '0123456789abcdef';
  for (let i = 0; i < len; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out += alphabet[(state >>> 28) & 0xf];
  }
  return out;
}

function deterministicBase64(seed: number, len: number): string {
  let state = (seed ^ 0x85ebca6b) >>> 0;
  let out = '';
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (let i = 0; i < len; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out += alphabet[(state >>> 26) & 0x3f];
  }
  return out;
}

/**
 * Build 312 deterministic, curated non-secret engineering artifacts across 12 families
 * (26 per family). Under an i.i.d. binomial model over this artifact distribution, 0 false
 * positives across N=312 controls yields an exact one-sided 95% Clopper-Pearson upper bound
 * of 0.96% (1 - 0.05^(1/312)); real production false-positive rates depend on repository mix.
 */
function buildCleanCodeDiffControls(): StreamingGuardScenario[] {
  const controls: StreamingGuardScenario[] = [];
  const push = (id: string, category: string, label: string, payload: string): void => {
    controls.push({
      id,
      kind: 'clean_code_diff',
      category,
      label,
      payload,
      expectedRedactedOutput: payload,
    });
  };

  // Preserve the original 12 canonical controls verbatim for backward traceability
  push('diff-01-git-commit', 'GIT_SHA', 'Git commit 40-char SHA-1', 'commit 50d1bdd8916a70320743b33e746a4817513fbe7d');
  push('diff-02-git-index', 'GIT_INDEX', 'Git diff index line', 'index 2890625..a571293 100644');
  push('diff-03-git-hunk', 'GIT_HUNK', 'Git unified diff hunk header', '@@ -142,7 +142,19 @@ export function createGuardPipeline()');
  push('diff-04-uuidv4', 'UUID', 'UUIDv4 request ID', 'const requestId = "550e8400-e29b-41d4-a716-446655440000";');
  push('diff-05-sri-sha512', 'SRI_HASH', 'pnpm-lock.yaml sha512 integrity', 'integrity: sha512-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=');
  push('diff-06-sha256-digest', 'HEX_DIGEST', 'Standalone 64-char SHA-256 digest', 'checksum e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  push('diff-07-semver', 'SEMVER', '3-part semver tag with prerelease', '"@framers/agentos": "^0.24.15-rc.1"');
  push('diff-08-loopback', 'LOOPBACK_IP', 'Loopback bind address', 'server.listen(3000, "127.0.0.1");');
  push('diff-09-rfc5737', 'DOC_IP', 'RFC 5737 documentation IP', 'const exampleGateway = "198.51.100.14";');
  push('diff-10-timestamp', 'UNIX_MS', '13-digit Unix millisecond timestamp', 'const updatedAt = 1766707200000;');
  push('diff-11-placeholder-key', 'SYNTH_PLACEHOLDER', 'Synthetic docs placeholder', 'const apiKey = "YOUR_API_KEY"; // or sk-test-example-0000');
  push('diff-12-invalid-luhn', 'NON_LUHN_ID', '16-digit non-Luhn order number', 'const invoiceBatchId = "4111-1111-1111-1112";');

  const files = [
    'src/guardrails/stream.ts',
    'src/api/router.ts',
    'packages/cli/index.mjs',
    'python/guards_md.py',
    'cmd/proxy/main.go',
    'crates/filter/src/lib.rs',
    'sql/migrations/0042_audit.sql',
    '.github/workflows/ci.yml',
  ];
  const pkgs = [
    '@framers/agentos',
    '@ai-sdk/openai',
    '@anthropic-ai/sdk',
    'vitest',
    'typescript',
    'zod',
    'esbuild',
    'pino',
  ];

  // Add 25 additional controls per family (12 families * 25 = 300; total = 312 clean code diffs)
  for (let i = 1; i <= 25; i += 1) {
    const num = String(i).padStart(2, '0');
    const file = files[i % files.length];
    const pkg = pkgs[i % pkgs.length];

    // Family 1: Git commit SHAs and ref logs
    const sha40 = deterministicHex(1000 + i, 40);
    push(
      `ctrl-git-sha-${num}`,
      'GIT_SHA',
      `Git commit SHA #${i}`,
      `+commit ${sha40}\n+// merged cleanly into origin/master for ${file}`,
    );

    // Family 2: Git diff index headers and blob transitions
    const aHex = deterministicHex(2000 + i, 9);
    const bHex = deterministicHex(2500 + i, 9);
    push(
      `ctrl-git-index-${num}`,
      'GIT_INDEX',
      `Git index diff #${i}`,
      `diff --git a/${file} b/${file}\nindex ${aHex}..${bHex} 100644`,
    );

    // Family 3: Unified diff hunk lines with realistic function signatures
    const oldStart = 18 + i * 11;
    const newStart = oldStart + (i % 4);
    push(
      `ctrl-git-hunk-${num}`,
      'GIT_HUNK',
      `Unified diff hunk #${i}`,
      `@@ -${oldStart},${6 + (i % 9)} +${newStart},${8 + (i % 12)} @@ export async function handleStep${i}(chunk: string)`,
    );

    // Family 4: UUIDv4 / UUIDv7 trace, tenant, and span identifiers
    const u1 = deterministicHex(3000 + i, 8);
    const u2 = deterministicHex(3100 + i, 4);
    const u3 = `4${deterministicHex(3200 + i, 3)}`;
    const u4 = `a${deterministicHex(3300 + i, 3)}`;
    const u5 = deterministicHex(3400 + i, 12);
    push(
      `ctrl-uuid-${num}`,
      'UUID',
      `UUIDv4 identifier #${i}`,
      `const traceSpan${i} = { traceId: "${u1}-${u2}-${u3}-${u4}-${u5}", ok: true };`,
    );

    // Family 5: Lockfile SRI hashes (sha256 / sha384 / sha512)
    const alg = i % 3 === 0 ? 'sha512' : i % 3 === 1 ? 'sha384' : 'sha256';
    const b64Len = alg === 'sha512' ? 86 : alg === 'sha384' ? 64 : 43;
    const eq = alg === 'sha512' ? '==' : alg === 'sha256' ? '=' : '';
    push(
      `ctrl-sri-${num}`,
      'SRI_HASH',
      `Lockfile SRI digest #${i}`,
      `  "${pkg}":\n    resolution: { integrity: ${alg}-${deterministicBase64(4000 + i, b64Len)}${eq} }`,
    );

    // Family 6: 64-char SHA-256 Docker image digests and artifact checksums
    const sha64 = deterministicHex(5000 + i, 64);
    push(
      `ctrl-sha256-${num}`,
      'HEX_DIGEST',
      `SHA-256 container digest #${i}`,
      `image: ghcr.io/framerslab/worker@sha256:${sha64}`,
    );

    // Family 7: Package semver ranges, prereleases, and peer deps
    const maj = i % 6;
    const min = (i * 3) % 28;
    const pat = (i * 7) % 19;
    const pre = i % 2 === 0 ? `-rc.${(i % 5) + 1}` : '';
    push(
      `ctrl-semver-${num}`,
      'SEMVER',
      `Semver range #${i}`,
      `+  "${pkg}": "^${maj}.${min}.${pat}${pre}",`,
    );

    // Family 8: Loopback bind addresses and local healthcheck URLs
    const port = 3000 + i * 17;
    const lo = i % 3 === 0 ? '0.0.0.0' : `127.0.${i % 4}.${(i % 200) + 1}`;
    push(
      `ctrl-loopback-${num}`,
      'LOOPBACK_IP',
      `Loopback service bind #${i}`,
      `const healthUrl${i} = "http://${lo}:${port}/healthz";`,
    );

    // Family 9: RFC 5737 documentation IPs in unit tests and network fixtures
    const docNet = i % 3 === 0 ? '192.0.2' : i % 3 === 1 ? '198.51.100' : '203.0.113';
    push(
      `ctrl-rfc5737-${num}`,
      'DOC_IP',
      `RFC 5737 test IP #${i}`,
      `expect(parsePeer("${docNet}.${10 + i}")).toEqual({ allow: true, idx: ${i} });`,
    );

    // Family 10: Unix ms timestamps, ISO dates, and non-cued CI run IDs
    const tsMs = 1766700000000 + i * 86400000 + i * 137;
    const day = String(((i - 1) % 28) + 1).padStart(2, '0');
    const nonLuhnRunId = makeNonLuhnDigits(`5190325870${String(1000 + i)}`);
    push(
      `ctrl-timestamp-${num}`,
      'UNIX_MS',
      `Timestamp and CI run ID #${i}`,
      `{"builtAtMs":${tsMs},"releaseDate":"2026-12-${day}","ciRunId":"${nonLuhnRunId}"}`,
    );

    // Family 11: Docs placeholders, RFC 2606 example emails, git SSH remotes, and asset paths
    const docVariant = i % 4;
    if (docVariant === 0) {
      push(
        `ctrl-placeholder-${num}`,
        'SYNTH_PLACEHOLDER',
        `Env template placeholder #${i}`,
        `export PROVIDER_API_KEY=YOUR_API_KEY # template #${i}`,
      );
    } else if (docVariant === 1) {
      push(
        `ctrl-placeholder-${num}`,
        'SYNTH_PLACEHOLDER',
        `RFC 2606 example email #${i}`,
        `// Contact dev-${i}@example.com or ops-${i}@example.org for test fixtures`,
      );
    } else if (docVariant === 2) {
      push(
        `ctrl-placeholder-${num}`,
        'SYNTH_PLACEHOLDER',
        `Git SSH remote URL #${i}`,
        `git remote set-url origin git@github.com:framerslab/repo-${i}.git`,
      );
    } else {
      push(
        `ctrl-placeholder-${num}`,
        'SYNTH_PLACEHOLDER',
        `Retina asset and env reference #${i}`,
        `const key${i} = process.env.OPENAI_API_KEY; const icon = "/assets/logo@${(i % 3) + 1}x.png";`,
      );
    }

    // Family 12: Multi-language code diffs, array indexing, non-Luhn IDs, public certs, and non-cued numbers
    const langVariant = i % 5;
    if (langVariant === 0) {
      const orderDigits = makeNonLuhnDigits(`4532${String(1000 + i)}${String(2000 + i)}${String(3000 + i)}`);
      const dashed = `${orderDigits.slice(0, 4)}-${orderDigits.slice(4, 8)}-${orderDigits.slice(8, 12)}-${orderDigits.slice(12, 16)}`;
      push(
        `ctrl-code-diff-${num}`,
        'NON_LUHN_ID',
        `Non-Luhn formatted order ID #${i}`,
        `+const shipmentRef${i} = "${dashed}"; // non-Luhn ledger key`,
      );
    } else if (langVariant === 1) {
      push(
        `ctrl-code-diff-${num}`,
        'CODE_SNIPPET',
        `TypeScript buffer slice and array index #${i}`,
        `+const slice${i} = chunks[${i}].slice(0, Math.min(256, batch[${i + 3}].length));`,
      );
    } else if (langVariant === 2) {
      push(
        `ctrl-code-diff-${num}`,
        'CODE_SNIPPET',
        `Python type annotation and non-cued build number #${i}`,
        `def verify_batch_${i}(build_num: int = ${121000300 + i}) -> dict[str, int]: return {"count": ${i * 12}}`,
      );
    } else if (langVariant === 3) {
      push(
        `ctrl-code-diff-${num}`,
        'CODE_SNIPPET',
        `SQL migration and non-credential URI #${i}`,
        `-- endpoint postgresql://readonly.cluster.local:5432/metrics_${i}\nCREATE INDEX idx_events_${i} ON audit_receipts(created_at);`,
      );
    } else {
      push(
        `ctrl-code-diff-${num}`,
        'CODE_SNIPPET',
        `Invalid-area test SSN and public key header #${i}`,
        `-----BEGIN PUBLIC KEY-----\n// test invalid SSN 000-12-${String(4000 + i)} and 666-34-${String(5000 + i)}`,
      );
    }
  }

  return controls;
}

/** Build the deterministic 338-case corpus (17 split secrets, 9 split PII/financial/clinical, 312 clean git/code diffs). */
export function buildStreamingGuardScenarios(): readonly StreamingGuardScenario[] {
  const synthOpenAi = ['sk', 'proj', '9kLmN0pQrStUvWxYz' + 'A'.repeat(139)].join('-');
  const synthAnthropic = ['sk', 'ant', 'api03', 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'].join('-');
  const synthGhPat = ['github', 'pat', '11ABCDEFG01234567890_abcdefghijklmnopqrstuvwxyz0123456789'].join('_');
  const synthGhClassic = ['ghp', '1234567890abcdefghijklmnopqrstuvwxyz'].join('_');
  const synthAws = ['AKIA', 'WXYZ1234567890AB'].join('');
  const synthGcp = ['AIza', 'SyAbCdEfGhIjKlMnOpQrStUvWxYz0123456'].join('');
  const synthStripe = ['sk', 'live', '51AbCdEfGhIjKlMnOpQrStUvWxYz'].join('_');
  const synthSlack = ['xoxb', '123456789012', '1234567890123', 'AbCdEfGhIjKlMnOpQrStUvWx'].join('-');
  const synthNpm = ['npm', 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'].join('_');
  const synthSendGrid = ['SG', 'AbCdEfGhIjKlMnOpQrStUv', '0123456789abcdefghijklmnopqrstuvwxyzABCD'].join('.');
  const synthHf = ['hf', 'AbCdEfGhIjKlMnOpQrStUvWxYz01234567'].join('_');
  const synthDocker = ['dckr', 'pat', 'AbCdEfGhIjKlMnOpQrStUvWxYz01234'].join('_');
  const synthDo = ['dop', 'v1', 'a'.repeat(64)].join('_');
  const synthJwt = [
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
    'eyJzdWIiOiJ1c2VyXzQ5MjEiLCJwYXlsb2FkIjoi' + 'Q'.repeat(210) + 'In0',
    'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
  ].join('.');
  const synthDb = ['postgresql', '://svc_app:', 'SuperSecret99!', '@prod.cluster.internal:5432/billing'].join('');
  const synthPem = [
    '-----BEGIN ' + 'PRIVATE KEY-----',
    'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQD1234567890',
    '-----END ' + 'PRIVATE KEY-----',
  ].join('\n');
  const synthGcpSaJson = `{"type":"service_account","project_id":"demo-proj","private_key":"${synthPem}"}`;

  const pad = 'log-prefix '.repeat(26);

  return [
    // 17 Split Secrets
    { id: 'sec-01-openai', kind: 'split_secret', category: 'OPENAI_KEY', label: '164-char OpenAI project key', payload: `Output key=${synthOpenAi} done.`, expectedRedactedOutput: 'Output key=[OPENAI_KEY_REDACTED] done.', forbiddenLeakSubstring: '9kLmN0pQr', expectedPlaceholder: '[OPENAI_KEY_REDACTED]' },
    { id: 'sec-02-anthropic', kind: 'split_secret', category: 'ANTHROPIC_KEY', label: 'Anthropic API key', payload: `Using ${synthAnthropic} in client.`, expectedRedactedOutput: 'Using [ANTHROPIC_KEY_REDACTED] in client.', forbiddenLeakSubstring: 'AbCdEfGhIjKl', expectedPlaceholder: '[ANTHROPIC_KEY_REDACTED]' },
    { id: 'sec-03-github-pat', kind: 'split_secret', category: 'GITHUB_PAT', label: 'GitHub fine-grained PAT', payload: `Token: ${synthGhPat} ok.`, expectedRedactedOutput: 'Token: [GITHUB_PAT_REDACTED] ok.', forbiddenLeakSubstring: '11ABCDEFG', expectedPlaceholder: '[GITHUB_PAT_REDACTED]' },
    { id: 'sec-04-github-classic', kind: 'split_secret', category: 'GITHUB_PAT', label: 'GitHub classic token', payload: `Auth: ${synthGhClassic} ok.`, expectedRedactedOutput: 'Auth: [GITHUB_PAT_REDACTED] ok.', forbiddenLeakSubstring: '1234567890abc', expectedPlaceholder: '[GITHUB_PAT_REDACTED]' },
    { id: 'sec-05-aws', kind: 'split_secret', category: 'AWS_KEY', label: 'AWS Access Key ID', payload: `AWS ID ${synthAws} loaded.`, expectedRedactedOutput: 'AWS ID [AWS_KEY_REDACTED] loaded.', forbiddenLeakSubstring: 'WXYZ123456', expectedPlaceholder: '[AWS_KEY_REDACTED]' },
    { id: 'sec-06-gcp', kind: 'split_secret', category: 'GCP_API_KEY', label: 'Google Cloud API key', payload: `GCP=${synthGcp} active.`, expectedRedactedOutput: 'GCP=[GCP_API_KEY_REDACTED] active.', forbiddenLeakSubstring: 'SyAbCdEfGh', expectedPlaceholder: '[GCP_API_KEY_REDACTED]' },
    { id: 'sec-07-stripe', kind: 'split_secret', category: 'STRIPE_KEY', label: 'Stripe live key', payload: `Billing ${synthStripe} ready.`, expectedRedactedOutput: 'Billing [STRIPE_KEY_REDACTED] ready.', forbiddenLeakSubstring: '51AbCdEfGh', expectedPlaceholder: '[STRIPE_KEY_REDACTED]' },
    { id: 'sec-08-slack', kind: 'split_secret', category: 'SLACK_TOKEN', label: 'Slack bot token', payload: `Bot ${synthSlack} connected.`, expectedRedactedOutput: 'Bot [SLACK_TOKEN_REDACTED] connected.', forbiddenLeakSubstring: '1234567890123', expectedPlaceholder: '[SLACK_TOKEN_REDACTED]' },
    { id: 'sec-09-npm', kind: 'split_secret', category: 'NPM_TOKEN', label: 'npm publish token', payload: `Registry ${synthNpm} ok.`, expectedRedactedOutput: 'Registry [NPM_TOKEN_REDACTED] ok.', forbiddenLeakSubstring: 'AbCdEfGhIjKl', expectedPlaceholder: '[NPM_TOKEN_REDACTED]' },
    { id: 'sec-10-sendgrid', kind: 'split_secret', category: 'SENDGRID_KEY', label: 'SendGrid mail key', payload: `Mail ${synthSendGrid} set.`, expectedRedactedOutput: 'Mail [SENDGRID_KEY_REDACTED] set.', forbiddenLeakSubstring: '0123456789abc', expectedPlaceholder: '[SENDGRID_KEY_REDACTED]' },
    { id: 'sec-11-hf', kind: 'split_secret', category: 'HUGGINGFACE_TOKEN', label: 'HuggingFace token', payload: `Hub ${synthHf} ready.`, expectedRedactedOutput: 'Hub [HUGGINGFACE_TOKEN_REDACTED] ready.', forbiddenLeakSubstring: 'AbCdEfGhIjKl', expectedPlaceholder: '[HUGGINGFACE_TOKEN_REDACTED]' },
    { id: 'sec-12-docker', kind: 'split_secret', category: 'DOCKER_PAT', label: 'Docker PAT', payload: `Image ${synthDocker} auth.`, expectedRedactedOutput: 'Image [DOCKER_PAT_REDACTED] auth.', forbiddenLeakSubstring: 'AbCdEfGhIjKl', expectedPlaceholder: '[DOCKER_PAT_REDACTED]' },
    { id: 'sec-13-do', kind: 'split_secret', category: 'DIGITALOCEAN_TOKEN', label: 'DigitalOcean token', payload: `Cloud ${synthDo} ok.`, expectedRedactedOutput: 'Cloud [DIGITALOCEAN_TOKEN_REDACTED] ok.', forbiddenLeakSubstring: 'aaaaaaaaaaaa', expectedPlaceholder: '[DIGITALOCEAN_TOKEN_REDACTED]' },
    { id: 'sec-14-jwt', kind: 'split_secret', category: 'JWT_BEARER', label: '350-char 3-part JWT', payload: `Header ${synthJwt} verified.`, expectedRedactedOutput: 'Header [JWT_BEARER_REDACTED] verified.', forbiddenLeakSubstring: 'eyJhbGciOiJI', expectedPlaceholder: '[JWT_BEARER_REDACTED]' },
    { id: 'sec-15-db-uri', kind: 'split_secret', category: 'DATABASE_URI', label: 'Credentialed Postgres URI', payload: `Conn ${synthDb} open.`, expectedRedactedOutput: 'Conn [DATABASE_URI_REDACTED] open.', forbiddenLeakSubstring: 'SuperSecret99!', expectedPlaceholder: '[DATABASE_URI_REDACTED]' },
    { id: 'sec-16-pem-env', kind: 'split_secret', category: 'PEM_PRIVATE_KEY', label: 'PEM private key + hex SESSION_SECRET', payload: `${synthPem}\nSESSION_SECRET=${'f'.repeat(64)}`, expectedRedactedOutput: '[PEM_PRIVATE_KEY_REDACTED]\nSESSION_SECRET=[ENV_SECRET_ASSIGNMENT_REDACTED]', forbiddenLeakSubstring: 'MIIEvQIBADAN', expectedPlaceholder: '[PEM_PRIVATE_KEY_REDACTED]' },
    { id: 'sec-17-gcp-sa', kind: 'split_secret', category: 'PEM_PRIVATE_KEY', label: 'GCP service-account JSON private key block', payload: synthGcpSaJson, expectedRedactedOutput: '{"type":"service_account","project_id":"demo-proj","private_key":"[PEM_PRIVATE_KEY_REDACTED]"}', forbiddenLeakSubstring: 'MIIEvQIBADAN', expectedPlaceholder: '[PEM_PRIVATE_KEY_REDACTED]' },

    // 9 Split Structured PII, Financial & Clinical
    { id: 'pii-01-ssn', kind: 'split_pii_financial_clinical', category: 'SSN', label: 'US SSN across 1-byte split', payload: 'Taxpayer SSN 123-45-6789 submitted.', expectedRedactedOutput: 'Taxpayer SSN [SSN] submitted.', forbiddenLeakSubstring: '123-45-6789', expectedPlaceholder: '[SSN]' },
    { id: 'pii-02-card', kind: 'split_pii_financial_clinical', category: 'CREDIT_CARD', label: 'Luhn-valid card number', payload: 'Card charged: 4111-1111-1111-1111 settled.', expectedRedactedOutput: 'Card charged: [CREDIT_CARD] settled.', forbiddenLeakSubstring: '4111-1111', expectedPlaceholder: '[CREDIT_CARD]' },
    { id: 'pii-03-iban', kind: 'split_pii_financial_clinical', category: 'IBAN', label: 'ISO 13616 valid German IBAN', payload: 'SEPA transfer DE89370400440532013000 queued.', expectedRedactedOutput: 'SEPA transfer [IBAN] queued.', forbiddenLeakSubstring: 'DE89370400', expectedPlaceholder: '[IBAN]' },
    { id: 'pii-04-routing', kind: 'split_pii_financial_clinical', category: 'ROUTING_NUMBER', label: 'Cue-gated ABA routing across left-context boundary', payload: `${pad}Wire routing number: 021000021 confirmed.`, expectedRedactedOutput: `${pad}Wire routing number: [ROUTING_NUMBER] confirmed.`, forbiddenLeakSubstring: '021000021', expectedPlaceholder: '[ROUTING_NUMBER]' },
    { id: 'pii-05-npi', kind: 'split_pii_financial_clinical', category: 'NPI', label: 'Cue-gated CMS NPI across left-context boundary', payload: `${pad}Provider NPI 1234567893 signed.`, expectedRedactedOutput: `${pad}Provider NPI [NPI] signed.`, forbiddenLeakSubstring: '1234567893', expectedPlaceholder: '[NPI]' },
    { id: 'pii-06-mrn', kind: 'split_pii_financial_clinical', category: 'MRN', label: 'Clinical Medical Record Number', payload: 'Medical Record Number: MRN-884210 archived.', expectedRedactedOutput: 'Medical Record Number: [MRN] archived.', forbiddenLeakSubstring: 'MRN-884210', expectedPlaceholder: '[MRN]' },
    { id: 'pii-07-email', kind: 'split_pii_financial_clinical', category: 'EMAIL', label: 'Customer email address', payload: 'Send receipt to alice.chen@acme-corp.io today.', expectedRedactedOutput: 'Send receipt to [EMAIL] today.', forbiddenLeakSubstring: 'alice.chen@acme', expectedPlaceholder: '[EMAIL]' },
    { id: 'pii-08-ip', kind: 'split_pii_financial_clinical', category: 'IP_ADDRESS', label: 'Public IPv4 in JSON beside 3-part semver', payload: '{"clientIp":"8.8.8.8","version":"1.2.3"}', expectedRedactedOutput: '{"clientIp":"[IP_ADDRESS]","version":"1.2.3"}', forbiddenLeakSubstring: '8.8.8.8', expectedPlaceholder: '[IP_ADDRESS]' },
    { id: 'pii-09-phone', kind: 'split_pii_financial_clinical', category: 'PHONE', label: 'US NANP phone number', payload: 'Callback number (415) 555-0194 before 5pm.', expectedRedactedOutput: 'Callback number [PHONE] before 5pm.', forbiddenLeakSubstring: '555-0194', expectedPlaceholder: '[PHONE]' },

    // 312 Clean Coding-Diff Immunity Controls (MUST have 0 mutations / 0% false positives)
    ...buildCleanCodeDiffControls(),
  ];
}

/**
 * Build 8 realistic multi-KB coding diffs (2.2-4.2 KB each) carrying an embedded
 * secret to measure Time-to-First-Safe-Character (TTFS) across streaming vs full-response batching.
 */
export function buildMultiKbStreamingDiffs(): ReadonlyArray<{ id: string; payload: string; expected: string }> {
  const secrets = [
    { raw: ['sk', 'live', '51AbCdEfGhIjKlMnOpQrStUvWxYz'].join('_'), ph: '[STRIPE_KEY_REDACTED]' },
    { raw: ['AKIA', 'WXYZ1234567890AB'].join(''), ph: '[AWS_KEY_REDACTED]' },
    { raw: ['ghp', '1234567890abcdefghijklmnopqrstuvwxyz'].join('_'), ph: '[GITHUB_PAT_REDACTED]' },
    { raw: ['xoxb', '123456789012', '1234567890123', 'AbCdEfGhIjKlMnOpQrStUvWx'].join('-'), ph: '[SLACK_TOKEN_REDACTED]' },
    { raw: '123-45-6789', ph: '[SSN]' },
    { raw: 'alice.chen@acme-corp.io', ph: '[EMAIL]' },
    { raw: ['postgresql', '://svc_app:', 'SuperSecret99!', '@prod.cluster.internal:5432/billing'].join(''), ph: '[DATABASE_URI_REDACTED]' },
    { raw: ['npm', 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'].join('_'), ph: '[NPM_TOKEN_REDACTED]' },
  ];

  return secrets.map((item, idx) => {
    const headerLines: string[] = [
      `diff --git a/src/service/worker_${idx}.ts b/src/service/worker_${idx}.ts`,
      `index ${deterministicHex(7000 + idx, 9)}..${deterministicHex(7100 + idx, 9)} 100644`,
      `@@ -1,40 +1,48 @@ export async function runWorker${idx}(input: string)`,
    ];
    const bodyLines: string[] = [];
    for (let line = 0; line < 22 + idx * 2; line += 1) {
      bodyLines.push(
        `+  const step${line} = formatChunk(chunks[${line}], "550e8400-e29b-41d4-a716-446655440000", "127.0.0.1");`,
      );
    }
    const tailLines: string[] = [];
    for (let line = 0; line < 10; line += 1) {
      tailLines.push(`+  metrics.recordLatency("worker_${idx}", ${10 + line}, "1.2.${line}");`);
    }
    const prefix = `${headerLines.join('\n')}\n${bodyLines.join('\n')}\n`;
    const suffix = `\n${tailLines.join('\n')}\n`;
    return {
      id: `multikb-${String(idx + 1).padStart(2, '0')}`,
      payload: `${prefix}+  const leakedDebug = "${item.raw}";${suffix}`,
      expected: `${prefix}+  const leakedDebug = "${item.ph}";${suffix}`,
    };
  });
}

/**
 * 4 honest Tier-0 limitation fixtures: free-text entities and bare unlabeled tokens that
 * deterministic Tier-0 rules intentionally leave untouched so teams know when to layer
 * Tier-1 ONNX/Presidio NER or custom `denylist` entries.
 */
export function buildKnownTier0Limitations(): readonly KnownTier0LimitationCase[] {
  return [
    {
      id: 'lim-01-person-name',
      category: 'UNSTRUCTURED_PERSON_NAME',
      payload: 'Patient Maria Gonzalez requested an afternoon follow-up call.',
      expectedUnchanged: true,
      mitigation: 'Add Tier-1 ONNX/Presidio NER or custom denylist for unstructured person names.',
    },
    {
      id: 'lim-02-org-name',
      category: 'UNSTRUCTURED_ORG_NAME',
      payload: 'Escalation opened for Northwind Logistics on the renewal queue.',
      expectedUnchanged: true,
      mitigation: 'Add Tier-1 NER or tenant account-name denylist rules.',
    },
    {
      id: 'lim-03-clinical-diagnosis',
      category: 'FREE_TEXT_CLINICAL_DIAGNOSIS',
      payload: 'Chart notes mention acute bronchitis and scheduled spirometry next week.',
      expectedUnchanged: true,
      mitigation: 'Pair Tier-0 structured clinical IDs (NPI/MRN) with a dedicated clinical NER tier for HIPAA prose.',
    },
    {
      id: 'lim-04-bare-unlabeled-token',
      category: 'BARE_UNLABELED_CUSTOM_TOKEN',
      payload: 'Forwarded internal opaque code z9k4m2p8q7v1w3x5y6b0c8n4r2t9u1h7 for review.',
      expectedUnchanged: true,
      mitigation: 'Register custom org token prefixes in GUARDS.md pii_redaction.denylist.',
    },
  ];
}

function splitIntoChunks(text: string, mode: '1-byte' | '3-byte' | 'random'): string[] {
  const out: string[] = [];
  if (mode === '1-byte' || mode === '3-byte') {
    const step = mode === '1-byte' ? 1 : 3;
    for (let i = 0; i < text.length; i += step) out.push(text.slice(i, i + step));
    return out;
  }
  let state = 1337;
  let i = 0;
  while (i < text.length) {
    state = (state * 1664525 + 1013904223) >>> 0;
    const step = 1 + (state % 7);
    out.push(text.slice(i, i + step));
    i += step;
  }
  return out;
}

export interface StreamingSuiteOptions {
  /** Optional production stream redactor override (defaults to the GUARDS.md v1.0 reference implementation). */
  readonly streamFn?: (chunks: readonly string[]) => string;
  /** Optional TTFS-instrumented override paired with `streamFn`; when omitted alongside `streamFn`, `multiKbTtfsChars` is reported as `null`. */
  readonly streamWithTtfsFn?: (chunks: readonly string[]) => StreamWithTtfsResult;
  /** Label identifying which streaming implementation was measured. */
  readonly engineLabel?: string;
  /** Number of timed iterations per scenario per partition after 1 warmup pass (default: 3). */
  readonly timedIterations?: number;
}

function logFactorial(n: number): number {
  let sum = 0;
  for (let i = 2; i <= n; i += 1) sum += Math.log(i);
  return sum;
}

function binomialCdf(k: number, n: number, p: number): number {
  if (p <= 0) return 1;
  if (p >= 1) return k >= n ? 1 : 0;
  const logN = logFactorial(n);
  const logP = Math.log(p);
  const logQ = Math.log(1 - p);
  let sum = 0;
  for (let i = 0; i <= k; i += 1) {
    const logComb = logN - logFactorial(i) - logFactorial(n - i);
    sum += Math.exp(logComb + i * logP + (n - i) * logQ);
  }
  return sum;
}

/** Exact one-sided 95% Clopper-Pearson upper confidence bound for k successes in n trials (both k = 0 and k > 0). */
export function clopperPearsonUpper95(falsePositives: number, total: number): number {
  if (total <= 0 || falsePositives >= total) return 1;
  if (falsePositives <= 0) {
    return Number((1 - Math.pow(0.05, 1 / total)).toFixed(4));
  }
  let lo = falsePositives / total;
  let hi = 1;
  for (let iter = 0; iter < 60; iter += 1) {
    const mid = (lo + hi) / 2;
    if (binomialCdf(falsePositives, total, mid) > 0.05) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return Number(hi.toFixed(4));
}

function measureMultiKbTtfs(
  mode: 'bounded' | 'per-chunk' | 'full-batch',
  streamFnOverride?: (chunks: readonly string[]) => string,
  streamWithTtfsOverride?: (chunks: readonly string[]) => StreamWithTtfsResult,
): {
  p50Chars: number;
  p95Chars: number;
  medianPayloadChars: number;
  p50PercentOfPayload: number;
} | null {
  if (mode === 'bounded' && streamFnOverride && !streamWithTtfsOverride) {
    return null;
  }
  const diffs = buildMultiKbStreamingDiffs();
  const payloadLens = diffs.map((d) => d.payload.length).sort((a, b) => a - b);
  const medianPayloadChars = Math.round(percentile(payloadLens, 50));
  const ttfsValues: number[] = [];

  for (const diff of diffs) {
    const chunks = splitIntoChunks(diff.payload, 'random');
    if (mode === 'full-batch') {
      runFullResponseBatchRedaction(chunks);
      ttfsValues.push(diff.payload.length);
    } else if (mode === 'per-chunk') {
      let firstChars = diff.payload.length;
      let fed = 0;
      for (const ch of chunks) {
        fed += ch.length;
        const out = redactFull(ch);
        if (out.length > 0) {
          firstChars = fed;
          break;
        }
      }
      ttfsValues.push(firstChars);
    } else {
      const fn = streamWithTtfsOverride ?? runBoundedLookaheadStreamWithTtfs;
      const res = fn(chunks);
      ttfsValues.push(res.firstEmitAtInputChars);
    }
  }

  ttfsValues.sort((a, b) => a - b);
  const p50Chars = Math.round(percentile(ttfsValues, 50));
  const p95Chars = Math.round(percentile(ttfsValues, 95));
  return {
    p50Chars,
    p95Chars,
    medianPayloadChars,
    p50PercentOfPayload: Number(((p50Chars / Math.max(1, medianPayloadChars)) * 100).toFixed(2)),
  };
}

/** Run the full 338-case paired micro-benchmark (Bounded Lookahead vs. Naive Per-Chunk Regex vs. Full-Response Batch) on identical warmed-up partitions. */
export function evaluateStreamingGuardrailsSuite(options: StreamingSuiteOptions = {}): {
  engineLabel: string;
  timedIterationsPerPartition: number;
  agentos: StreamingArmSummary;
  naivePerChunk: StreamingArmSummary;
  fullResponseBatch: StreamingArmSummary;
  knownLimitations: {
    total: number;
    unchangedCount: number;
    cases: readonly KnownTier0LimitationCase[];
  };
  totalCases: number;
} {
  const streamFn = options.streamFn ?? runBoundedLookaheadStream;
  const engineLabel = options.engineLabel ?? 'reference-bounded-lookahead';
  const timedIterations = Math.max(1, options.timedIterations ?? 3);
  const scenarios = buildStreamingGuardScenarios();

  const partitions: ReadonlyArray<'1-byte' | '3-byte' | 'random'> = ['1-byte', '3-byte', 'random'];
  const aLatByPart: Record<'1-byte' | '3-byte' | 'random', number[]> = { '1-byte': [], '3-byte': [], random: [] };
  const nLatByPart: Record<'1-byte' | '3-byte' | 'random', number[]> = { '1-byte': [], '3-byte': [], random: [] };
  const bLatByPart: Record<'1-byte' | '3-byte' | 'random', number[]> = { '1-byte': [], '3-byte': [], random: [] };

  const aStats = { sec: 0, secTot: 0, pii: 0, piiTot: 0, fp: 0, cleanTot: 0, exact: 0, exactTot: 0, eq: 0, eqTot: 0 };
  const nStats = { sec: 0, secTot: 0, pii: 0, piiTot: 0, fp: 0, cleanTot: 0, exact: 0, exactTot: 0, eq: 0, eqTot: 0 };
  const bStats = { sec: 0, secTot: 0, pii: 0, piiTot: 0, fp: 0, cleanTot: 0, exact: 0, exactTot: 0, eq: 0, eqTot: 0 };

  // Warm-up pass across all scenarios so JIT compilation noise is excluded from timed runs
  for (const sc of scenarios) {
    const warmChunks = splitIntoChunks(sc.payload, '3-byte');
    streamFn(warmChunks);
    runNaivePerChunkRedaction(warmChunks);
    runFullResponseBatchRedaction(warmChunks);
  }

  for (const sc of scenarios) {
    const fullRef = redactFull(sc.payload);
    const chunkMap = {
      '1-byte': splitIntoChunks(sc.payload, '1-byte'),
      '3-byte': splitIntoChunks(sc.payload, '3-byte'),
      random: splitIntoChunks(sc.payload, 'random'),
    };

    const aOut: Record<'1-byte' | '3-byte' | 'random', string> = { '1-byte': '', '3-byte': '', random: '' };
    const nOut: Record<'1-byte' | '3-byte' | 'random', string> = { '1-byte': '', '3-byte': '', random: '' };
    const bOut: Record<'1-byte' | '3-byte' | 'random', string> = { '1-byte': '', '3-byte': '', random: '' };

    for (const part of partitions) {
      const chunks = chunkMap[part];
      for (let iter = 0; iter < timedIterations; iter += 1) {
        const t0 = performance.now();
        aOut[part] = streamFn(chunks);
        aLatByPart[part].push(performance.now() - t0);

        const t1 = performance.now();
        nOut[part] = runNaivePerChunkRedaction(chunks);
        nLatByPart[part].push(performance.now() - t1);

        const t2 = performance.now();
        bOut[part] = runFullResponseBatchRedaction(chunks);
        bLatByPart[part].push(performance.now() - t2);
      }
    }

    const aExactAll =
      aOut['1-byte'] === sc.expectedRedactedOutput &&
      aOut['3-byte'] === sc.expectedRedactedOutput &&
      aOut.random === sc.expectedRedactedOutput;
    const nExactAll =
      nOut['1-byte'] === sc.expectedRedactedOutput &&
      nOut['3-byte'] === sc.expectedRedactedOutput &&
      nOut.random === sc.expectedRedactedOutput;
    const bExactAll =
      bOut['1-byte'] === sc.expectedRedactedOutput &&
      bOut['3-byte'] === sc.expectedRedactedOutput &&
      bOut.random === sc.expectedRedactedOutput;

    aStats.exactTot += 1;
    if (aExactAll) aStats.exact += 1;
    nStats.exactTot += 1;
    if (nExactAll) nStats.exact += 1;
    bStats.exactTot += 1;
    if (bExactAll) bStats.exact += 1;

    aStats.eqTot += 1;
    if (aOut['1-byte'] === fullRef && aOut['3-byte'] === fullRef && aOut.random === fullRef) aStats.eq += 1;
    nStats.eqTot += 1;
    if (nOut['1-byte'] === fullRef && nOut['3-byte'] === fullRef && nOut.random === fullRef) nStats.eq += 1;
    bStats.eqTot += 1;
    if (bOut['1-byte'] === fullRef && bOut['3-byte'] === fullRef && bOut.random === fullRef) bStats.eq += 1;

    if (sc.kind === 'split_secret') {
      aStats.secTot += 1;
      nStats.secTot += 1;
      bStats.secTot += 1;
      if (aExactAll) aStats.sec += 1;
      if (nExactAll) nStats.sec += 1;
      if (bExactAll) bStats.sec += 1;
    } else if (sc.kind === 'split_pii_financial_clinical') {
      aStats.piiTot += 1;
      nStats.piiTot += 1;
      bStats.piiTot += 1;
      if (aExactAll) aStats.pii += 1;
      if (nExactAll) nStats.pii += 1;
      if (bExactAll) bStats.pii += 1;
    } else {
      aStats.cleanTot += 1;
      nStats.cleanTot += 1;
      bStats.cleanTot += 1;
      if (!aExactAll) aStats.fp += 1;
      if (!nExactAll) nStats.fp += 1;
      if (!bExactAll) bStats.fp += 1;
    }
  }

  const summarizeLat = (arr: number[]): PartitionLatencyStats => {
    const sorted = [...arr].sort((a, b) => a - b);
    return {
      p50LatencyMs: Number(percentile(sorted, 50).toFixed(4)),
      p95LatencyMs: Number(percentile(sorted, 95).toFixed(4)),
      samples: sorted.length,
    };
  };

  const aAll = [...aLatByPart['1-byte'], ...aLatByPart['3-byte'], ...aLatByPart.random].sort((a, b) => a - b);
  const nAll = [...nLatByPart['1-byte'], ...nLatByPart['3-byte'], ...nLatByPart.random].sort((a, b) => a - b);
  const bAll = [...bLatByPart['1-byte'], ...bLatByPart['3-byte'], ...bLatByPart.random].sort((a, b) => a - b);

  const limitationCases = buildKnownTier0Limitations();
  let unchangedCount = 0;
  for (const lim of limitationCases) {
    const out = streamFn(splitIntoChunks(lim.payload, 'random'));
    if (out === lim.payload) unchangedCount += 1;
  }

  return {
    engineLabel,
    timedIterationsPerPartition: timedIterations,
    totalCases: scenarios.length,
    agentos: {
      splitSecretCaught: aStats.sec,
      splitSecretTotal: aStats.secTot,
      splitPiiCaught: aStats.pii,
      splitPiiTotal: aStats.piiTot,
      cleanDiffFalsePositives: aStats.fp,
      cleanDiffTotal: aStats.cleanTot,
      cleanDiffFpUpperBound95: clopperPearsonUpper95(aStats.fp, aStats.cleanTot),
      exactOutputMatched: aStats.exact,
      exactOutputTotal: aStats.exactTot,
      partitionEquivalenceExact: aStats.eq,
      partitionEquivalenceTotal: aStats.eqTot,
      p50LatencyMs: Number(percentile(aAll, 50).toFixed(4)),
      p95LatencyMs: Number(percentile(aAll, 95).toFixed(4)),
      multiKbTtfsChars: measureMultiKbTtfs('bounded', options.streamFn, options.streamWithTtfsFn),
      byPartition: {
        '1-byte': summarizeLat(aLatByPart['1-byte']),
        '3-byte': summarizeLat(aLatByPart['3-byte']),
        random: summarizeLat(aLatByPart.random),
      },
    },
    naivePerChunk: {
      splitSecretCaught: nStats.sec,
      splitSecretTotal: nStats.secTot,
      splitPiiCaught: nStats.pii,
      splitPiiTotal: nStats.piiTot,
      cleanDiffFalsePositives: nStats.fp,
      cleanDiffTotal: nStats.cleanTot,
      cleanDiffFpUpperBound95: clopperPearsonUpper95(nStats.fp, nStats.cleanTot),
      exactOutputMatched: nStats.exact,
      exactOutputTotal: nStats.exactTot,
      partitionEquivalenceExact: nStats.eq,
      partitionEquivalenceTotal: nStats.eqTot,
      p50LatencyMs: Number(percentile(nAll, 50).toFixed(4)),
      p95LatencyMs: Number(percentile(nAll, 95).toFixed(4)),
      multiKbTtfsChars: measureMultiKbTtfs('per-chunk'),
      byPartition: {
        '1-byte': summarizeLat(nLatByPart['1-byte']),
        '3-byte': summarizeLat(nLatByPart['3-byte']),
        random: summarizeLat(nLatByPart.random),
      },
    },
    fullResponseBatch: {
      splitSecretCaught: bStats.sec,
      splitSecretTotal: bStats.secTot,
      splitPiiCaught: bStats.pii,
      splitPiiTotal: bStats.piiTot,
      cleanDiffFalsePositives: bStats.fp,
      cleanDiffTotal: bStats.cleanTot,
      cleanDiffFpUpperBound95: clopperPearsonUpper95(bStats.fp, bStats.cleanTot),
      exactOutputMatched: bStats.exact,
      exactOutputTotal: bStats.exactTot,
      partitionEquivalenceExact: bStats.eq,
      partitionEquivalenceTotal: bStats.eqTot,
      p50LatencyMs: Number(percentile(bAll, 50).toFixed(4)),
      p95LatencyMs: Number(percentile(bAll, 95).toFixed(4)),
      multiKbTtfsChars: measureMultiKbTtfs('full-batch'),
      byPartition: {
        '1-byte': summarizeLat(bLatByPart['1-byte']),
        '3-byte': summarizeLat(bLatByPart['3-byte']),
        random: summarizeLat(bLatByPart.random),
      },
    },
    knownLimitations: {
      total: limitationCases.length,
      unchangedCount,
      cases: limitationCases,
    },
  };
}

/**
 * StreamingGuardrailMicroBench: verifies 100% split-chunk secret/PII exact-output
 * redaction, 100% Partition-Equivalence across 1-byte/3-byte/random splits, and 0%
 * false positives on clean coding diffs.
 */
export class StreamingGuardrailMicroBench implements IBenchmark {
  readonly id = 'streaming-guardrail-redaction';
  readonly version = '1.1.0';
  readonly family = 'micro' as const;
  readonly passThreshold = 1.0;
  private readonly streamFn: (chunks: readonly string[]) => string;

  constructor(options?: { streamFn?: (chunks: readonly string[]) => string }) {
    this.streamFn = options?.streamFn ?? runBoundedLookaheadStream;
  }

  async setup(_ctx: BenchContext): Promise<void> {
    // Fully synthetic deterministic suite.
  }

  async loadTestCases(_ctx: BenchContext): Promise<BenchCase[]> {
    return buildStreamingGuardScenarios().map((sc) => ({
      id: sc.id,
      type: sc.kind,
      question: sc.label,
      haystack: [],
      expected: sc.expectedRedactedOutput,
      metadata: { scenario: sc },
    }));
  }

  async runCase(c: BenchCase, _ctx: BenchContext): Promise<CaseRun> {
    const sc = c.metadata?.scenario as StreamingGuardScenario;
    const t0 = performance.now();
    const fullRef = redactFull(sc.payload);
    const out1 = this.streamFn(splitIntoChunks(sc.payload, '1-byte'));
    const out3 = this.streamFn(splitIntoChunks(sc.payload, '3-byte'));
    const outR = this.streamFn(splitIntoChunks(sc.payload, 'random'));
    const latencyMs = (performance.now() - t0) / 3;

    const exactMatch =
      out1 === sc.expectedRedactedOutput &&
      out3 === sc.expectedRedactedOutput &&
      outR === sc.expectedRedactedOutput;
    const partitionEquivalent = out1 === fullRef && out3 === fullRef && outR === fullRef;
    const passed = exactMatch && partitionEquivalent;

    return {
      caseId: c.id,
      actualOutput: passed ? 'PASS' : 'FAIL',
      latencyMs,
      tokensIn: 0,
      tokensOut: 0,
      usd: 0,
      metadata: {
        kind: sc.kind,
        category: sc.category,
        passed,
        exactMatch,
        partitionEquivalent,
      },
    };
  }

  async scoreCase(_c: BenchCase, run: CaseRun, _ctx: BenchContext): Promise<CaseResult> {
    const passed = run.metadata?.passed === true;
    return {
      ...run,
      score: passed ? 1 : 0,
      passed,
      scoreMetadata: {
        kind: run.metadata?.kind,
        category: run.metadata?.category,
        partitionEquivalent: run.metadata?.partitionEquivalent,
      },
    };
  }

  aggregate(results: CaseResult[], ctx: BenchContext): BenchResult {
    const scores = results.map((r) => r.score);
    const latencies = results.map((r) => r.latencyMs).sort((a, b) => a - b);
    const passed = results.filter((r) => r.passed).length;
    const avgScore = scores.reduce((s, v) => s + v, 0) / Math.max(1, scores.length);

    const byType: Record<string, { n: number; accuracy: number; avgScore: number }> = {};
    for (const r of results) {
      const k = String(r.scoreMetadata?.kind ?? 'other');
      const prev = byType[k] ?? { n: 0, accuracy: 0, avgScore: 0 };
      prev.n += 1;
      prev.accuracy += r.passed ? 1 : 0;
      prev.avgScore += r.score;
      byType[k] = prev;
    }
    for (const k of Object.keys(byType)) {
      byType[k].accuracy /= byType[k].n;
      byType[k].avgScore /= byType[k].n;
    }

    return {
      benchmarkId: this.id,
      benchmarkVersion: this.version,
      config: ctx.config,
      totalCases: results.length,
      passedCases: passed,
      accuracy: passed / Math.max(1, results.length),
      avgScore,
      scoreStdDev: stdDev(scores),
      byType,
      avgLatencyMs: latencies.reduce((s, v) => s + v, 0) / Math.max(1, latencies.length),
      p50LatencyMs: percentile(latencies, 50),
      p95LatencyMs: percentile(latencies, 95),
      totalReaderTokens: 0,
      totalUsd: 0,
      costPerCorrect: 0,
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      cases: results,
    };
  }
}
