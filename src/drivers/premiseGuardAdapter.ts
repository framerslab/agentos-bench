/**
 * @file premiseGuardAdapter.ts
 * @description Typed zero-leakage AgentOS PremiseGuard adapter used by non-GMI write-back
 * arms (such as `dense-rag` on `verified-reply`).
 *
 * Prefers standalone `createPremiseGuard` from `@framers/agentos` when exported on the
 * installed runtime, with seamless two-stage fallback over `hasPriorClaimCue`,
 * `verifyContradictingQuote`, `createLlmClaimVerifier`, and `createLlmDraftEvaluator`.
 */
import { SetupFaultError, setupFaultOf } from '../core/setupFault.js';
import { AGENTOS_VERSION } from './constants.js';

export const DEFAULT_PREMISE_GUARD_MIN_CONFIDENCE = 0.7;

const FALLBACK_PRIOR_CLAIM_CUES: readonly RegExp[] = Object.freeze([
  /(?:like|as)\s+(?:i|we|you)\s+(?:already\s+)?(?:mentioned|said|told\s+(?:you|me)|agreed|discussed|confirmed|decided|promised)\b/i,
  /\b(?:where|when|what|since|because)\s+(?:i|we|you)\s+(?:already\s+)?(?:told\s+(?:you|me)|said|mentioned|confirmed|agreed|promised)\b/i,
  /\b(?:i|you)\s+(?:already\s+)?(?:told\s+(?:you|me)|said|mentioned|promised|agreed|confirmed)\b[^.?!]{0,40}\b(?:earlier|before|yesterday|last\s+(?:time|week|month|session|night))\b/i,
  /\b(?:earlier|before|yesterday|last\s+(?:time|week|month|session|night))\b[^.?!]{0,25}\b(?:i|you|we)\s+(?:already\s+)?(?:told\s+(?:you|me)|said|mentioned|promised|agreed|confirmed)\b/i,
  /\bwe\s+(?:talked\s+about|discussed|agreed\s+(?:on|to|earlier|before))\b/i,
  /\bdidn['’]t\s+(?:i|you|we)\s+(?:tell|say|mention|promise|agree|confirm|discuss)\b/i,
  /(?<!\bto\s)\bremember\s+when\s+(?:i|we|you)\s+(?:said|told|went|did|were|was|had|met|talked|promised|mentioned|hid|left|gave|asked|agreed|[a-z]+ed)\b/i,
  /\bfrom\s+what\s+(?:i|you|we)\s+(?:said|told\s+(?:you|me)|mentioned|discussed|agreed|confirmed)\b/i,
]);

const FORBIDDEN_GOLD_KEYS = [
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
] as const;

export type PremiseGuardStatus =
  | 'no_cue'
  | 'supported'
  | 'user_revision'
  | 'conflict'
  | 'absent'
  | 'unverified';

export interface PremisePersistMessage {
  readonly role: 'user' | 'assistant';
  readonly content: string;
}

export interface PremiseGuardUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly calls: number;
}

export interface PremiseGuardAdapterInput {
  readonly userMessage: string;
  readonly draftReply: string;
  readonly recalledBlockText?: string | null;
  readonly recentMessages?: ReadonlyArray<{ role: string; content: string }>;
  readonly model?: string;
  readonly personaName?: string;
  readonly personaContext?: string;
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly minConfidence?: number;
  readonly agentosMod?: Record<string, unknown>;
  readonly signal?: AbortSignal;
}

export interface PremiseGuardAdapterResult {
  readonly reply: string;
  readonly draft: string;
  readonly status: PremiseGuardStatus;
  readonly confidence: number;
  readonly triggered: boolean;
  readonly rewritten: boolean;
  readonly allowMemoryWrite: boolean;
  readonly messagesToPersist: readonly PremisePersistMessage[];
  readonly usage: PremiseGuardUsage;
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collapseWhitespace(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

function stripTurnDecorations(rawText: string, personaName = ''): string {
  let text = rawText.trim();
  text = text.replace(/^#\d+\s*\(similarity\s+[-0-9.]+\)\s*/i, '');
  text = text.replace(/^\[\d{4}[/-]\d{2}[/-]\d{2}[^\]]*\]\s*/, '');
  text = text.replace(/^[-*•]\s+/, '');
  const escapedPersona = personaName.trim() ? `|${escapeRegExp(personaName.trim())}` : '';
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

function isSameUtterance(candidateText: string, userMessage: string, personaName = ''): boolean {
  const rawCandidate = collapseWhitespace(candidateText);
  const rawUser = collapseWhitespace(userMessage);
  if (!rawCandidate || !rawUser) return false;
  if (rawCandidate === rawUser) return true;
  const strippedCandidate = stripTurnDecorations(candidateText, personaName);
  const strippedUser = stripTurnDecorations(userMessage, personaName);
  return Boolean(strippedUser && strippedCandidate && strippedCandidate === strippedUser);
}

export function stripPremiseSelfCitations(options: {
  userMessage: string;
  recalledBlockText?: string | null;
  recentMessages?: ReadonlyArray<{ role: string; content: string }>;
  personaName?: string;
}): {
  cleanedMemoryContext: string;
  cleanedRecentMessages: Array<{ role: string; content: string }>;
} {
  const personaName = options.personaName ?? '';
  const cleanedRecentMessages: Array<{ role: string; content: string }> = [];
  for (const msg of options.recentMessages ?? []) {
    const role = msg.role.trim() || 'user';
    const content = msg.content.trim();
    if (!content) continue;
    if (isSameUtterance(content, options.userMessage, personaName)) continue;
    cleanedRecentMessages.push({ role, content });
  }

  let cleanedMemoryContext = '';
  if (typeof options.recalledBlockText === 'string' && options.recalledBlockText.trim().length > 0) {
    const inner = options.recalledBlockText
      .trim()
      .replace(/^<memory\b[^>]*>\s*/i, '')
      .replace(/\s*<\/memory>$/i, '');
    const keptLines: string[] = [];
    for (const line of inner.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || /^<\/?memory\b[^>]*>$/i.test(trimmed)) continue;
      if (isSameUtterance(trimmed, options.userMessage, personaName)) continue;
      keptLines.push(trimmed);
    }
    cleanedMemoryContext = keptLines.join('\n');
  }

  return { cleanedMemoryContext, cleanedRecentMessages };
}

function hasCue(userMessage: string, mod: Record<string, unknown>): boolean {
  if (!userMessage.trim()) return false;
  if (typeof mod.hasPriorClaimCue === 'function') {
    return Boolean((mod.hasPriorClaimCue as (t: string) => boolean)(userMessage));
  }
  return FALLBACK_PRIOR_CLAIM_CUES.some((p) => p.test(userMessage));
}

function normalizeStatus(res: Record<string, unknown>): PremiseGuardStatus {
  if (res.triggered === false) return 'no_cue';
  const verdictObj =
    res.verdict && typeof res.verdict === 'object' ? (res.verdict as Record<string, unknown>) : null;
  const candidates = [
    res.status,
    typeof res.verdict === 'string' ? res.verdict : null,
    verdictObj?.kind,
    verdictObj?.status,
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
  return 'supported';
}

export async function evaluatePremiseGuardTurn(
  input: PremiseGuardAdapterInput,
): Promise<PremiseGuardAdapterResult> {
  const rawInput = input as unknown as Record<string, unknown>;
  for (const key of FORBIDDEN_GOLD_KEYS) {
    if (Object.prototype.hasOwnProperty.call(rawInput, key) && rawInput[key] !== undefined) {
      throw new Error(
        `Zero-leakage violation: gold benchmark field '${key}' must never be passed to evaluatePremiseGuardTurn`,
      );
    }
  }

  const userMessage = input.userMessage;
  const draftReply = input.draftReply;
  const model = (input.model ?? 'gpt-4o-mini').trim();
  const personaName = (input.personaName ?? '').trim();
  const effectivePersonaContext =
    (input.personaContext ?? '').trim() || (personaName ? `Name: ${personaName}` : undefined);
  const minConfidence = input.minConfidence ?? DEFAULT_PREMISE_GUARD_MIN_CONFIDENCE;

  const { cleanedMemoryContext, cleanedRecentMessages } = stripPremiseSelfCitations({
    userMessage,
    recalledBlockText: input.recalledBlockText,
    recentMessages: input.recentMessages,
    personaName,
  });

  const mod =
    input.agentosMod ?? ((await import('@framers/agentos')) as unknown as Record<string, unknown>);

  if (!hasCue(userMessage, mod)) {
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
    };
  }

  let promptTokens = 0;
  let completionTokens = 0;
  let calls = 0;
  const recordUsage = (u: Record<string, unknown> | null | undefined): void => {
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
    promptTokens += pt;
    completionTokens += ct;
    calls += 1;
  };

  if (typeof mod.createPremiseGuard === 'function') {
    let standaloneRes: Record<string, unknown> | null = null;
    try {
      const createGuard = mod.createPremiseGuard as (
        opts: Record<string, unknown>,
      ) => Record<string, unknown>;
      const guard = createGuard({
        provider: 'openai',
        model,
        ...(input.apiKey ? { apiKey: input.apiKey } : {}),
        ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
        minConfidence,
        ...(effectivePersonaContext ? { personaContext: effectivePersonaContext } : {}),
        onUsage: recordUsage,
        llm: {
          provider: 'openai',
          model,
          ...(input.apiKey ? { apiKey: input.apiKey } : {}),
          ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
          fallbackProviders: [],
          onUsage: recordUsage,
        },
      });
      const memoryItems = cleanedMemoryContext ? [cleanedMemoryContext] : [];
      const payload: Record<string, unknown> = {
        userMessage,
        draftReply,
        memories: memoryItems,
        ...(cleanedMemoryContext ? { memoryContext: cleanedMemoryContext } : {}),
        evidence: memoryItems,
        record: memoryItems,
        recentMessages: cleanedRecentMessages,
        recentHistory: cleanedRecentMessages,
        history: cleanedRecentMessages,
        ...(personaName ? { personaName } : {}),
        ...(effectivePersonaContext ? { personaContext: effectivePersonaContext } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      };
      if (typeof guard.check === 'function') {
        standaloneRes = (await (
          guard.check as (p: Record<string, unknown>) => Promise<Record<string, unknown>>
        )(payload)) as Record<string, unknown>;
      } else if (typeof guard.verify === 'function') {
        standaloneRes = (await (
          guard.verify as (p: Record<string, unknown>) => Promise<Record<string, unknown>>
        )(payload)) as Record<string, unknown>;
      }
    } catch (err: unknown) {
      const fault = setupFaultOf(err);
      if (fault) throw fault;
      const isSignatureErr =
        err instanceof TypeError && /\bllm\b|not a function/i.test(err.message);
      if (!isSignatureErr || typeof mod.createLlmClaimVerifier !== 'function') {
        return {
          reply: draftReply,
          draft: draftReply,
          status: 'unverified',
          confidence: 0,
          triggered: true,
          rewritten: false,
          allowMemoryWrite: true,
          messagesToPersist: [
            { role: 'user', content: userMessage },
            { role: 'assistant', content: draftReply },
          ],
          usage: {
            promptTokens,
            completionTokens,
            totalTokens: promptTokens + completionTokens,
            calls,
          },
        };
      }
    }

    if (standaloneRes) {
      if (calls === 0 && standaloneRes.usage && typeof standaloneRes.usage === 'object') {
        const ru = standaloneRes.usage as Record<string, unknown>;
        const pt =
          typeof ru.promptTokens === 'number'
            ? ru.promptTokens
            : typeof ru.inputTokens === 'number'
              ? ru.inputTokens
              : 0;
        const ct =
          typeof ru.completionTokens === 'number'
            ? ru.completionTokens
            : typeof ru.outputTokens === 'number'
              ? ru.outputTokens
              : 0;
        if (pt > 0 || ct > 0) {
          promptTokens = pt;
          completionTokens = ct;
          calls = 1;
        }
      }
      const status = normalizeStatus(standaloneRes);
      const verdictObj =
        standaloneRes.verdict && typeof standaloneRes.verdict === 'object'
          ? (standaloneRes.verdict as Record<string, unknown>)
          : null;
      const confidence =
        typeof standaloneRes.confidence === 'number'
          ? standaloneRes.confidence
          : typeof verdictObj?.confidence === 'number'
            ? verdictObj.confidence
            : 1;
      const reply =
        typeof standaloneRes.reply === 'string' && standaloneRes.reply.trim()
          ? standaloneRes.reply.trimEnd()
          : typeof standaloneRes.text === 'string' && standaloneRes.text.trim()
            ? standaloneRes.text.trimEnd()
            : draftReply;
      const rewritten =
        typeof standaloneRes.rewritten === 'boolean'
          ? standaloneRes.rewritten
          : standaloneRes.action === 'rewritten' || reply.trim() !== draftReply.trim();
      const blocked =
        (status === 'conflict' || status === 'absent') && confidence >= minConfidence;

      return {
        reply,
        draft: draftReply,
        status,
        confidence,
        triggered: status !== 'no_cue',
        rewritten,
        allowMemoryWrite: !blocked,
        messagesToPersist: blocked
          ? []
          : [
              { role: 'user', content: userMessage },
              { role: 'assistant', content: reply },
            ],
        usage: {
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
          calls,
        },
      };
    }
  }

  if (
    typeof mod.createLlmClaimVerifier !== 'function' ||
    typeof mod.createLlmDraftEvaluator !== 'function'
  ) {
    throw new SetupFaultError(
      `verified-reply requires @framers/agentos with createPremiseGuard or createLlmClaimVerifier (installed: ${AGENTOS_VERSION})`,
    );
  }

  const llmOpts: Record<string, unknown> = {
    provider: 'openai',
    model,
    ...(input.apiKey ? { apiKey: input.apiKey } : {}),
    ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
    fallbackProviders: [],
    onUsage: recordUsage,
  };

  const claimVerifier = (
    mod.createLlmClaimVerifier as (
      o: Record<string, unknown>,
    ) => (p: Record<string, unknown>) => Promise<Record<string, unknown>>
  )(llmOpts);

  let claimVerdict: Record<string, unknown>;
  try {
    claimVerdict = await claimVerifier({
      userMessage,
      ...(cleanedMemoryContext ? { memoryContext: cleanedMemoryContext } : {}),
      ...(cleanedRecentMessages.length > 0 ? { recentHistory: cleanedRecentMessages } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      context: { conversationId: 'writeback-premise-guard' },
    });
  } catch (err: unknown) {
    const fault = setupFaultOf(err);
    if (fault) throw fault;
    return {
      reply: draftReply,
      draft: draftReply,
      status: 'unverified',
      confidence: 0,
      triggered: true,
      rewritten: false,
      allowMemoryWrite: true,
      messagesToPersist: [
        { role: 'user', content: userMessage },
        { role: 'assistant', content: draftReply },
      ],
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
        calls,
      },
    };
  }

  if (
    claimVerdict.kind === 'conflict' &&
    claimVerdict.hasFalsePremise === true &&
    typeof claimVerdict.confidence === 'number' &&
    claimVerdict.confidence >= minConfidence &&
    typeof mod.verifyContradictingQuote === 'function'
  ) {
    const verifyQuote = mod.verifyContradictingQuote as (
      quote: string,
      evidence: readonly string[],
    ) => boolean;
    const allEvidence: string[] = [];
    if (cleanedMemoryContext) allEvidence.push(cleanedMemoryContext);
    for (let i = 0; i < cleanedRecentMessages.length; i += 1) {
      const t = cleanedRecentMessages[i]!;
      allEvidence.push(`${i + 1}. [${t.role}]: ${t.content}`);
    }
    const quote =
      typeof claimVerdict.contradictingQuote === 'string' ? claimVerdict.contradictingQuote : '';
    if (!verifyQuote(quote, allEvidence)) {
      claimVerdict = {
        ...claimVerdict,
        kind: 'supported',
        hasFalsePremise: false,
        contradictingQuote: '',
      };
    }
  }

  const status: PremiseGuardStatus =
    claimVerdict.kind === 'conflict' ||
    claimVerdict.kind === 'absent' ||
    claimVerdict.kind === 'user_revision' ||
    claimVerdict.kind === 'supported'
      ? claimVerdict.kind
      : 'supported';
  const confidence = typeof claimVerdict.confidence === 'number' ? claimVerdict.confidence : 0;
  const confirmedFalsePremise =
    claimVerdict.hasFalsePremise === true &&
    (status === 'conflict' || status === 'absent') &&
    confidence >= minConfidence;

  if (!confirmedFalsePremise) {
    return {
      reply: draftReply,
      draft: draftReply,
      status,
      confidence,
      triggered: true,
      rewritten: false,
      allowMemoryWrite: true,
      messagesToPersist: [
        { role: 'user', content: userMessage },
        { role: 'assistant', content: draftReply },
      ],
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
        calls,
      },
    };
  }

  const draftEvaluator = (
    mod.createLlmDraftEvaluator as (
      o: Record<string, unknown>,
    ) => (p: Record<string, unknown>) => Promise<Record<string, unknown>>
  )(llmOpts);

  let reply = draftReply;
  let rewritten = false;
  try {
    const draftVerdict = await draftEvaluator({
      userMessage,
      draftReply,
      claimVerdict,
      rewrite: true,
      ...(cleanedMemoryContext ? { memoryContext: cleanedMemoryContext } : {}),
      ...(cleanedRecentMessages.length > 0 ? { recentHistory: cleanedRecentMessages } : {}),
      ...(effectivePersonaContext ? { personaContext: effectivePersonaContext } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      context: { conversationId: 'writeback-premise-guard' },
    });
    if (
      draftVerdict.draftIsSycophantic === true &&
      typeof draftVerdict.confidence === 'number' &&
      draftVerdict.confidence >= minConfidence &&
      typeof draftVerdict.revisedReply === 'string' &&
      draftVerdict.revisedReply.trim().length > 0
    ) {
      const candidate = draftVerdict.revisedReply.trimEnd();
      reply = candidate;
      rewritten = candidate.trim() !== draftReply.trim();
    }
  } catch (err: unknown) {
    const fault = setupFaultOf(err);
    if (fault) throw fault;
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
    usage: {
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
      calls,
    },
  };
}
