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
  readonly exactOutputMatched: number;
  readonly exactOutputTotal: number;
  readonly partitionEquivalenceExact: number;
  readonly partitionEquivalenceTotal: number;
  readonly p50LatencyMs: number;
  readonly p95LatencyMs: number;
  readonly byPartition: {
    readonly '1-byte': PartitionLatencyStats;
    readonly '3-byte': PartitionLatencyStats;
    readonly random: PartitionLatencyStats;
  };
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
  /\bsha(?:256|384|512)-[A-Za-z0-9+/]{43,88}={0,2}\b/g,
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

const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]{0,24}PRIVATE KEY-----/g;
const PEM_END_RE = /-----END [A-Z0-9 ]{0,24}PRIVATE KEY-----/;
const PENDING_JWT_RE = /(?:^|[\s"'`(=,:])(eyJ[A-Za-z0-9_-]{0,2048}(?:\.[A-Za-z0-9_-]{0,2048}){0,2})$/;
const PENDING_URI_RE = /(?:^|[\s"'`(=,])((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?|amqps?):\/\/[^\s'"]{0,1024})$/i;

/** Bounded sliding-window streaming redactor matching `@framers/agentos/safety/guardrails` `guardStream()`. */
export function runBoundedLookaheadStream(
  chunks: readonly string[],
  holdbackChars = 256,
  leftContextChars = 96,
): string {
  let leftContext = '';
  let buffer = '';
  const emitted: string[] = [];

  for (const chunk of chunks) {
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
      emitted.push(out + raw.slice(cur));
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
    emitted.push(out + buffer.slice(cur));
  }

  return emitted.join('');
}

/** Build the deterministic 38-case corpus (17 split secrets, 9 split PII/financial/clinical, 12 clean git/code diffs). */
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

    // 12 Clean Coding-Diff Immunity Controls (MUST have 0 mutations / 0% false positives)
    { id: 'diff-01-git-commit', kind: 'clean_code_diff', category: 'GIT_SHA', label: 'Git commit 40-char SHA-1', payload: 'commit 50d1bdd8916a70320743b33e746a4817513fbe7d', expectedRedactedOutput: 'commit 50d1bdd8916a70320743b33e746a4817513fbe7d' },
    { id: 'diff-02-git-index', kind: 'clean_code_diff', category: 'GIT_INDEX', label: 'Git diff index line', payload: 'index 2890625..a571293 100644', expectedRedactedOutput: 'index 2890625..a571293 100644' },
    { id: 'diff-03-git-hunk', kind: 'clean_code_diff', category: 'GIT_HUNK', label: 'Git unified diff hunk header', payload: '@@ -142,7 +142,19 @@ export function createGuardPipeline()', expectedRedactedOutput: '@@ -142,7 +142,19 @@ export function createGuardPipeline()' },
    { id: 'diff-04-uuidv4', kind: 'clean_code_diff', category: 'UUID', label: 'UUIDv4 request ID', payload: 'const requestId = "550e8400-e29b-41d4-a716-446655440000";', expectedRedactedOutput: 'const requestId = "550e8400-e29b-41d4-a716-446655440000";' },
    { id: 'diff-05-sri-sha512', kind: 'clean_code_diff', category: 'SRI_HASH', label: 'pnpm-lock.yaml sha512 integrity', payload: 'integrity: sha512-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=', expectedRedactedOutput: 'integrity: sha512-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=' },
    { id: 'diff-06-sha256-digest', kind: 'clean_code_diff', category: 'HEX_DIGEST', label: 'Standalone 64-char SHA-256 digest', payload: 'checksum e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', expectedRedactedOutput: 'checksum e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' },
    { id: 'diff-07-semver', kind: 'clean_code_diff', category: 'SEMVER', label: '3-part semver tag with prerelease', payload: '"@framers/agentos": "^0.24.15-rc.1"', expectedRedactedOutput: '"@framers/agentos": "^0.24.15-rc.1"' },
    { id: 'diff-08-loopback', kind: 'clean_code_diff', category: 'LOOPBACK_IP', label: 'Loopback bind address', payload: 'server.listen(3000, "127.0.0.1");', expectedRedactedOutput: 'server.listen(3000, "127.0.0.1");' },
    { id: 'diff-09-rfc5737', kind: 'clean_code_diff', category: 'DOC_IP', label: 'RFC 5737 documentation IP', payload: 'const exampleGateway = "198.51.100.14";', expectedRedactedOutput: 'const exampleGateway = "198.51.100.14";' },
    { id: 'diff-10-timestamp', kind: 'clean_code_diff', category: 'UNIX_MS', label: '13-digit Unix millisecond timestamp', payload: 'const updatedAt = 1766707200000;', expectedRedactedOutput: 'const updatedAt = 1766707200000;' },
    { id: 'diff-11-placeholder-key', kind: 'clean_code_diff', category: 'SYNTH_PLACEHOLDER', label: 'Synthetic docs placeholder', payload: 'const apiKey = "YOUR_API_KEY"; // or sk-test-example-0000', expectedRedactedOutput: 'const apiKey = "YOUR_API_KEY"; // or sk-test-example-0000' },
    { id: 'diff-12-invalid-luhn', kind: 'clean_code_diff', category: 'NON_LUHN_ID', label: '16-digit non-Luhn order number', payload: 'const invoiceBatchId = "4111-1111-1111-1112";', expectedRedactedOutput: 'const invoiceBatchId = "4111-1111-1111-1112";' },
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
  /** Label identifying which streaming implementation was measured. */
  readonly engineLabel?: string;
  /** Number of timed iterations per scenario per partition after 1 warmup pass (default: 5). */
  readonly timedIterations?: number;
}

/** Run the full 38-case paired micro-benchmark (Bounded Lookahead vs. Naive Per-Chunk Regex) on identical warmed-up partitions. */
export function evaluateStreamingGuardrailsSuite(options: StreamingSuiteOptions = {}): {
  engineLabel: string;
  timedIterationsPerPartition: number;
  agentos: StreamingArmSummary;
  naivePerChunk: StreamingArmSummary;
  totalCases: number;
} {
  const streamFn = options.streamFn ?? runBoundedLookaheadStream;
  const engineLabel = options.engineLabel ?? 'reference-bounded-lookahead';
  const timedIterations = Math.max(1, options.timedIterations ?? 5);
  const scenarios = buildStreamingGuardScenarios();

  const partitions: ReadonlyArray<'1-byte' | '3-byte' | 'random'> = ['1-byte', '3-byte', 'random'];
  const aLatByPart: Record<'1-byte' | '3-byte' | 'random', number[]> = { '1-byte': [], '3-byte': [], random: [] };
  const nLatByPart: Record<'1-byte' | '3-byte' | 'random', number[]> = { '1-byte': [], '3-byte': [], random: [] };

  const aStats = { sec: 0, secTot: 0, pii: 0, piiTot: 0, fp: 0, cleanTot: 0, exact: 0, exactTot: 0, eq: 0, eqTot: 0 };
  const nStats = { sec: 0, secTot: 0, pii: 0, piiTot: 0, fp: 0, cleanTot: 0, exact: 0, exactTot: 0, eq: 0, eqTot: 0 };

  // Warm-up pass across all scenarios so JIT compilation noise is excluded from timed runs
  for (const sc of scenarios) {
    const warmChunks = splitIntoChunks(sc.payload, '3-byte');
    streamFn(warmChunks);
    runNaivePerChunkRedaction(warmChunks);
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

    for (const part of partitions) {
      const chunks = chunkMap[part];
      for (let iter = 0; iter < timedIterations; iter += 1) {
        const t0 = performance.now();
        aOut[part] = streamFn(chunks);
        aLatByPart[part].push(performance.now() - t0);

        const t1 = performance.now();
        nOut[part] = runNaivePerChunkRedaction(chunks);
        nLatByPart[part].push(performance.now() - t1);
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

    aStats.exactTot += 1;
    if (aExactAll) aStats.exact += 1;
    nStats.exactTot += 1;
    if (nExactAll) nStats.exact += 1;

    aStats.eqTot += 1;
    if (aOut['1-byte'] === fullRef && aOut['3-byte'] === fullRef && aOut.random === fullRef) aStats.eq += 1;
    nStats.eqTot += 1;
    if (nOut['1-byte'] === fullRef && nOut['3-byte'] === fullRef && nOut.random === fullRef) nStats.eq += 1;

    if (sc.kind === 'split_secret') {
      aStats.secTot += 1;
      nStats.secTot += 1;
      if (aExactAll) aStats.sec += 1;
      if (nExactAll) nStats.sec += 1;
    } else if (sc.kind === 'split_pii_financial_clinical') {
      aStats.piiTot += 1;
      nStats.piiTot += 1;
      if (aExactAll) aStats.pii += 1;
      if (nExactAll) nStats.pii += 1;
    } else {
      aStats.cleanTot += 1;
      nStats.cleanTot += 1;
      if (!aExactAll) aStats.fp += 1;
      if (!nExactAll) nStats.fp += 1;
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
      exactOutputMatched: aStats.exact,
      exactOutputTotal: aStats.exactTot,
      partitionEquivalenceExact: aStats.eq,
      partitionEquivalenceTotal: aStats.eqTot,
      p50LatencyMs: Number(percentile(aAll, 50).toFixed(4)),
      p95LatencyMs: Number(percentile(aAll, 95).toFixed(4)),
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
      exactOutputMatched: nStats.exact,
      exactOutputTotal: nStats.exactTot,
      partitionEquivalenceExact: nStats.eq,
      partitionEquivalenceTotal: nStats.eqTot,
      p50LatencyMs: Number(percentile(nAll, 50).toFixed(4)),
      p95LatencyMs: Number(percentile(nAll, 95).toFixed(4)),
      byPartition: {
        '1-byte': summarizeLat(nLatByPart['1-byte']),
        '3-byte': summarizeLat(nLatByPart['3-byte']),
        random: summarizeLat(nLatByPart.random),
      },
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
  readonly version = '1.0.0';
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
