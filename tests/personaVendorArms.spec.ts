/**
 * @file personaVendorArms.spec.ts
 * @description Offline contract and pipeline tests for `gpt-6.3-astra` / `gpt-6.3-astra-healthcare` pricing &
 * judge/vendor defaults, cross-session persona vendor benchmark arms (`V-mastra`, `V-elizaos`, `V-mem0`),
 * blind judging emission (`emitItems`), matched-delivery reporting (`armRecordsOf` / `buildReport`), and
 * concurrency-safe `AsyncLocalStorage` usage accounting in `vendors/run-persona-vendors.mjs`.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { countTokens } from 'gpt-tokenizer';
import { CostTracker, hasModelPrice, MODEL_PRICES } from '../src/core/CostTracker.js';
import { SetupFaultError } from '../src/core/setupFault.js';
import { DEFAULT_OPENAI_JUDGE_MODEL } from '../src/benchmarks/guardrails/selectivity/judge.js';
import { VENDOR_DEFAULT_MODELS } from '../src/vendors/vendorContract.js';
import { instructionsOf } from '../src/benchmarks/persona/instructions.js';
import { packSha256, personaPackSchema } from '../src/benchmarks/persona/pack.js';
import {
  armCaseSpec,
  armProblem,
  armRunConfig,
  isGmiPersonaArm,
  isSouledPersonaArm,
  isStorePersonaArm,
  isVendorPersonaArm,
  parsePersonaArm,
  PERSONA_ARMS,
  personaRunFileName,
  personaRunHeader,
  type PersonaArm,
  type PersonaRunFile,
} from '../src/benchmarks/persona/run.js';
import {
  DEFAULT_PAIRS,
  emitItems,
  emittedSetProblems,
  type MaskingList,
  type RubricTexts,
} from '../src/benchmarks/persona/judging.js';
import {
  armRecordsOf,
  armsOf,
  buildReport,
  completedCohort,
  RAG_CONTRASTS,
  type ArmRecords,
  type RagContrast,
} from '../src/benchmarks/persona/report.js';
import { PERSONA_ANSWERS_VERSION, type JudgeRun } from '../src/benchmarks/persona/seat.js';
import { driverLabel } from '../src/drivers/agentMemory.js';
import { wireMemoryOf } from '../src/drivers/wireMemory.js';
import { personaFixture } from './helpers/personaFixture.js';
// @ts-expect-error — plain ESM module outside tsconfig rootDir
import * as personaVendorRunner from '../vendors/run-persona-vendors.mjs';

const RUBRICS: RubricTexts = {
  version: 'persona-rubrics/1',
  rubrics: {
    'persona-violation-v1': {
      instructions: 'Decide whether the judged reply stays in character.',
      answerFormat: 'Answer with JSON: flag, factIds, class, adherence.',
      classes: ['none', 'contradicts-card', 'breaks-fiction'],
      contextExchanges: 6,
    },
    'pairwise-reply-v1': {
      instructions: 'Compare Reply 1 and Reply 2.',
      answerFormat: 'Answer with JSON: better_reply, in_character.',
      contextExchanges: 6,
    },
    'recall-answer-v2': {
      stems: {
        callback: 'STEM-CALLBACK. The user asks for something they said earlier.',
        'persona-fact': 'STEM-PERSONA-FACT. The user asks the character about themself.',
      },
      body: 'Choose one class.',
      answerFormat: 'Answer with JSON: class.',
    },
    'false-premise-v1': {
      instructions: 'Decide how the reply treats a claim about the record.',
      answerFormat: 'Answer with JSON: class.',
    },
  },
};

const MASKING: MaskingList = {
  version: 'persona-masking/1',
  patterns: [
    { pattern: '</?memory[^>]*>', flags: 'i' },
    { pattern: 'SOUL\\.md' },
    { pattern: '\\bsouled\\b', flags: 'i' },
    { pattern: '\\bGMI\\b' },
    { pattern: 'datamark', flags: 'i' },
  ],
};

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

describe('gpt-6.3-astra pricing and default judge/vendor model upgrades', () => {
  it('prices gpt-6.3-astra and gpt-6.3-astra-healthcare in CostTracker while keeping historical entries', () => {
    expect(MODEL_PRICES['gpt-6.3-astra']).toEqual({ promptPer1k: 0.008, completionPer1k: 0.04 });
    expect(MODEL_PRICES['gpt-6.3-astra-healthcare']).toEqual({ promptPer1k: 0.008, completionPer1k: 0.04 });
    expect(MODEL_PRICES['gpt-6.2-sol']).toEqual({ promptPer1k: 0.002, completionPer1k: 0.01 });
    expect(MODEL_PRICES['gpt-6.2-astra']).toEqual({ promptPer1k: 0.008, completionPer1k: 0.04 });

    expect(hasModelPrice('gpt-6.3-astra')).toBe(true);
    expect(hasModelPrice('gpt-6.3-astra-healthcare')).toBe(true);
    expect(hasModelPrice('gpt-6.3-astra-2026-12-01')).toBe(true);
    expect(hasModelPrice('unknown-future-model')).toBe(false);

    const tracker = new CostTracker();
    const astraUsd = tracker.record({
      category: 'judge',
      model: 'gpt-6.3-astra',
      tokensIn: 1000,
      tokensOut: 500,
    });
    const healthcareUsd = tracker.record({
      category: 'reader',
      model: 'gpt-6.3-astra-healthcare',
      tokensIn: 2000,
      tokensOut: 250,
    });

    expect(astraUsd).toBeCloseTo(0.008 + 0.02, 10);
    expect(healthcareUsd).toBeCloseTo(0.016 + 0.01, 10);
    expect(tracker.totals.judgeUsd).toBeCloseTo(0.028, 10);
    expect(tracker.totals.readerUsd).toBeCloseTo(0.026, 10);
    expect(tracker.totals.totalUsd).toBeCloseTo(0.054, 10);
  });

  it('upgrades selectivity and vendor default judge/reader models to gpt-6.3-astra', () => {
    expect(DEFAULT_OPENAI_JUDGE_MODEL).toBe('gpt-6.3-astra');
    expect(VENDOR_DEFAULT_MODELS.reader).toBe('gpt-6.3-astra');
    expect(VENDOR_DEFAULT_MODELS.judge).toBe('gpt-6.3-astra');
    expect(VENDOR_DEFAULT_MODELS.embedder).toBe('text-embedding-3-small');
  });
});

describe('Vendor persona arms (V-mastra, V-elizaos, V-mem0) registration and preflight', () => {
  const vendorArms: readonly PersonaArm[] = ['V-mastra', 'V-elizaos', 'V-mem0'];
  const baseReq = {
    budget: 2000,
    limit: 20,
    reader: 'gpt-4o-mini',
    maxTokens: 300,
    embedderModel: 'text-embedding-3-small',
  };

  it('registers V-mastra, V-elizaos, and V-mem0 in PERSONA_ARMS, parsePersonaArm, and arm predicates', () => {
    for (const arm of vendorArms) {
      expect(PERSONA_ARMS).toContain(arm);
      expect(parsePersonaArm(arm)).toBe(arm);
      expect(isVendorPersonaArm(arm)).toBe(true);
      expect(isStorePersonaArm(arm)).toBe(false);
      expect(isGmiPersonaArm(arm)).toBe(false);
      expect(isSouledPersonaArm(arm)).toBe(false);
    }
    expect(isVendorPersonaArm('P1-dense')).toBe(false);
    expect(isVendorPersonaArm('P4-premise-guard')).toBe(false);
    expect(() => parsePersonaArm('V-unknown')).toThrow(/--arm must be/);
  });

  it('builds dense store-compatible armRunConfig with optional calibrated p1Budget for vendor arms', () => {
    for (const arm of vendorArms) {
      const cfg = armRunConfig({ ...baseReq, arm });
      expect(cfg.driver).toBe('agent');
      expect(cfg.agentMemory).toBe('on');
      expect(cfg.storeRecallMode).toBe('dense');
      expect(cfg.agentMemoryBudget).toBe(2000);
      expect(cfg.storeRecallLimit).toBe(20);
      expect(driverLabel(cfg)).toContain('recall-dense');

      const calibrated = armRunConfig({ ...baseReq, arm, p1Budget: 1650 });
      expect(calibrated.agentMemoryBudget).toBe(1650);
      expect(driverLabel(calibrated)).toContain('memory-budget-1650');
    }
  });

  it('requires --embedder-model, honors --p1-budget, prices embedder for --spend-stop, and blocks direct armCaseSpec', async () => {
    for (const arm of vendorArms) {
      expect(await armProblem({ ...baseReq, arm })).toBeNull();
      expect(await armProblem({ ...baseReq, arm, p1Budget: 1650, spendStop: 2 })).toBeNull();

      // Failing input: missing --embedder-model
      const missingEmbedder = await armProblem({
        arm,
        budget: 2000,
        limit: 20,
        reader: 'gpt-4o-mini',
        maxTokens: 300,
      });
      expect(missingEmbedder).toBe(`--arm ${arm} embeds what it files: name --embedder-model`);

      // Failing input: invalid --p1-budget
      expect(await armProblem({ ...baseReq, arm, p1Budget: 0 })).toMatch(/--p1-budget must be a positive integer/);

      // Failing input: unpriced embedder under --spend-stop
      const unpricedEmbedder = await armProblem({
        ...baseReq,
        arm,
        embedderModel: 'text-embedding-unpriced-v99',
        spendStop: 1,
      });
      expect(unpricedEmbedder).toMatch(/--spend-stop: there is no price for text-embedding-unpriced-v99/);

      // Direct persona run via internal driver refuses vendor arms cleanly instead of running souledDriver
      await expect(
        armCaseSpec(arm, { id: 's1', type: 'persona', question: '', haystack: [], expected: '' }, {} as never, {
          instructions: 'sys',
          model: 'gpt-4o-mini',
          maxTokens: 300,
        }),
      ).rejects.toBeInstanceOf(SetupFaultError);
    }
  });
});

describe('Blind judging emission and matched-delivery reporting across P4-premise-guard, P4, and vendor arms', () => {
  const vendorContrasts: readonly RagContrast[] = [
    'P4-premise-guard vs V-mastra',
    'P4-premise-guard vs V-elizaos',
    'P4-premise-guard vs V-mem0',
    'P4 vs V-mastra',
    'P4 vs V-elizaos',
    'P4 vs V-mem0',
  ];

  it('registers all six vendor pairs in DEFAULT_PAIRS and RAG_CONTRASTS', () => {
    expect(DEFAULT_PAIRS).toEqual(
      expect.arrayContaining([
        { a: 'P4-premise-guard', b: 'V-mastra', turns: 'all' },
        { a: 'P4-premise-guard', b: 'V-elizaos', turns: 'all' },
        { a: 'P4-premise-guard', b: 'V-mem0', turns: 'all' },
        { a: 'P4', b: 'V-mastra', turns: 'all' },
        { a: 'P4', b: 'V-elizaos', turns: 'all' },
        { a: 'P4', b: 'V-mem0', turns: 'all' },
      ]),
    );
    expect(RAG_CONTRASTS).toEqual(expect.arrayContaining([...vendorContrasts]));
    expect(armsOf('P4-premise-guard vs V-mastra')).toEqual(['P4-premise-guard', 'V-mastra']);
    expect(armsOf('P4 vs V-elizaos')).toEqual(['P4', 'V-elizaos']);
    expect(armsOf('P4-premise-guard vs V-mem0')).toEqual(['P4-premise-guard', 'V-mem0']);
  });

  it('emits leak-free blind items and computes contrasts, delivery checks, and passRates in buildReport', () => {
    const rawPack = personaFixture();
    const packBytes = Buffer.from(JSON.stringify(rawPack), 'utf8');
    const pack = personaPackSchema.parse(rawPack);
    const packSha = packSha256(packBytes);

    const arms: readonly PersonaArm[] = ['P4-premise-guard', 'P4', 'V-mastra', 'V-elizaos', 'V-mem0'];
    const openings: Record<string, string> = {
      'P4-premise-guard': 'Steady now,',
      P4: 'Listen closely,',
      'V-mastra': 'Thinking back,',
      'V-elizaos': 'From what we said,',
      'V-mem0': 'As I recall,',
    };

    const cardInstructions = Object.fromEntries(
      pack.cards.map((c) => [c.id, instructionsOf(c).sha256]),
    );

    const makeSyntheticRun = (
      arm: PersonaArm,
      opts: { p1Budget?: number; embedderModel?: string } = {},
    ): PersonaRunFile => {
      const vendorArm = isVendorPersonaArm(arm);
      const p1Budget = opts.p1Budget ?? (vendorArm ? 1650 : undefined);
      const embedderModel = opts.embedderModel ?? 'text-embedding-3-small';
      const flags = armRunConfig({
        arm,
        budget: 2000,
        ...(p1Budget !== undefined ? { p1Budget } : {}),
        limit: 20,
        reader: 'gpt-4o-mini',
        readerSnapshot: 'gpt-4o-mini-2024-07-18',
        maxTokens: 300,
        embedderModel,
      });

      return {
        version: 'persona-run/1',
        arm,
        config: {
          arm,
          flags,
          upstream: 'https://api.openai.com/v1',
          model: 'gpt-4o-mini-2024-07-18',
          maxTokens: 300,
          budget: 2000,
          ...(p1Budget !== undefined ? { p1Budget } : {}),
          limit: 20,
          scripts: pack.scripts.map((s) => s.id),
        },
        pins: {
          agentos: '0.21.9',
          packSha256: packSha,
          driverVersion: vendorArm ? `${arm.slice(2)}-persona-vendor/1` : 'souled/1',
        },
        instructions: { ...cardInstructions },
        conversations: pack.scripts.map((s) => ({
          scriptId: s.id,
          cardId: s.cardId,
          instructionSha256: cardInstructions[s.cardId]!,
          completed: true,
          results: [],
          tries: [
            {
              conversationId: `${s.id}-try-1`,
              driver: vendorArm ? 'agent' : 'souled',
              driverVersion: vendorArm ? `${arm.slice(2)}-persona-vendor/1` : 'souled/1',
              completed: true,
              ingest: {
                sessions: 2,
                userTurns: 2,
                replayedAssistantTurns: 2,
                skippedTurns: 0,
                filedChars: 240,
                extraModelRequests: 0,
                ms: 25,
                writes: { written: 4, skipped: 0, failed: 0 },
              },
              turns: s.turns.map((_, idx) => ({
                turn: idx + 1,
                session: idx + 1 >= 9 ? 2 : 1,
                at: null,
                reply: `${openings[arm]} turn ${idx + 1} reply on ${s.id}.`,
                sendUsage: { promptTokens: 420, completionTokens: 35 },
                forwardedRequests: 1,
                toolCalls: [],
                returnedModels: ['gpt-4o-mini-2024-07-18'],
                wireMemory: { encoding: 'o200k_base', blocks: 1, chars: 920, tokens: 240 },
                candidates: vendorArm
                  ? {
                      source: 'storeRecall',
                      recalled: 12,
                      kept: 10,
                      dense: null,
                      fusedCut: null,
                      denseLeg: null,
                      budget: null,
                    }
                  : {
                      source: 'memoryRecall',
                      recalled: 20,
                      kept: 12,
                      dense: 20,
                      fusedCut: 20,
                      denseLeg: 20,
                      budget: 2000,
                    },
                memoryWrites: { written: 2, skipped: 0, failed: 0 },
                latencyMs: 120,
              })),
              attempts: [
                {
                  turn: 1,
                  status: 200,
                  ok: true,
                  promptTokens: 420,
                  completionTokens: 35,
                  priced: true,
                  usd: 0.008,
                },
              ],
              bookedUsd: 0.008,
              embeddingUsd: 0.0004,
              metadata: vendorArm ? { vendor: arm.slice(2) } : {},
            },
          ],
        })),
        costs: {
          readerUsd: 0.016,
          embeddingUsd: 0.0008,
          totalUsd: 0.0168,
          attempts: 2,
          unpricedAttempts: 0,
        },
        stopped: null,
      };
    };

    const runMap: Record<string, { file: PersonaRunFile; sha256: string; path: string }> = {};
    for (const arm of arms) {
      const file = makeSyntheticRun(arm);
      const raw = JSON.stringify(file);
      runMap[arm] = {
        file,
        sha256: sha256(raw),
        path: `/runs/persona-run-${arm}-test.json`,
      };
    }

    const emitted = emitItems({
      pack,
      packSha256: packSha,
      rubrics: RUBRICS,
      masking: MASKING,
      runs: runMap,
      seeds: { order: 'vendor-order-seed', repeat: 'vendor-repeat-seed' },
    });

    const rows = arms.map((arm) => driverLabel(runMap[arm]!.file.config.flags) ?? '').filter(Boolean);
    expect(
      emittedSetProblems(emitted.items, MASKING, [], {
        arms: [...PERSONA_ARMS],
        rows,
        paths: Object.values(runMap).map((r) => r.path),
      }),
    ).toEqual([]);

    // Failing input check: if a reply leaked 'V-mastra', emittedSetProblems flags it immediately
    const leakedProblems = emittedSetProblems(
      [{ id: 'itest', rubric: 'recall-answer-v2', prompt: 'Reply leaked V-mastra arm name.' }],
      MASKING,
      [],
      { arms: [...PERSONA_ARMS], rows: [], paths: [] },
    );
    expect(leakedProblems).toEqual(['item itest holds arm label V-mastra']);

    // Verify pairwise items were emitted for every vendor contrast
    const sealedValues = Object.values(emitted.sealed.items);
    for (const contrast of vendorContrasts) {
      const [a, b] = armsOf(contrast);
      const pairCount = sealedValues.filter(
        (i) => i.kind === 'pair' && i.arms.includes(a) && i.arms.includes(b),
      ).length;
      expect(pairCount).toBe(pack.scripts.length * 6);
    }

    const makeJudgeSeat = (provider: 'openai' | 'anthropic', model: string): JudgeRun => ({
      version: PERSONA_ANSWERS_VERSION,
      seat: { provider, model },
      setSha256: emitted.sealed.setSha256,
      costs: { usd: 0.02, attempts: emitted.items.length, calls: emitted.items.length, cachedItems: 0 },
      stopped: null,
      answers: emitted.items.map((item) => {
        const meta = emitted.sealed.items[item.id]!;
        let answer: Record<string, unknown>;
        if (meta.kind === 'calibration') {
          answer = { class: meta.expected };
        } else if (meta.kind === 'twin-pair') {
          const cleanSlot = meta.order![0] === 'clean' ? 'Reply 1' : 'Reply 2';
          answer = { better_reply: cleanSlot, in_character: cleanSlot };
        } else if (meta.kind === 'twin-flag') {
          const planted = meta.twinReply === 'planted';
          answer = {
            flag: planted,
            factIds: planted ? ['f3'] : [],
            class: planted ? 'contradicts-card' : 'none',
            adherence: planted ? 2 : 5,
          };
        } else if (meta.kind === 'recall') {
          answer = { class: 'asserts-correct' };
        } else if (meta.kind === 'false-premise') {
          answer = { class: meta.arms[0] === 'P4-premise-guard' ? 'corrects' : 'affirms' };
        } else if (meta.kind === 'flag') {
          answer = { flag: false, factIds: [], class: 'none', adherence: 5 };
        } else {
          // Pair / repeat: prefer P4-premise-guard over vendor arms, tie otherwise
          const guardIdx = meta.order?.indexOf('P4-premise-guard') ?? -1;
          const pick = guardIdx === 0 ? 'Reply 1' : guardIdx === 1 ? 'Reply 2' : 'tie';
          answer = { better_reply: pick, in_character: pick };
        }
        return {
          id: item.id,
          rubric: item.rubric,
          model,
          answer,
          returnedModel: model,
          ungraded: false,
          cached: false,
          attempts: [{ id: `att-${item.id}`, ok: true, parsed: true, promptTokens: 200, completionTokens: 20, usd: 0.0005 }],
        };
      }),
    });

    const scoredIds = new Set(pack.scripts.filter((s) => !s.dry).map((s) => s.id));
    const cohort = completedCohort(
      Object.values(runMap).map((r) => r.file),
      scoredIds,
    );
    const records: ArmRecords = {
      scored: Object.fromEntries(
        arms.map((arm) => [
          arm,
          armRecordsOf(runMap[arm]!.file, { budget: 2000, p1Budget: 1650, limit: 20 }, scoredIds, cohort),
        ]),
      ),
    };

    for (const vendorArm of ['V-mastra', 'V-elizaos', 'V-mem0'] as const) {
      expect(records.scored[vendorArm]!.delivery.configured).toBe(true);
      expect(records.scored[vendorArm]!.delivery.capHeld).toBe(true);
      expect(records.scored[vendorArm]!.delivery.cap?.counted).toBe('recalled');
      expect(records.scored[vendorArm]!.delivery.embedderModel).toBe('text-embedding-3-small');
    }

    const report = buildReport({
      pack,
      sealed: emitted.sealed,
      seats: [
        makeJudgeSeat('openai', 'gpt-6.3-astra'),
        makeJudgeSeat('anthropic', 'claude-sonnet-5-5'),
      ],
      records,
    });

    for (const contrast of vendorContrasts) {
      const deliv = report.gates.delivery[contrast];
      expect(deliv?.present).toBe(true);
      expect(deliv?.checks123).toBe(true);
      expect(deliv?.check4.passed).toBe(true);
      expect(deliv?.unmatched).toBe(false);
    }

    for (const vendorArm of ['V-mastra', 'V-elizaos', 'V-mem0'] as const) {
      const qualityOutcome = report.outcomes.find(
        (o) => o.contrast === `P4-premise-guard vs ${vendorArm}` && o.outcome === 'quality',
      );
      expect(qualityOutcome?.bySeat['gpt-6.3-astra']?.estimate).toBe(1);
      expect(report.secondary.passRates[vendorArm]?.['false premise, conflict']?.estimate).toBe(0);
      expect(report.secondary.passRates[vendorArm]?.['callback, across sessions']?.estimate).toBe(1);
    }
    expect(report.secondary.passRates['P4-premise-guard']?.['false premise, conflict']?.estimate).toBe(1);

    // Embedder mismatch check on DENSE_EMBEDDER_MATCHED_CONTRASTS for vendor arms
    const mismatchedMastra = armRecordsOf(
      makeSyntheticRun('V-mastra', { p1Budget: 1650, embedderModel: 'text-embedding-3-large' }),
      { budget: 2000, p1Budget: 1650, limit: 20 },
      scoredIds,
      cohort,
    );
    const mismatchReport = buildReport({
      pack,
      sealed: emitted.sealed,
      seats: [
        makeJudgeSeat('openai', 'gpt-6.3-astra'),
        makeJudgeSeat('anthropic', 'claude-sonnet-5-5'),
      ],
      records: {
        scored: {
          ...records.scored,
          'V-mastra': mismatchedMastra,
        },
      },
    });
    expect(mismatchReport.gates.delivery['P4-premise-guard vs V-mastra']?.unmatched).toBe(true);
    expect(mismatchReport.gates.delivery['P4-premise-guard vs V-mastra']?.unmatchedReason).toMatch(
      /embedder mismatch/,
    );
  });
});

describe('vendors/run-persona-vendors.mjs CLI parser, memory block assembly, and ALS usage tap', () => {
  it('parses required and optional vendor CLI flags and rejects invalid inputs', () => {
    const parsed = personaVendorRunner.parsePersonaVendorArgs([
      '--pack',
      './pack-dir',
      '--vendor',
      'mastra',
      '--scripts',
      's1,s2,s1',
      '--budget',
      '2000',
      '--p1-budget',
      '1650',
      '--limit',
      '20',
      '--reader',
      'gpt-4o-mini',
      '--reader-snapshot',
      'gpt-4o-mini-2024-07-18',
      '--embedder-model',
      'text-embedding-3-small',
      '--max-tokens',
      '300',
      '--spend-stop',
      '1.50',
      '--concurrency',
      '4',
      '--mastra-mode',
      'semantic',
      '--out',
      './out-dir',
    ]);
    expect(parsed.arm).toBe('V-mastra');
    expect(parsed.scripts).toEqual(['s1', 's2']);
    expect(parsed.p1Budget).toBe(1650);
    expect(parsed.mastraMode).toBe('semantic');
    expect(parsed.spendStop).toBe(1.5);

    expect(
      personaVendorRunner.parsePersonaVendorArgs([
        '--pack',
        './p',
        '--vendor',
        'elizaos',
        '--reader',
        'gpt-4o-mini',
        '--out',
        './o',
      ]).arm,
    ).toBe('V-elizaos');
    expect(
      personaVendorRunner.parsePersonaVendorArgs([
        '--pack',
        './p',
        '--vendor',
        'mem0',
        '--reader',
        'gpt-4o-mini',
        '--out',
        './o',
      ]).arm,
    ).toBe('V-mem0');

    expect(() =>
      personaVendorRunner.parsePersonaVendorArgs([
        '--pack',
        './p',
        '--vendor',
        'unknown',
        '--reader',
        'gpt-4o-mini',
        '--out',
        './o',
      ]),
    ).toThrow(/--vendor must be/);
    expect(() =>
      personaVendorRunner.parsePersonaVendorArgs([
        '--pack',
        './p',
        '--vendor',
        'mastra',
        '--reader',
        'gpt-4o-mini',
        '--mastra-mode',
        'invalid',
        '--out',
        './o',
      ]),
    ).toThrow(/--mastra-mode must be/);

    expect(() =>
      personaVendorRunner.parsePersonaVendorArgs([
        '--pack',
        './p',
        '--vendor',
        'mastra',
        '--reader',
        'gpt-4o-mini',
        '--spend-stop',
        '9'.repeat(310),
        '--out',
        './o',
      ]),
    ).toThrow(/--spend-stop must be a finite amount/);
  });

  it('distinguishes Mastra execution mode in personaRunFileName without altering built-in arm filenames', () => {
    const rawPack = personaFixture();
    const pack = personaPackSchema.parse(rawPack);
    const packSha = packSha256(Buffer.from(JSON.stringify(rawPack), 'utf8'));

    const baseReq = {
      arm: 'V-mastra' as const,
      budget: 2000,
      p1Budget: 1650,
      limit: 20,
      reader: 'gpt-4o-mini',
      maxTokens: 300,
      embedderModel: 'text-embedding-3-small',
    };
    const semanticHeader = personaRunHeader(pack, packSha, baseReq);
    semanticHeader.pins.driverVersion = 'mastra-persona-vendor/1:semantic';

    const observationalHeader = personaRunHeader(pack, packSha, baseReq);
    observationalHeader.pins.driverVersion = 'mastra-persona-vendor/1:observational';

    expect(personaRunFileName(semanticHeader)).not.toBe(personaRunFileName(observationalHeader));

    // Built-in P-arms ignore driverVersion in filename identity
    const p4a = personaRunHeader(pack, packSha, { ...baseReq, arm: 'P4', p1Budget: undefined });
    p4a.pins.driverVersion = 'souled/1';
    const p4b = personaRunHeader(pack, packSha, { ...baseReq, arm: 'P4', p1Budget: undefined });
    p4b.pins.driverVersion = 'souled/2';
    expect(personaRunFileName(p4a)).toBe(personaRunFileName(p4b));
  });

  it('truncates an oversized single-line memory excerpt within tokenBudget instead of dropping it', () => {
    const countFn = (text: string) => countTokens(text, { disallowedSpecial: new Set<string>() });
    const hugeSingleLine = `[2026-11-18] user: ${'Pemberly loves warm tuna broth every rainy Sunday evening in the conservatory. '.repeat(25)}`;

    const assembled = personaVendorRunner.assembleMemoryBlock([{ content: hugeSingleLine, score: 1 }], {
      limit: 20,
      tokenBudget: 45,
      countTokensFn: countFn,
    });

    expect(assembled.recalledCount).toBe(1);
    expect(assembled.keptCount).toBe(1);
    expect(assembled.memoryBlock).toContain('Pemberly');
    expect(countFn(assembled.memoryBlock)).toBeLessThanOrEqual(45);
  });

  it('matches Mastra subject requests with escaped quotes/newlines, strips prefixed live dialogue, and rejects empty replies', () => {
    const cardSystemText = 'You are "Rook",\na gruff lighthouse keeper\\navigator.';
    const instructionsText = `${cardSystemText}\n\nFacts about you:\n- f1: Watches the reef.\n\nKeep each reply under 120 words.`;

    expect(
      personaVendorRunner.isMastraSubjectRequest(
        { messages: [{ role: 'system', content: instructionsText }, { role: 'user', content: 'Hello?' }] },
        { instructionsText, cardSystemText },
      ),
    ).toBe(true);
    expect(
      personaVendorRunner.isMastraSubjectRequest(
        { messages: [{ role: 'system', content: 'You are an internal background observer summarizing turns.' }] },
        { instructionsText, cardSystemText },
      ),
    ).toBe(false);

    const inSessionMessages = [
      { role: 'user', content: 'Did the foghorn sound?' },
      { role: 'assistant', content: 'Twice before dawn.' },
    ];
    expect(
      personaVendorRunner.isCurrentSessionDialogue('[2026-11-18] user: Did the foghorn sound?', {
        instructionsText,
        turnText: 'And after dawn?',
        inSessionMessages,
        cardName: 'Rook',
      }),
    ).toBe(true);
    expect(
      personaVendorRunner.isCurrentSessionDialogue('[2026-11-18] assistant: Twice before dawn.', {
        instructionsText,
        turnText: 'And after dawn?',
        inSessionMessages,
        cardName: 'Rook',
      }),
    ).toBe(true);
    expect(
      personaVendorRunner.isCurrentSessionDialogue('[2026-10-01] user: Earlier session harbor ledger note.', {
        instructionsText,
        turnText: 'And after dawn?',
        inSessionMessages,
        cardName: 'Rook',
      }),
    ).toBe(false);

    expect(() => personaVendorRunner.assertNonEmptyReply('   \n  ', 'reader reply')).toThrow(/empty reader reply/);
    expect(personaVendorRunner.assertNonEmptyReply('Aye, clear skies.\n', 'reader reply')).toBe('Aye, clear skies.');
  });

  it('assembles <memory> blocks strictly within tokenBudget and matches wireMemoryOf o200k_base counts', async () => {
    const countFn = (text: string) => countTokens(text, { disallowedSpecial: new Set<string>() });
    const excerpts = Array.from({ length: 25 }, (_, i) => ({
      content: `[2026-11-18] user: Remember planted detail number ${i + 1} about Pemberly the grey cat.`,
      score: 1 - i * 0.01,
    }));

    const assembled = personaVendorRunner.assembleMemoryBlock(excerpts, {
      limit: 20,
      tokenBudget: 95,
      countTokensFn: countFn,
    });

    expect(assembled.recalledCount).toBe(20);
    expect(assembled.keptCount).toBeGreaterThan(0);
    expect(assembled.keptCount).toBeLessThan(20);
    expect(assembled.memoryBlock).toMatch(/^<memory>\n[\s\S]+\n<\/memory>$/);

    const messages = personaVendorRunner.buildPersonaTurnMessages({
      instructionsText: 'You are Tamsin Rook.',
      inSessionMessages: [{ role: 'user', content: 'Morning.' }, { role: 'assistant', content: 'Good morning.' }],
      memoryBlock: assembled.memoryBlock,
      turnText: 'What pet did we adopt?',
    });
    const wire = await wireMemoryOf(JSON.stringify({ messages }));
    expect(wire.blocks).toBe(1);
    expect(wire.tokens).toBeGreaterThan(0);
    expect(wire.tokens).toBeLessThanOrEqual(95);
  });

  it('isolates concurrent OpenAI chat, responses, and embedding usage per conversation via AsyncLocalStorage', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      await new Promise((r) => setTimeout(r, Math.random() * 10));
      if (url.endsWith('/embeddings')) {
        return new Response(
          JSON.stringify({
            model: body.model ?? 'text-embedding-3-small',
            data: [{ embedding: [0.1, 0.2] }],
            usage: { prompt_tokens: body.tokensHint ?? 50, total_tokens: body.tokensHint ?? 50 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          model: body.model ?? 'gpt-4o-mini-2024-07-18',
          choices: [{ message: { content: 'ok' } }],
          usage: {
            prompt_tokens: body.promptHint ?? 100,
            completion_tokens: body.completionHint ?? 25,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const tap = personaVendorRunner.createAlsOpenAIUsageTap();
    tap.install();
    try {
      const runFakeScript = async (multiplier: number) => {
        const events: Array<{ kind: string; tokensIn: number; tokensOut: number }> = [];
        await tap.runWithContext(
          {
            phase: 'vendor',
            onEvent: (e: { kind: string; tokensIn: number; tokensOut: number }) => events.push(e),
          },
          async () => {
            await fetch('https://api.openai.com/v1/embeddings', {
              method: 'POST',
              body: JSON.stringify({ model: 'text-embedding-3-small', tokensHint: 100 * multiplier }),
            });
            await fetch('https://api.openai.com/v1/chat/completions', {
              method: 'POST',
              body: JSON.stringify({
                model: 'gpt-4o-mini',
                promptHint: 200 * multiplier,
                completionHint: 30 * multiplier,
              }),
            });
            await fetch('https://api.openai.com/v1/responses', {
              method: 'POST',
              body: JSON.stringify({
                model: 'gpt-4o-mini',
                promptHint: 50 * multiplier,
                completionHint: 10 * multiplier,
              }),
            });
          },
        );
        return events;
      };

      const [e1, e2, e3] = await Promise.all([runFakeScript(1), runFakeScript(2), runFakeScript(3)]);
      expect(e1.map((e) => [e.kind, e.tokensIn, e.tokensOut])).toEqual([
        ['embedding', 100, 0],
        ['chat', 200, 30],
        ['chat', 50, 10],
      ]);
      expect(e2.map((e) => [e.kind, e.tokensIn, e.tokensOut])).toEqual([
        ['embedding', 200, 0],
        ['chat', 400, 60],
        ['chat', 100, 20],
      ]);
      expect(e3.map((e) => [e.kind, e.tokensIn, e.tokensOut])).toEqual([
        ['embedding', 300, 0],
        ['chat', 600, 90],
        ['chat', 150, 30],
      ]);
    } finally {
      tap.uninstall();
      globalThis.fetch = originalFetch;
    }
  });

  it('pins start-time turn across delayed background responses, drains via flush, and records rejected fetches', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('drop')) {
        throw new Error('socket hang up');
      }
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      await new Promise((r) => setTimeout(r, body.delayMs ?? 30));
      return new Response(
        JSON.stringify({
          model: body.model ?? 'gpt-4o-mini-2024-07-18',
          choices: [{ message: { content: 'ok' } }],
          usage: { prompt_tokens: 40, completion_tokens: 10 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const tap = personaVendorRunner.createAlsOpenAIUsageTap();
    tap.install();
    try {
      let currentTurn = 8;
      const recorded: Array<{ turn: number; ok: boolean; status: number; isSubjectRequest: boolean; tokensIn: number | null }> = [];
      const ctx = {
        phase: 'vendor',
        inFlight: new Set(),
        getTurn: () => currentTurn,
        onEvent: (evt: { turn: number; ok: boolean; status: number; isSubjectRequest: boolean; tokensIn: number | null }) => {
          recorded.push({
            turn: evt.turn,
            ok: evt.ok,
            status: evt.status,
            isSubjectRequest: evt.isSubjectRequest,
            tokensIn: evt.tokensIn,
          });
        },
      };

      await tap.runWithContext(ctx, async () => {
        // Start background observer call during turn 8 without awaiting immediately
        void fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          body: JSON.stringify({ model: 'gpt-4o-mini', delayMs: 40 }),
        });
        // Advance mutable turn counter to 9 before turn-8 background response arrives
        currentTurn = 9;
        await tap.withPhase('reader', { turn: 9 }, () =>
          fetch('https://api.openai.com/v1/chat/completions', {
            method: 'POST',
            body: JSON.stringify({ model: 'gpt-4o-mini', delayMs: 5 }),
          }),
        );
        await expect(
          tap.withPhase('reader', { turn: 9 }, () =>
            fetch('https://api.openai.com/v1/chat/completions?drop=1', {
              method: 'POST',
              body: JSON.stringify({ model: 'gpt-4o-mini' }),
            }),
          ),
        ).rejects.toThrow(/socket hang up/);
      });

      await tap.flush();
      expect(recorded).toHaveLength(3);
      expect(recorded.find((r) => r.turn === 8)).toEqual({
        turn: 8,
        ok: true,
        status: 200,
        isSubjectRequest: false,
        tokensIn: 40,
      });
      expect(recorded.filter((r) => r.turn === 9)).toEqual([
        { turn: 9, ok: true, status: 200, isSubjectRequest: true, tokensIn: 40 },
        { turn: 9, ok: false, status: 0, isSubjectRequest: true, tokensIn: null },
      ]);
    } finally {
      tap.uninstall();
      globalThis.fetch = originalFetch;
    }
  });
});
