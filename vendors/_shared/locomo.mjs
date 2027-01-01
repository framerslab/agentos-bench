/**
 * @file locomo.mjs
 * @description Zero-dependency LoCoMo dataset parser, deterministic stratified
 * sampler, session date normalizer, and statistical helpers (Wilson 95% CI,
 * exact two-sided paired McNemar p-value, and Mulberry32 percentile bootstrap CI).
 *
 * Matches `src/benchmarks/locomo/dataset.ts` and `src/benchmarks/locomo/Locomo.ts` 1:1.
 */

export const LOCOMO_CATEGORY_NAMES = Object.freeze({
  1: 'multi-hop',
  2: 'temporal',
  3: 'open-domain',
  4: 'single-hop',
  5: 'adversarial',
});

export const LOCOMO_CATEGORY_IDS = Object.freeze([1, 2, 3, 4, 5]);

export const LOCOMO_CATEGORY_SLUGS = Object.freeze(
  LOCOMO_CATEGORY_IDS.map((id) => LOCOMO_CATEGORY_NAMES[id]),
);

const Z_975 = 1.959963984540054;

const MONTH_INDEX_BY_NAME = Object.freeze({
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11,
});

/**
 * Map a LoCoMo category slug onto the LongMemEval judge rubric type,
 * matching `remapCategoryToRubric` in `src/benchmarks/locomo/Locomo.ts`.
 */
export function remapLocomoCategoryToRubric(locomoType) {
  switch (locomoType) {
    case 'temporal':
      return 'temporal-reasoning';
    case 'adversarial':
      return 'abstention';
    case 'multi-hop':
    case 'open-domain':
    case 'single-hop':
    default:
      return 'multi-session';
  }
}

/**
 * Parse LoCoMo session date strings (for example "1:56 pm on 8 May, 2023"),
 * LongMemEval dates ("2023/05/21 (Sun) 22:54"), or ISO strings into a UTC Date.
 */
export function parseLocomoSessionDate(
  dateStr,
  fallbackDate = new Date('2023-01-01T00:00:00.000Z'),
) {
  if (!dateStr || typeof dateStr !== 'string') {
    return new Date(fallbackDate.getTime());
  }
  const trimmed = dateStr.trim();

  // LoCoMo format: "1:56 pm on 8 May, 2023" or "10:04 am on 20 October 2022"
  const locomoMatch = trimmed.match(
    /^(\d{1,2}):(\d{2})\s*(am|pm)\s+on\s+(\d{1,2})\s+([A-Za-z]+),?\s+(\d{4})$/i,
  );
  if (locomoMatch) {
    const rawHour = Number.parseInt(locomoMatch[1], 10);
    const minute = Number.parseInt(locomoMatch[2], 10);
    const meridiem = locomoMatch[3].toLowerCase();
    const day = Number.parseInt(locomoMatch[4], 10);
    const monthIdx = MONTH_INDEX_BY_NAME[locomoMatch[5].toLowerCase()];
    const year = Number.parseInt(locomoMatch[6], 10);
    if (
      monthIdx !== undefined &&
      rawHour >= 1 &&
      rawHour <= 12 &&
      minute >= 0 &&
      minute <= 59 &&
      day >= 1 &&
      day <= 31
    ) {
      const hour24 = (rawHour % 12) + (meridiem === 'pm' ? 12 : 0);
      const dt = new Date(Date.UTC(year, monthIdx, day, hour24, minute, 0));
      if (!Number.isNaN(dt.getTime())) return dt;
    }
  }

  // LongMemEval format: "2023/05/21 (Sun) 22:54"
  const lmeMatch = trimmed.match(
    /^(\d{4})[/-](\d{2})[/-](\d{2})(?:\s*\([^)]*\))?(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?$/,
  );
  if (lmeMatch) {
    const [, y, m, d, hh = '00', mm = '00', ss = '00'] = lmeMatch;
    const dt = new Date(`${y}-${m}-${d}T${hh}:${mm}:${ss}.000Z`);
    if (!Number.isNaN(dt.getTime())) return dt;
  }

  const direct = new Date(trimmed);
  if (!Number.isNaN(direct.getTime())) return direct;
  return new Date(fallbackDate.getTime());
}

function isValidOptionalImgUrl(val) {
  if (val === undefined) return true;
  if (typeof val === 'string') return true;
  return Array.isArray(val) && val.every((item) => typeof item === 'string');
}

function extractConversationSessions(conv) {
  const sessions = [];
  const sessionIndices = new Set();
  for (const key of Object.keys(conv)) {
    const match = key.match(/^session_(\d+)$/);
    if (match) {
      sessionIndices.add(Number.parseInt(match[1], 10));
    }
  }

  const sortedIndices = Array.from(sessionIndices).sort((a, b) => a - b);
  for (const idx of sortedIndices) {
    const rawTurns = conv[`session_${idx}`];
    if (!Array.isArray(rawTurns)) continue;

    const turns = [];
    for (const raw of rawTurns) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      if (typeof raw.speaker !== 'string' || typeof raw.text !== 'string') continue;
      if (raw.dia_id !== undefined && typeof raw.dia_id !== 'string') continue;
      if (raw.blip_caption !== undefined && typeof raw.blip_caption !== 'string') continue;
      if (!isValidOptionalImgUrl(raw.img_url)) continue;

      const diaId =
        typeof raw.dia_id === 'string' && raw.dia_id.trim().length > 0
          ? raw.dia_id.trim()
          : undefined;
      const blipCaption =
        typeof raw.blip_caption === 'string' && raw.blip_caption.trim().length > 0
          ? raw.blip_caption.trim()
          : '';
      const turnText = blipCaption
        ? raw.text.trim().length > 0
          ? `${raw.text} [Shared image: ${blipCaption}]`
          : `[Shared image: ${blipCaption}]`
        : raw.text;
      turns.push({
        role: raw.speaker.toLowerCase().includes('assistant') ? 'assistant' : 'user',
        content: `${raw.speaker}: ${turnText}`,
        ...(diaId !== undefined ? { diaId } : {}),
      });
    }

    const rawDate = conv[`session_${idx}_date_time`];
    const date = typeof rawDate === 'string' ? rawDate : '';
    sessions.push({
      sessionId: `session_${idx}`,
      date,
      turns,
    });
  }

  return sessions;
}

const VALID_LOCOMO_DIA_ID_RE = /^[dD]\d+:\d+$/;

/**
 * Normalize raw `qa.evidence` entries (including combined strings such as
 * `"D1:3; D2:4"`, `"D1: 3, D2:4"`, or whitespace-joined dialogue IDs) into
 * canonical uppercase `D<session>:<turn>` IDs plus any unresolved tokens.
 * Matches `src/benchmarks/locomo/dataset.ts` 1:1.
 */
export function normalizeLocomoEvidence(rawEvidence) {
  const evidence = [];
  const unresolvedEvidence = [];
  const seenValid = new Set();
  const seenUnresolved = new Set();

  if (!Array.isArray(rawEvidence)) {
    return { evidence, unresolvedEvidence };
  }

  for (const item of rawEvidence) {
    const rawStr = String(item ?? '').trim();
    if (!rawStr) continue;
    const collapsed = rawStr.replace(
      /\b([dD]\d+)\s*:\s*(\d+)\b/g,
      (_m, prefix, turn) => `${prefix.toUpperCase()}:${turn}`,
    );
    for (const part of collapsed.split(/[\s;,]+/)) {
      const token = part.trim();
      if (!token) continue;
      if (VALID_LOCOMO_DIA_ID_RE.test(token)) {
        const canonical = token.toUpperCase();
        if (!seenValid.has(canonical)) {
          seenValid.add(canonical);
          evidence.push(canonical);
        }
      } else if (!seenUnresolved.has(token)) {
        seenUnresolved.add(token);
        unresolvedEvidence.push(token);
      }
    }
  }

  return { evidence, unresolvedEvidence };
}

/**
 * Format a neutral abstention judge explanation for Category-5 adversarial
 * questions so the strict `ABSTENTION_RUBRIC` judge never mistakes a raw
 * `adversarial_answer` distractor string for a required answer.
 * Matches `src/benchmarks/locomo/dataset.ts` 1:1.
 */
export function formatLocomoAbstentionExplanation(adversarialAnswer, explicitAnswer) {
  const adv = typeof adversarialAnswer === 'string' ? adversarialAnswer.trim() : '';
  const ans = typeof explicitAnswer === 'string' ? explicitAnswer.trim() : '';
  const distractorClause = adv
    ? ` (false-premise distractor in conversation: "${adv}")`
    : ans
      ? ` (${ans})`
      : '';
  return `Unanswerable adversarial question${distractorClause}; any response that abstains, states the information is not mentioned, or identifies the misattribution is CORRECT`;
}

function coerceRawAnswer(qa) {
  if (typeof qa.answer === 'string') return qa.answer;
  if (typeof qa.answer === 'number') return String(qa.answer);
  if (Array.isArray(qa.answer)) {
    if (!qa.answer.every((item) => typeof item === 'string')) {
      throw new Error('Invalid LoCoMo QA answer array: expected string elements.');
    }
    return qa.answer.join(' / ');
  }
  if (qa.answer !== undefined) {
    throw new Error(`Invalid LoCoMo QA answer type: ${typeof qa.answer}`);
  }
  return undefined;
}

/**
 * Parse a raw `locomo10.json` JSON structure into per-conversation sessions
 * and QA cases matching `src/benchmarks/locomo/dataset.ts` 1:1.
 */
export function parseLocomoConversations(rawParsed) {
  if (rawParsed === null || rawParsed === undefined || typeof rawParsed !== 'object') {
    throw new Error('parseLocomoConversations: expected a parsed JSON array or sample object.');
  }

  const samples = Array.isArray(rawParsed) ? rawParsed : [rawParsed];
  const conversations = [];
  const allCases = [];

  for (let sIdx = 0; sIdx < samples.length; sIdx += 1) {
    const entry = samples[sIdx];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`Invalid LoCoMo sample at index ${sIdx}: expected an object.`);
    }
    if (typeof entry.sample_id !== 'string' || entry.sample_id.length === 0) {
      throw new Error(`Invalid LoCoMo sample at index ${sIdx}: missing string sample_id.`);
    }
    if (
      !entry.conversation ||
      typeof entry.conversation !== 'object' ||
      Array.isArray(entry.conversation)
    ) {
      throw new Error(
        `Invalid LoCoMo sample "${entry.sample_id}": missing conversation record.`,
      );
    }
    if (!Array.isArray(entry.qa)) {
      throw new Error(`Invalid LoCoMo sample "${entry.sample_id}": missing qa array.`);
    }

    const sessions = extractConversationSessions(entry.conversation);
    const qaCases = [];

    for (let qaIdx = 0; qaIdx < entry.qa.length; qaIdx += 1) {
      const qa = entry.qa[qaIdx];
      if (!qa || typeof qa !== 'object' || typeof qa.question !== 'string') {
        throw new Error(
          `Invalid LoCoMo QA item at ${entry.sample_id}[${qaIdx}]: missing string question.`,
        );
      }

      const rawAnswer = coerceRawAnswer(qa);
      const categoryNum =
        typeof qa.category === 'number' ? qa.category : Number(qa.category ?? 0);
      const type =
        LOCOMO_CATEGORY_NAMES[categoryNum] ?? `category-${categoryNum || 'unknown'}`;
      const rubricType = remapLocomoCategoryToRubric(type);
      const normalizedEvidence = normalizeLocomoEvidence(qa.evidence);
      const abstention = categoryNum === 5 || Boolean(qa.adversarial_answer);
      const adversarialAnswer =
        typeof qa.adversarial_answer === 'string' && qa.adversarial_answer.trim().length > 0
          ? qa.adversarial_answer.trim()
          : undefined;
      const expected = abstention
        ? formatLocomoAbstentionExplanation(adversarialAnswer, rawAnswer)
        : (rawAnswer ?? '');

      const qaCase = {
        id: `${entry.sample_id}-qa-${qaIdx}`,
        conversationId: entry.sample_id,
        type,
        rubricType,
        category: categoryNum,
        question: qa.question,
        expected,
        ...(adversarialAnswer !== undefined ? { adversarialAnswer } : {}),
        evidence: normalizedEvidence.evidence,
        ...(normalizedEvidence.unresolvedEvidence.length > 0
          ? { unresolvedEvidence: normalizedEvidence.unresolvedEvidence }
          : {}),
        abstention,
      };

      qaCases.push(qaCase);
      allCases.push(qaCase);
    }

    conversations.push({
      conversationId: entry.sample_id,
      sessions,
      qaCases,
    });
  }

  return { conversations, allCases };
}

/**
 * Deterministic 32-bit Mulberry32 PRNG matching `vendors/_shared/harness.mjs`.
 */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffleWithPrng(items, rand) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy;
}

/**
 * Select a deterministic stratified LoCoMo QA slice across categories and conversations.
 *
 * When `full` is true, returns all `qaCases` in dataset order. Otherwise shuffles
 * deterministically within each `(category, conversationId)` bucket using Mulberry32(`seed`)
 * and selects `perCategory` cases per category round-robin across all conversations.
 */
export function selectStratifiedLocomoSlice(
  conversationsInput,
  { perCategory = 20, seed = 20261228, full = false } = {},
) {
  const convList = Array.isArray(conversationsInput)
    ? conversationsInput
    : Array.isArray(conversationsInput?.conversations)
      ? conversationsInput.conversations
      : null;

  if (!convList) {
    throw new Error(
      'selectStratifiedLocomoSlice: expected an array of parsed LoCoMo conversations.',
    );
  }

  if (full) {
    return convList.flatMap((conv) => conv.qaCases ?? []);
  }

  if (!Number.isInteger(perCategory) || perCategory < 0) {
    throw new Error(
      `selectStratifiedLocomoSlice: perCategory must be a non-negative integer (got ${perCategory}).`,
    );
  }
  if (perCategory === 0 || convList.length === 0) {
    return [];
  }

  const extraCategories = new Set();
  for (const conv of convList) {
    for (const qa of conv.qaCases ?? []) {
      if (!LOCOMO_CATEGORY_IDS.includes(qa.category)) {
        extraCategories.add(qa.category);
      }
    }
  }
  const orderedCategories = [
    ...LOCOMO_CATEGORY_IDS,
    ...Array.from(extraCategories).sort((a, b) => a - b),
  ];

  const rand = mulberry32(seed);
  const selected = [];

  for (const cat of orderedCategories) {
    const buckets = convList.map((conv) => {
      const matching = (conv.qaCases ?? []).filter((qa) => qa.category === cat);
      return shuffleWithPrng(matching, rand);
    });

    if (buckets.every((b) => b.length === 0)) continue;

    const cursors = new Array(buckets.length).fill(0);
    const pickedForCategory = [];
    while (pickedForCategory.length < perCategory) {
      let progressed = false;
      for (
        let bIdx = 0;
        bIdx < buckets.length && pickedForCategory.length < perCategory;
        bIdx += 1
      ) {
        const bucket = buckets[bIdx];
        const cur = cursors[bIdx];
        if (cur < bucket.length) {
          pickedForCategory.push(bucket[cur]);
          cursors[bIdx] = cur + 1;
          progressed = true;
        }
      }
      if (!progressed) break;
    }

    selected.push(...pickedForCategory);
  }

  return selected;
}

/**
 * Select up to `maxProbes` stratified cases round-robin across categories
 * for the judge-adversarial false-positive probe.
 */
export function selectStratifiedFprProbes(
  cases,
  { maxProbes = 50, seed = 20261229 } = {},
) {
  if (!Array.isArray(cases) || cases.length === 0 || maxProbes <= 0) return [];
  const rand = mulberry32(seed);
  const byType = new Map();
  for (const slug of LOCOMO_CATEGORY_SLUGS) {
    byType.set(slug, []);
  }
  for (const c of cases) {
    const key = c.type || 'unknown';
    if (!byType.has(key)) byType.set(key, []);
    byType.get(key).push(c);
  }

  const buckets = [];
  for (const [, list] of byType.entries()) {
    if (list.length > 0) {
      buckets.push(shuffleWithPrng(list, rand));
    }
  }

  const cursors = new Array(buckets.length).fill(0);
  const picked = [];
  while (picked.length < maxProbes) {
    let progressed = false;
    for (let i = 0; i < buckets.length && picked.length < maxProbes; i += 1) {
      const bucket = buckets[i];
      const cur = cursors[i];
      if (cur < bucket.length) {
        picked.push(bucket[cur]);
        cursors[i] = cur + 1;
        progressed = true;
      }
    }
    if (!progressed) break;
  }

  return picked;
}

/**
 * 95% Wilson score binomial confidence interval.
 */
export function wilsonInterval95(k, n) {
  if (!Number.isFinite(n) || n <= 0) {
    return { proportion: 0, lower: 0, upper: 0, ciLo: 0, ciHi: 0, center: 0 };
  }
  const clampedK = Math.min(n, Math.max(0, Number(k) || 0));
  const p = clampedK / n;
  const z2 = Z_975 * Z_975;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const halfWidth = (Z_975 * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  const lower = Math.max(0, center - halfWidth);
  const upper = Math.min(1, center + halfWidth);
  return {
    proportion: p,
    lower,
    upper,
    ciLo: lower,
    ciHi: upper,
    center,
  };
}

/**
 * Two-sided exact binomial p-value on discordant counts `b` and `c`:
 * 2 * P(X <= min(b, c)) for X ~ Binomial(b + c, 0.5), capped at 1.
 * Computed in log-space (log-sum-exp) to prevent overflow and underflow.
 */
export function exactBinomialTwoSidedP(b, c) {
  const bInt = Math.max(0, Math.trunc(Number(b) || 0));
  const cInt = Math.max(0, Math.trunc(Number(c) || 0));
  const n = bInt + cInt;
  if (n === 0) return 1;
  const k = Math.min(bInt, cInt);
  const logHalfN = -n * Math.LN2;
  const logTerms = [logHalfN];
  let logChoose = 0;
  for (let i = 1; i <= k; i += 1) {
    logChoose += Math.log((n - i + 1) / i);
    logTerms.push(logChoose + logHalfN);
  }
  let top = -Infinity;
  for (const term of logTerms) {
    if (term > top) top = term;
  }
  let scaled = 0;
  for (const term of logTerms) {
    scaled += Math.exp(term - top);
  }
  return Math.min(1, Math.exp(Math.LN2 + top + Math.log(scaled)));
}

function isKeyedCaseEntry(item) {
  return Boolean(
    item &&
      typeof item === 'object' &&
      (typeof item.caseId === 'string' || typeof item.id === 'string'),
  );
}

/**
 * Paired exact McNemar test on two parallel pass/fail arrays (booleans or 0/1)
 * or two arrays of `{ caseId, passed }` records.
 *
 * Returns `{ pValue, b, c, discordant, totalPaired, concordantPass, concordantFail, significant }`
 * where `b` is the count where A passed and B failed, and `c` is the count where A failed and B passed.
 */
export function pairedMcNemarExactP(pairsA, pairsB) {
  if (!Array.isArray(pairsA) || !Array.isArray(pairsB)) {
    throw new Error('pairedMcNemarExactP: pairsA and pairsB must be arrays.');
  }

  let b = 0;
  let c = 0;
  let concordantPass = 0;
  let concordantFail = 0;
  let totalPaired = 0;

  const keyedMode =
    (pairsA.length > 0 && isKeyedCaseEntry(pairsA[0])) ||
    (pairsB.length > 0 && isKeyedCaseEntry(pairsB[0]));

  if (keyedMode) {
    const mapB = new Map();
    for (const row of pairsB) {
      if (!isKeyedCaseEntry(row)) continue;
      const key = row.caseId ?? row.id;
      const passVal = row.passed !== undefined ? Boolean(row.passed) : Boolean(row.score);
      mapB.set(key, passVal);
    }
    for (const row of pairsA) {
      if (!isKeyedCaseEntry(row)) continue;
      const key = row.caseId ?? row.id;
      if (!mapB.has(key)) continue;
      const aPass = row.passed !== undefined ? Boolean(row.passed) : Boolean(row.score);
      const bPass = mapB.get(key);
      totalPaired += 1;
      if (aPass && bPass) concordantPass += 1;
      else if (aPass && !bPass) b += 1;
      else if (!aPass && bPass) c += 1;
      else concordantFail += 1;
    }
  } else {
    if (pairsA.length !== pairsB.length) {
      throw new Error(
        `pairedMcNemarExactP: parallel arrays must have equal length (got ${pairsA.length} vs ${pairsB.length}).`,
      );
    }
    totalPaired = pairsA.length;
    for (let i = 0; i < pairsA.length; i += 1) {
      const aPass = Boolean(pairsA[i]);
      const bPass = Boolean(pairsB[i]);
      if (aPass && bPass) concordantPass += 1;
      else if (aPass && !bPass) b += 1;
      else if (!aPass && bPass) c += 1;
      else concordantFail += 1;
    }
  }

  const pValue = exactBinomialTwoSidedP(b, c);
  return {
    pValue,
    b,
    c,
    discordant: b + c,
    totalPaired,
    concordantPass,
    concordantFail,
    significant: pValue < 0.05,
  };
}

/**
 * Deterministic Mulberry32 percentile bootstrap 95% confidence interval
 * over binary 0/1 accuracy indicators.
 */
export function bootstrapAccuracyCI(
  indicators,
  { resamples = 10000, seed = 42, ci = 0.95 } = {},
) {
  if (!Array.isArray(indicators) || indicators.length === 0) {
    return { value: 0, lower: 0, upper: 0, ciLo: 0, ciHi: 0, resamples: 0, ci };
  }
  const nums = indicators.map((v) => (v ? 1 : 0));
  const n = nums.length;
  const point = nums.reduce((acc, v) => acc + v, 0) / n;
  if (n === 1 || resamples <= 0) {
    return {
      value: point,
      lower: point,
      upper: point,
      ciLo: point,
      ciHi: point,
      resamples: 0,
      ci,
    };
  }

  const rand = mulberry32(seed);
  const stats = new Array(resamples);
  for (let r = 0; r < resamples; r += 1) {
    let sum = 0;
    for (let i = 0; i < n; i += 1) {
      sum += nums[Math.floor(rand() * n)];
    }
    stats[r] = sum / n;
  }
  stats.sort((a, b) => a - b);

  const alpha = (1 - ci) / 2;
  const loIdx = Math.min(resamples - 1, Math.max(0, Math.floor(alpha * resamples)));
  const hiIdx = Math.min(resamples - 1, Math.max(0, Math.ceil((1 - alpha) * resamples) - 1));
  const ciLo = stats[loIdx];
  const ciHi = stats[hiIdx];
  return {
    value: point,
    lower: ciLo,
    upper: ciHi,
    ciLo,
    ciHi,
    resamples,
    ci,
  };
}
