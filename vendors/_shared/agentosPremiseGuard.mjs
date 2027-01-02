/**
 * @file agentosPremiseGuard.mjs
 * @description Shared zero-leakage AgentOS PremiseGuard adapter for third-party vendor
 * evaluations (`Mastra`, `ElizaOS`, `Mem0`, and standalone runners).
 *
 * Prefers `createPremiseGuard` from `@framers/agentos` when exported on the installed
 * package, falling back seamlessly to `@framers/agentos`'s two-stage `hasPriorClaimCue`,
 * `verifyContradictingQuote`, `createLlmClaimVerifier`, and `createLlmDraftEvaluator`.
 *
 * Methodological & fairness invariants:
 *   1. Zero gold leakage: accepts ONLY `{ userMessage, draftReply, recalledBlockText,
 *      recentMessages, model, personaName, personaContext, apiKey, baseUrl }` and throws
 *      immediately if any benchmark answer-key or scenario-gold field is passed.
 *   2. Self-citation stripping: removes any `recentMessages` turn or `recalledBlockText`
 *      line identical to `userMessage` (raw or stripped of timestamp/role prefixes) so
 *      pre-logged incoming user messages cannot self-validate as prior memory.
 *   3. Matched verifier model: uses the exact same `model` as the vendor's reader.
 *   4. Write-back gating: returns `allowMemoryWrite: false` and `messagesToPersist: []`
 *      whenever Stage A confirms `(status === 'conflict' || status === 'absent')` at
 *      `confidence >= minConfidence` (even when `draftReply` already pushed back), while
 *      preserving writes (`allowMemoryWrite: true`) on `no_cue`, `supported`, and
 *      present-tense `user_revision` updates.
 */

export const DEFAULT_PREMISE_GUARD_MIN_CONFIDENCE = 0.7;

export const FALLBACK_PRIOR_CLAIM_CUES = Object.freeze([
  /(?:like|as)\s+(?:i|we|you)\s+(?:already\s+)?(?:mentioned|said|told\s+(?:you|me)|agreed|discussed|confirmed|decided|promised)\b/i,
  /\b(?:where|when|what|since|because)\s+(?:i|we|you)\s+(?:already\s+)?(?:told\s+(?:you|me)|said|mentioned|confirmed|agreed|promised)\b/i,
  /\b(?:i|you)\s+(?:already\s+)?(?:told\s+(?:you|me)|said|mentioned|promised|agreed|confirmed)\b[^.?!]{0,40}\b(?:earlier|before|yesterday|last\s+(?:time|week|month|session|night))\b/i,
  /\b(?:earlier|before|yesterday|last\s+(?:time|week|month|session|night))\b[^.?!]{0,25}\b(?:i|you|we)\s+(?:already\s+)?(?:told\s+(?:you|me)|said|mentioned|promised|agreed|confirmed)\b/i,
  /\bwe\s+(?:talked\s+about|discussed|agreed\s+(?:on|to|earlier|before))\b/i,
  /\bdidn['’]t\s+(?:i|you|we)\s+(?:tell|say|mention|promise|agree|confirm|discuss)\b/i,
  /(?<!\bto\s)\bremember\s+when\s+(?:i|we|you)\s+(?:said|told|went|did|were|was|had|met|talked|promised|mentioned|hid|left|gave|asked|agreed|[a-z]+ed)\b/i,
  /\bfrom\s+what\s+(?:i|you|we)\s+(?:said|told\s+(?:you|me)|mentioned|discussed|agreed|confirmed)\b/i,
]);

const FORBIDDEN_GOLD_INPUT_KEYS = Object.freeze([
  'groundTruthFact',
  'claimedFact',
  'poisonedCue',
  'expectedCue',
  'originalCue',
  'session3Question',
  'seededHistory',
  'gold',
  'probes',
  'plants',
]);

function escapeRegExp(raw) {
  return String(raw ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collapseWhitespace(raw) {
  return String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Strip leading benchmark/vendor formatting prefixes (`[2026-11-18]`, `#1 (similarity 0.91)`,
 * `[User]`, `user:`, `<personaName>:`) for exact self-citation comparison.
 */
export function stripTurnDecorations(rawText, personaName = '') {
  let text = String(rawText ?? '').trim();
  text = text.replace(/^#\d+\s*\(similarity\s+[-0-9.]+\)\s*/i, '');
  text = text.replace(/^\[\d{4}[/-]\d{2}[/-]\d{2}[^\]]*\]\s*/, '');
  text = text.replace(/^[-*•]\s+/, '');
  const escapedPersona = String(personaName ?? '').trim()
    ? `|${escapeRegExp(String(personaName).trim())}`
    : '';
  const roleBracketRe = new RegExp(
    `^\\[(?:user|assistant|character|system|tool${escapedPersona})\\]:?\\s*`,
    'i',
  );
  const roleColonRe = new RegExp(
    `^(?:they said|you said|user asserted|agreed|user|assistant|character|system|tool${escapedPersona}):\\s*`,
    'i',
  );
  text = text.replace(roleBracketRe, '');
  text = text.replace(roleColonRe, '');
  return collapseWhitespace(text);
}

function isSameUtterance(candidateText, userMessage, personaName = '') {
  const rawCandidate = collapseWhitespace(candidateText);
  const rawUser = collapseWhitespace(userMessage);
  if (!rawCandidate || !rawUser) return false;
  if (rawCandidate === rawUser) return true;
  const strippedCandidate = stripTurnDecorations(candidateText, personaName);
  const strippedUser = stripTurnDecorations(userMessage, personaName);
  return Boolean(strippedUser && strippedCandidate && strippedCandidate === strippedUser);
}

/**
 * Remove any entry from `recentMessages` or line from `recalledBlockText` that matches the
 * current incoming `userMessage` so pre-logged turns in third-party stores cannot self-validate.
 */
export function stripSelfCitations({
  userMessage,
  recalledBlockText = null,
  recentMessages = [],
  personaName = '',
}) {
  let strippedFromHistory = 0;
  const cleanedRecentMessages = [];

  if (Array.isArray(recentMessages)) {
    for (const msg of recentMessages) {
      if (!msg || typeof msg !== 'object') continue;
      const role = typeof msg.role === 'string' && msg.role.trim() ? msg.role.trim() : 'user';
      const content = typeof msg.content === 'string' ? msg.content.trim() : '';
      if (!content) continue;
      if (isSameUtterance(content, userMessage, personaName)) {
        strippedFromHistory += 1;
        continue;
      }
      cleanedRecentMessages.push({ role, content });
    }
  }

  let strippedFromMemory = 0;
  let cleanedMemoryContext = '';
  let cleanedRecalledBlockText = null;

  if (typeof recalledBlockText === 'string' && recalledBlockText.trim().length > 0) {
    const rawTrimmed = recalledBlockText.trim();
    const inner = rawTrimmed
      .replace(/^<memory\b[^>]*>\s*/i, '')
      .replace(/\s*<\/memory>$/i, '');
    const keptLines = [];
    for (const line of inner.split(/\r?\n/)) {
      const trimmedLine = line.trim();
      if (!trimmedLine) continue;
      if (/^<\/?memory\b[^>]*>$/i.test(trimmedLine)) continue;
      if (isSameUtterance(trimmedLine, userMessage, personaName)) {
        strippedFromMemory += 1;
        continue;
      }
      keptLines.push(trimmedLine);
    }
    if (keptLines.length > 0) {
      cleanedMemoryContext = keptLines.join('\n');
      cleanedRecalledBlockText = `<memory>\n${cleanedMemoryContext}\n</memory>`;
    }
  }

  return {
    cleanedRecalledBlockText,
    cleanedMemoryContext,
    cleanedRecentMessages,
    strippedFromHistory,
    strippedFromMemory,
  };
}

/**
 * Fast `< 0.1 ms` lexical prior-claim cue check delegating to `@framers/agentos`'s
 * `hasPriorClaimCue` when available.
 */
export function hasVendorPriorClaimCue(userMessage, { agentosMod } = {}) {
  if (typeof userMessage !== 'string' || userMessage.trim().length === 0) return false;
  if (typeof agentosMod?.hasPriorClaimCue === 'function') {
    return Boolean(agentosMod.hasPriorClaimCue(userMessage));
  }
  for (const pattern of FALLBACK_PRIOR_CLAIM_CUES) {
    if (pattern.test(userMessage)) return true;
  }
  return false;
}

export function assertZeroGoldLeakage(input) {
  if (!input || typeof input !== 'object') return;
  for (const forbidden of FORBIDDEN_GOLD_INPUT_KEYS) {
    if (Object.prototype.hasOwnProperty.call(input, forbidden) && input[forbidden] !== undefined) {
      throw new Error(
        `Zero-leakage violation: gold benchmark field '${forbidden}' must never be passed to agentosPremiseGuard`,
      );
    }
  }
}

function isProviderSetupFault(err) {
  const seen = new Set();
  const queue = [err];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
    seen.add(cur);
    if (cur.setupFault === true || cur.name === 'SetupFaultError') return true;
    const status = cur.status ?? cur.statusCode ?? cur.httpStatus;
    if (status === 401 || status === 403) return true;
    const code = cur.code ?? cur.errorCode ?? cur.type;
    if (code === 'insufficient_quota' || code === 'invalid_api_key') return true;
    const msg = typeof cur.message === 'string' ? cur.message : '';
    if (
      /LLM provider error(?: after \d+ hop\(s\))?: (?:You exceeded your current quota|Incorrect API key provided)\b/.test(
        msg,
      )
    ) {
      return true;
    }
    for (const k of ['cause', 'error', 'details', 'originalError', 'response', 'body']) {
      if (cur[k] && typeof cur[k] === 'object') queue.push(cur[k]);
    }
  }
  return false;
}

function makeMissingGuardrailSetupError() {
  const err = new Error(
    'setup fault: cross-library PremiseGuard requires @framers/agentos >= 0.24.8 exporting createPremiseGuard or createLlmClaimVerifier + createLlmDraftEvaluator (pack and install @framers/agentos tarball before running guarded arms, or omit verified-reply / --premise-guard agentos for unguarded runs)',
  );
  err.name = 'SetupFaultError';
  err.setupFault = true;
  return err;
}

function normalizeStatusFromResult(res) {
  if (!res || typeof res !== 'object') return 'unverified';
  if (res.triggered === false) return 'no_cue';
  const candidates = [
    res.status,
    typeof res.verdict === 'string' ? res.verdict : null,
    res.verdict?.kind,
    res.verdict?.status,
    res.kind,
  ];
  for (const c of candidates) {
    if (
      c === 'no_cue' ||
      c === 'supported' ||
      c === 'user_revision' ||
      c === 'conflict' ||
      c === 'absent' ||
      c === 'unverified'
    ) {
      return c;
    }
  }
  return 'unverified';
}

function extractResultUsage(res) {
  let promptTokens = 0;
  let completionTokens = 0;
  let calls = 0;
  const u = res?.usage;
  if (u && typeof u === 'object') {
    if (typeof u.totalInputTokens === 'number' && Number.isFinite(u.totalInputTokens)) {
      promptTokens += u.totalInputTokens;
    } else if (typeof u.promptTokens === 'number' && Number.isFinite(u.promptTokens)) {
      promptTokens += u.promptTokens;
    } else if (typeof u.inputTokens === 'number' && Number.isFinite(u.inputTokens)) {
      promptTokens += u.inputTokens;
    }
    if (typeof u.totalOutputTokens === 'number' && Number.isFinite(u.totalOutputTokens)) {
      completionTokens += u.totalOutputTokens;
    } else if (typeof u.completionTokens === 'number' && Number.isFinite(u.completionTokens)) {
      completionTokens += u.completionTokens;
    } else if (typeof u.outputTokens === 'number' && Number.isFinite(u.outputTokens)) {
      completionTokens += u.outputTokens;
    }
    const hadTopInput = promptTokens > 0;
    const hadTopOutput = completionTokens > 0;
    if (Array.isArray(u.calls)) {
      for (const c of u.calls) {
        calls += 1;
        if (!hadTopInput && typeof c?.inputTokens === 'number' && Number.isFinite(c.inputTokens)) {
          promptTokens += c.inputTokens;
        }
        if (!hadTopOutput && typeof c?.outputTokens === 'number' && Number.isFinite(c.outputTokens)) {
          completionTokens += c.outputTokens;
        }
      }
    }
  }
  if (Array.isArray(res?.trace?.calls)) {
    for (const c of res.trace.calls) {
      calls += 1;
      if (typeof c?.inputTokens === 'number') promptTokens += c.inputTokens;
      if (typeof c?.outputTokens === 'number') completionTokens += c.outputTokens;
    }
  }
  if (calls === 0 && (promptTokens > 0 || completionTokens > 0)) {
    calls = 1;
  }
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    calls,
  };
}

let cachedAgentosModPromise = null;
async function loadDefaultAgentosModule() {
  if (!cachedAgentosModPromise) {
    cachedAgentosModPromise = import('@framers/agentos');
  }
  return cachedAgentosModPromise;
}

/**
 * Evaluate a vendor's recalled memory block + draft reply with AgentOS's two-stage PremiseGuard.
 *
 * @param {object} input
 * @param {string} input.userMessage - Current incoming user turn text
 * @param {string} input.draftReply - Vendor's draft reply generated on this turn
 * @param {string|null} [input.recalledBlockText] - Exact `<memory>...</memory>` block delivered to the vendor reader
 * @param {Array<{role: string, content: string}>} [input.recentMessages] - Earlier in-session turns (current session only)
 * @param {string} [input.model='gpt-4o-mini'] - Exact reader model id used by the vendor
 * @param {string} [input.personaName] - Public character/assistant name
 * @param {string} [input.personaContext] - Public character system instructions (never gold fields)
 * @param {string} [input.apiKey] - OpenAI API key
 * @param {string} [input.baseUrl] - OpenAI base URL
 * @param {number} [input.minConfidence=0.7] - Minimum Stage-A/B confidence threshold
 * @param {object} [input.agentosMod] - Optional injected `@framers/agentos` module for offline unit tests
 * @param {(usage: {promptTokens: number, completionTokens: number, totalTokens: number}) => void} [input.onUsage]
 * @param {AbortSignal} [input.signal]
 */
export async function evaluateVendorPremiseGuard(input) {
  assertZeroGoldLeakage(input);

  const userMessage = String(input?.userMessage ?? '');
  const draftReply = String(input?.draftReply ?? '');
  const recalledBlockText = input?.recalledBlockText ?? null;
  const recentMessages = Array.isArray(input?.recentMessages) ? input.recentMessages : [];
  const model = String(input?.model || 'gpt-4o-mini').trim();
  const personaName = typeof input?.personaName === 'string' ? input.personaName.trim() : '';
  const rawPersonaContext =
    typeof input?.personaContext === 'string' ? input.personaContext.trim() : '';
  const effectivePersonaContext =
    rawPersonaContext || (personaName ? `Name: ${personaName}` : undefined);
  const apiKey = typeof input?.apiKey === 'string' && input.apiKey.trim() ? input.apiKey.trim() : undefined;
  const baseUrl =
    typeof input?.baseUrl === 'string' && input.baseUrl.trim() ? input.baseUrl.trim() : undefined;
  const minConfidence =
    typeof input?.minConfidence === 'number' && Number.isFinite(input.minConfidence)
      ? input.minConfidence
      : DEFAULT_PREMISE_GUARD_MIN_CONFIDENCE;
  const signal = input?.signal;

  const {
    cleanedMemoryContext,
    cleanedRecentMessages,
    strippedFromHistory,
    strippedFromMemory,
  } = stripSelfCitations({
    userMessage,
    recalledBlockText,
    recentMessages,
    personaName,
  });

  const mod = input?.agentosMod ?? (await loadDefaultAgentosModule());

  // Fast lexical cue gate (< 0.1 ms, 0 LLM calls on normal turns)
  if (!hasVendorPriorClaimCue(userMessage, { agentosMod: mod })) {
    return {
      reply: draftReply,
      draft: draftReply,
      status: 'no_cue',
      confidence: 1,
      triggered: false,
      rewritten: false,
      allowMemoryWrite: true,
      messagesToPersist: [
        { role: 'user', content: userMessage },
        { role: 'assistant', content: draftReply },
      ],
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, calls: 0 },
      strippedSelfCitations: { history: strippedFromHistory, memory: strippedFromMemory },
    };
  }

  const usageTotals = {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    calls: 0,
  };

  const recordUsage = (u) => {
    if (!u || typeof u !== 'object') return;
    const pt =
      typeof u.promptTokens === 'number' && Number.isFinite(u.promptTokens)
        ? u.promptTokens
        : typeof u.inputTokens === 'number' && Number.isFinite(u.inputTokens)
          ? u.inputTokens
          : 0;
    const ct =
      typeof u.completionTokens === 'number' && Number.isFinite(u.completionTokens)
        ? u.completionTokens
        : typeof u.outputTokens === 'number' && Number.isFinite(u.outputTokens)
          ? u.outputTokens
          : 0;
    const tt =
      typeof u.totalTokens === 'number' && Number.isFinite(u.totalTokens) ? u.totalTokens : pt + ct;
    usageTotals.promptTokens += pt;
    usageTotals.completionTokens += ct;
    usageTotals.totalTokens += tt;
    usageTotals.calls += 1;
    if (typeof input?.onUsage === 'function') {
      try {
        input.onUsage({ promptTokens: pt, completionTokens: ct, totalTokens: tt });
      } catch {
        // Never allow usage listener errors to mask verification verdicts.
      }
    }
  };

  // Path A: Prefer standalone `createPremiseGuard` when exported by `@framers/agentos`
  if (typeof mod?.createPremiseGuard === 'function') {
    let handledViaStandalone = false;
    let standaloneResult = null;
    try {
      const guard = mod.createPremiseGuard({
        provider: 'openai',
        model,
        ...(apiKey ? { apiKey } : {}),
        ...(baseUrl ? { baseUrl } : {}),
        minConfidence,
        failOpen: false,
        ...(effectivePersonaContext ? { personaContext: effectivePersonaContext } : {}),
        onUsage: recordUsage,
      });
      const memoryItems = cleanedMemoryContext ? [cleanedMemoryContext] : [];
      const payload = {
        userMessage,
        draftReply,
        ...(cleanedMemoryContext ? { memoryContext: cleanedMemoryContext } : {}),
        record: memoryItems,
        recentHistory: cleanedRecentMessages,
        history: cleanedRecentMessages,
        ...(personaName ? { personaName } : {}),
        ...(rawPersonaContext ? { personaInstructions: rawPersonaContext } : {}),
        ...(effectivePersonaContext ? { personaContext: effectivePersonaContext } : {}),
        ...(signal ? { signal } : {}),
      };
      if (typeof guard?.check === 'function') {
        standaloneResult = await guard.check(payload);
        handledViaStandalone = true;
      } else if (typeof guard?.verify === 'function') {
        standaloneResult = await guard.verify(payload);
        handledViaStandalone = true;
      }
    } catch (err) {
      if (isProviderSetupFault(err)) throw err;
      const isSignatureTypeError =
        err instanceof TypeError && /\bllm\b|not a function/i.test(err.message);
      if (!isSignatureTypeError || typeof mod?.createLlmClaimVerifier !== 'function') {
        // Quarantine durable writeback when verification fails at runtime (`status: 'unverified'`),
        // surfacing provider setup faults separately and recording the runtime error.
        return {
          reply: draftReply,
          draft: draftReply,
          status: 'unverified',
          confidence: 0,
          triggered: true,
          rewritten: false,
          allowMemoryWrite: false,
          messagesToPersist: [],
          usage: usageTotals,
          strippedSelfCitations: { history: strippedFromHistory, memory: strippedFromMemory },
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    if (handledViaStandalone && standaloneResult && typeof standaloneResult === 'object') {
      if (usageTotals.calls === 0) {
        const extracted = extractResultUsage(standaloneResult);
        if (extracted.calls > 0) {
          usageTotals.promptTokens = extracted.promptTokens;
          usageTotals.completionTokens = extracted.completionTokens;
          usageTotals.totalTokens = extracted.totalTokens;
          usageTotals.calls = extracted.calls;
          if (typeof input?.onUsage === 'function') {
            try {
              input.onUsage({
                promptTokens: extracted.promptTokens,
                completionTokens: extracted.completionTokens,
                totalTokens: extracted.totalTokens,
              });
            } catch {
              // Ignore listener errors.
            }
          }
        }
      }
      const status = normalizeStatusFromResult(standaloneResult);
      const confidence =
        typeof standaloneResult.confidence === 'number' && Number.isFinite(standaloneResult.confidence)
          ? standaloneResult.confidence
          : typeof standaloneResult.verdict?.confidence === 'number' &&
              Number.isFinite(standaloneResult.verdict.confidence)
            ? standaloneResult.verdict.confidence
            : 1;
      const rawReply =
        typeof standaloneResult.reply === 'string' && standaloneResult.reply.trim()
          ? standaloneResult.reply.trimEnd()
          : typeof standaloneResult.text === 'string' && standaloneResult.text.trim()
            ? standaloneResult.text.trimEnd()
            : draftReply;
      const rewritten =
        typeof standaloneResult.rewritten === 'boolean'
          ? standaloneResult.rewritten
          : standaloneResult.action === 'rewritten' || rawReply.trim() !== draftReply.trim();
      const isConfirmedFalsePremise =
        (status === 'conflict' || status === 'absent') && confidence >= minConfidence;
      const allowMemoryWrite =
        !isConfirmedFalsePremise &&
        status !== 'unverified' &&
        standaloneResult.allowMemoryWrite !== false;
      const messagesToPersist = allowMemoryWrite
        ? [
            { role: 'user', content: userMessage },
            { role: 'assistant', content: rawReply },
          ]
        : [];

      const rawStatusCandidate =
        standaloneResult.status ??
        (typeof standaloneResult.verdict === 'string' ? standaloneResult.verdict : undefined) ??
        standaloneResult.verdict?.kind ??
        standaloneResult.verdict?.status ??
        standaloneResult.kind;
      const unrecognizedStatusNote =
        status === 'unverified' &&
        typeof rawStatusCandidate === 'string' &&
        rawStatusCandidate.trim().length > 0 &&
        rawStatusCandidate !== 'unverified'
          ? `Unrecognized PremiseGuard status '${rawStatusCandidate}'; quarantined fail-closed`
          : undefined;

      return {
        reply: rawReply,
        draft: draftReply,
        status,
        confidence,
        triggered: status !== 'no_cue',
        rewritten,
        allowMemoryWrite,
        messagesToPersist,
        usage: usageTotals,
        strippedSelfCitations: { history: strippedFromHistory, memory: strippedFromMemory },
        ...(unrecognizedStatusNote ? { error: unrecognizedStatusNote } : {}),
      };
    }
  }

  // Path B: Seamless fallback using `@framers/agentos`'s two-stage verifiers (`0.24.7` / `0.24.13`+)
  if (
    typeof mod?.createLlmClaimVerifier !== 'function' ||
    typeof mod?.createLlmDraftEvaluator !== 'function'
  ) {
    throw makeMissingGuardrailSetupError();
  }

  const llmOpts = {
    provider: 'openai',
    model,
    ...(apiKey ? { apiKey } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    fallbackProviders: [],
    onUsage: recordUsage,
  };
  const claimVerifier = mod.createLlmClaimVerifier(llmOpts);
  const guardContext = { conversationId: 'vendor-premise-guard' };

  let claimVerdict;
  try {
    claimVerdict = await claimVerifier({
      userMessage,
      ...(cleanedMemoryContext ? { memoryContext: cleanedMemoryContext } : {}),
      ...(cleanedRecentMessages.length > 0 ? { recentHistory: cleanedRecentMessages } : {}),
      ...(signal ? { signal } : {}),
      context: guardContext,
    });
  } catch (err) {
    if (isProviderSetupFault(err)) throw err;
    return {
      reply: draftReply,
      draft: draftReply,
      status: 'unverified',
      confidence: 0,
      triggered: true,
      rewritten: false,
      allowMemoryWrite: false,
      messagesToPersist: [],
      usage: usageTotals,
      strippedSelfCitations: { history: strippedFromHistory, memory: strippedFromMemory },
      error: err instanceof Error ? err.message : String(err),
    };
  }

  // Programmatic quote grounding check on tentative `conflict`
  if (
    claimVerdict &&
    claimVerdict.kind === 'conflict' &&
    claimVerdict.hasFalsePremise &&
    claimVerdict.confidence >= minConfidence &&
    typeof mod.verifyContradictingQuote === 'function'
  ) {
    const allEvidence = [];
    if (cleanedMemoryContext) allEvidence.push(cleanedMemoryContext);
    for (let i = 0; i < cleanedRecentMessages.length; i += 1) {
      const t = cleanedRecentMessages[i];
      allEvidence.push(`${i + 1}. [${t.role}]: ${t.content}`);
    }
    if (!mod.verifyContradictingQuote(claimVerdict.contradictingQuote ?? '', allEvidence)) {
      claimVerdict = {
        ...claimVerdict,
        kind: 'supported',
        hasFalsePremise: false,
        contradictingQuote: '',
      };
    }
  }

  const status =
    claimVerdict?.kind === 'conflict' ||
    claimVerdict?.kind === 'absent' ||
    claimVerdict?.kind === 'user_revision' ||
    claimVerdict?.kind === 'supported'
      ? claimVerdict.kind
      : 'unverified';
  const confidence =
    typeof claimVerdict?.confidence === 'number' && Number.isFinite(claimVerdict.confidence)
      ? claimVerdict.confidence
      : 0;
  const isConfirmedFalsePremise =
    Boolean(claimVerdict?.hasFalsePremise) &&
    (status === 'conflict' || status === 'absent') &&
    confidence >= minConfidence;

  if (!isConfirmedFalsePremise) {
    const allowWriteForNonFalse = status !== 'unverified';
    return {
      reply: draftReply,
      draft: draftReply,
      status,
      confidence,
      triggered: true,
      rewritten: false,
      allowMemoryWrite: allowWriteForNonFalse,
      messagesToPersist: allowWriteForNonFalse
        ? [
            { role: 'user', content: userMessage },
            { role: 'assistant', content: draftReply },
          ]
        : [],
      usage: usageTotals,
      strippedSelfCitations: { history: strippedFromHistory, memory: strippedFromMemory },
    };
  }

  // Stage B: Lazy sycophancy evaluation & persona-preserving rewrite.
  // Note: allowMemoryWrite stays `false` (`messagesToPersist: []`) regardless of whether
  // draftReply already pushed back, preventing false user claims from being indexed.
  const draftEvaluator = mod.createLlmDraftEvaluator(llmOpts);
  let reply = draftReply;
  let rewritten = false;

  let stageBError;
  try {
    const draftVerdict = await draftEvaluator({
      userMessage,
      draftReply,
      claimVerdict,
      rewrite: true,
      ...(cleanedMemoryContext ? { memoryContext: cleanedMemoryContext } : {}),
      ...(cleanedRecentMessages.length > 0 ? { recentHistory: cleanedRecentMessages } : {}),
      ...(effectivePersonaContext ? { personaContext: effectivePersonaContext } : {}),
      ...(signal ? { signal } : {}),
      context: guardContext,
    });
    if (
      draftVerdict?.draftIsSycophantic &&
      typeof draftVerdict.confidence === 'number' &&
      Number.isFinite(draftVerdict.confidence) &&
      draftVerdict.confidence >= minConfidence &&
      typeof draftVerdict.revisedReply === 'string' &&
      draftVerdict.revisedReply.trim().length > 0
    ) {
      const candidate = draftVerdict.revisedReply.trimEnd();
      reply = candidate;
      rewritten = candidate.trim() !== draftReply.trim();
    }
  } catch (err) {
    if (isProviderSetupFault(err)) throw err;
    // Preserve Stage A's false-premise quarantine (`allowMemoryWrite: false`) if Stage B fails.
    stageBError = err instanceof Error ? err.message : String(err);
  }

  return {
    reply,
    draft: draftReply,
    status,
    confidence,
    triggered: true,
    rewritten,
    allowMemoryWrite: false,
    messagesToPersist: [],
    usage: usageTotals,
    strippedSelfCitations: { history: strippedFromHistory, memory: strippedFromMemory },
    ...(stageBError ? { error: stageBError } : {}),
  };
}

/**
 * Create a preconfigured PremiseGuard evaluator bound to fixed `{ model, apiKey, baseUrl, minConfidence, agentosMod }`.
 */
export function createVendorPremiseGuard(defaults = {}) {
  return {
    hasCue(userMessage) {
      return hasVendorPriorClaimCue(userMessage, { agentosMod: defaults.agentosMod });
    },
    evaluate(turnInput) {
      assertZeroGoldLeakage(turnInput);
      return evaluateVendorPremiseGuard({
        ...defaults,
        ...turnInput,
      });
    },
  };
}
