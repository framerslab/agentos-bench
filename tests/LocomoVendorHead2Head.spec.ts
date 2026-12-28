/**
 * @file LocomoVendorHead2Head.spec.ts
 * @description Offline unit tests for the LoCoMo 4-vendor head-to-head parser,
 * stratified sampler, statistical helpers, CLI flag validation, and primary-source
 * competitor leaderboard entries.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadLocomoDataset } from '../src/benchmarks/locomo/dataset.js';
import { exactMcNemarPValue } from '../src/core/metrics/computePairedMcNemar.js';
import { bestPublished, COMPETITOR_NUMBERS } from '../src/reporting/competitor-numbers.js';
// @ts-expect-error - plain ESM module outside tsconfig rootDir
import * as locomoShared from '../vendors/_shared/locomo.mjs';
// @ts-expect-error - plain ESM module outside tsconfig rootDir
import * as locomoRunner from '../vendors/run-locomo-vendors.mjs';

function buildTenConversationFixture() {
  return Array.from({ length: 10 }, (_, convIdx) => {
    const sampleId = `conv-${26 + convIdx}`;
    const qa: Array<Record<string, unknown>> = [];

    for (let cat = 1; cat <= 5; cat += 1) {
      // Mirror upstream conv-30 having zero category-3 (temporal) questions.
      const countForCat = convIdx === 1 && cat === 3 ? 0 : 6;
      for (let q = 0; q < countForCat; q += 1) {
        if (cat === 3 && q === 0) {
          qa.push({
            question: `How many days elapsed in ${sampleId} item ${q}?`,
            answer: 14 + convIdx,
            category: 3,
            evidence: ['D1:1', 'D2:1'],
          });
        } else if (cat === 2 && q === 0) {
          qa.push({
            question: `Which cities were visited in ${sampleId} item ${q}?`,
            answer: ['Seattle', 'Portland'],
            category: 2,
            evidence: ['D1:2', 'D2:2'],
          });
        } else if (cat === 5) {
          qa.push({
            question: `Unanswerable trap ${q} in ${sampleId}?`,
            category: 5,
            adversarial_answer: `Trap claim ${q}`,
            evidence: ['D1:1'],
          });
        } else {
          qa.push({
            question: `Question cat=${cat} q=${q} in ${sampleId}?`,
            answer: `Answer-${sampleId}-c${cat}-q${q}`,
            category: cat,
            evidence: ['D1:1'],
          });
        }
      }
    }

    return {
      sample_id: sampleId,
      conversation: {
        session_2_date_time: '3:15 pm on 12 May, 2023',
        session_2: [
          {
            speaker: 'Assistant_Bot',
            dia_id: 'D2:1',
            text: `Second session update for ${sampleId}.`,
          },
          {
            speaker: 'Caroline',
            dia_id: 'D2:2',
            img_url: ['https://example.com/photo.jpg'],
            blip_caption: 'a photo of a mural',
            text: `Photo turn in ${sampleId}.`,
          },
        ],
        session_1_date_time: '1:56 pm on 8 May, 2023',
        session_1: [
          {
            speaker: 'Caroline',
            dia_id: 'D1:1',
            text: `First session opening in ${sampleId}.`,
          },
          {
            speaker: 'Melanie',
            dia_id: 'D1:2',
            text: `Reply in ${sampleId}.`,
          },
        ],
      },
      qa,
    };
  });
}

describe('vendors/_shared/locomo.mjs', () => {
  it('maps LoCoMo category numbers and slugs to LongMemEval judge rubrics', () => {
    expect(locomoShared.LOCOMO_CATEGORY_NAMES).toEqual({
      1: 'single-hop',
      2: 'multi-hop',
      3: 'temporal',
      4: 'open-domain',
      5: 'adversarial',
    });

    expect(locomoShared.remapLocomoCategoryToRubric('temporal')).toBe('temporal-reasoning');
    expect(locomoShared.remapLocomoCategoryToRubric('adversarial')).toBe('abstention');
    expect(locomoShared.remapLocomoCategoryToRubric('single-hop')).toBe('multi-session');
    expect(locomoShared.remapLocomoCategoryToRubric('multi-hop')).toBe('multi-session');
    expect(locomoShared.remapLocomoCategoryToRubric('open-domain')).toBe('multi-session');
  });

  it('parses LoCoMo natural-language session dates into UTC Date objects', () => {
    const dtPm = locomoShared.parseLocomoSessionDate('1:56 pm on 8 May, 2023') as Date;
    expect(dtPm.toISOString()).toBe('2023-05-08T13:56:00.000Z');

    const dtMidnight = locomoShared.parseLocomoSessionDate('12:05 am on 1 January, 2024') as Date;
    expect(dtMidnight.toISOString()).toBe('2024-01-01T00:05:00.000Z');

    const dtNoon = locomoShared.parseLocomoSessionDate('12:30 pm on 20 October, 2022') as Date;
    expect(dtNoon.toISOString()).toBe('2022-10-20T12:30:00.000Z');
  });

  it('parses numeric answers, array answers, image-list turns, and category-5 abstention matching dataset.ts 1:1', async () => {
    const fixture = buildTenConversationFixture();
    const parsed = locomoShared.parseLocomoConversations(fixture) as {
      conversations: Array<{
        conversationId: string;
        sessions: Array<{
          sessionId: string;
          date: string;
          turns: Array<{ role: string; content: string }>;
        }>;
        qaCases: Array<{
          id: string;
          conversationId: string;
          type: string;
          rubricType: string;
          category: number;
          question: string;
          expected: string;
          evidence: string[];
          abstention: boolean;
        }>;
      }>;
      allCases: Array<{
        id: string;
        conversationId: string;
        type: string;
        rubricType: string;
        category: number;
        question: string;
        expected: string;
        abstention: boolean;
      }>;
    };

    expect(parsed.conversations).toHaveLength(10);
    // 9 conversations * 30 QA + 1 conversation * 24 QA = 294 QA total
    expect(parsed.allCases).toHaveLength(294);

    // Sessions must be sorted numerically (session_1 before session_2) and keep array img_url turns
    const firstConv = parsed.conversations[0]!;
    expect(firstConv.sessions.map((s) => s.sessionId)).toEqual(['session_1', 'session_2']);
    expect(firstConv.sessions[1]!.turns).toHaveLength(2);
    expect(firstConv.sessions[1]!.turns[0]!.role).toBe('assistant');
    expect(firstConv.sessions[1]!.turns[1]!.role).toBe('user');
    expect(firstConv.sessions[1]!.turns[1]!.content).toContain('Photo turn in conv-26.');

    // Check numeric answer coercion, array answer coercion, and category-5 adversarial abstention
    const numericTemporal = firstConv.qaCases.find((q) => q.category === 3)!;
    expect(numericTemporal.expected).toBe('14');
    expect(numericTemporal.type).toBe('temporal');
    expect(numericTemporal.rubricType).toBe('temporal-reasoning');
    expect(numericTemporal.abstention).toBe(false);

    const arrayMultiHop = firstConv.qaCases.find((q) => q.category === 2)!;
    expect(arrayMultiHop.expected).toBe('Seattle / Portland');
    expect(arrayMultiHop.type).toBe('multi-hop');
    expect(arrayMultiHop.rubricType).toBe('multi-session');

    const adversarialCase = firstConv.qaCases.find((q) => q.category === 5)!;
    expect(adversarialCase.expected).toBe('Trap claim 0');
    expect(adversarialCase.type).toBe('adversarial');
    expect(adversarialCase.rubricType).toBe('abstention');
    expect(adversarialCase.abstention).toBe(true);

    // Verify 1:1 parity against src/benchmarks/locomo/dataset.ts loadLocomoDataset
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'locomo-parity-'));
    try {
      await fs.mkdir(path.join(tmpDir, 'locomo'), { recursive: true });
      await fs.writeFile(
        path.join(tmpDir, 'locomo', 'locomo10.json'),
        JSON.stringify(fixture),
        'utf8',
      );
      const tsCases = await loadLocomoDataset(tmpDir);
      expect(tsCases).toHaveLength(parsed.allCases.length);
      for (let i = 0; i < tsCases.length; i += 1) {
        const tsCase = tsCases[i]!;
        const mjsCase = parsed.allCases[i]!;
        expect(mjsCase.id).toBe(tsCase.id);
        expect(mjsCase.type).toBe(tsCase.type);
        expect(mjsCase.question).toBe(tsCase.question);
        expect(mjsCase.expected).toBe(tsCase.expected);
        expect(mjsCase.abstention).toBe(Boolean(tsCase.metadata?.abstention));
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('selects deterministic, category-balanced and conversation-balanced stratified slices', () => {
    const fixture = buildTenConversationFixture();
    const { conversations, allCases } = locomoShared.parseLocomoConversations(fixture);

    const sliceA = locomoShared.selectStratifiedLocomoSlice(conversations, {
      perCategory: 20,
      seed: 20261228,
      full: false,
    }) as Array<{ id: string; type: string; conversationId: string }>;
    const sliceB = locomoShared.selectStratifiedLocomoSlice(conversations, {
      perCategory: 20,
      seed: 20261228,
      full: false,
    }) as Array<{ id: string; type: string; conversationId: string }>;
    const sliceDifferentSeed = locomoShared.selectStratifiedLocomoSlice(conversations, {
      perCategory: 20,
      seed: 99,
      full: false,
    }) as Array<{ id: string; type: string; conversationId: string }>;

    expect(sliceA).toHaveLength(100);
    expect(sliceA.map((c) => c.id)).toEqual(sliceB.map((c) => c.id));
    expect(sliceA.map((c) => c.id)).not.toEqual(sliceDifferentSeed.map((c) => c.id));
    expect(new Set(sliceA.map((c) => c.id)).size).toBe(100);

    // Every one of the 5 categories gets exactly 20 questions (even category 3 where conv-27 had 0)
    for (const slug of ['single-hop', 'multi-hop', 'temporal', 'open-domain', 'adversarial']) {
      expect(sliceA.filter((c) => c.type === slug)).toHaveLength(20);
    }

    // All 10 conversations are represented evenly across the slice
    const representedConvs = new Set(sliceA.map((c) => c.conversationId));
    expect(representedConvs.size).toBe(10);
    for (const conv of conversations) {
      const nForConv = sliceA.filter((c) => c.conversationId === conv.conversationId).length;
      // conv-27 has 0 temporal questions so it gets 4*2 = 8; the other 9 get 10 or 11
      expect(nForConv).toBeGreaterThanOrEqual(8);
      expect(nForConv).toBeLessThanOrEqual(11);
    }

    const fullSlice = locomoShared.selectStratifiedLocomoSlice(conversations, {
      perCategory: 20,
      seed: 20261228,
      full: true,
    });
    expect(fullSlice).toHaveLength(allCases.length);
  });

  it('computes accurate Wilson 95% confidence intervals, bootstrap CIs, and exact paired McNemar p-values', () => {
    const w19of20 = locomoShared.wilsonInterval95(19, 20);
    expect(w19of20.proportion).toBeCloseTo(0.95, 6);
    expect(w19of20.lower).toBeCloseTo(0.76387, 4);
    expect(w19of20.upper).toBeCloseTo(0.99112, 4);

    const wZero = locomoShared.wilsonInterval95(0, 0);
    expect(wZero).toMatchObject({ proportion: 0, lower: 0, upper: 0 });

    const boot1 = locomoShared.bootstrapAccuracyCI([1, 1, 1, 0, 1, 0, 1, 1, 1, 1], {
      resamples: 2000,
      seed: 42,
    });
    const boot2 = locomoShared.bootstrapAccuracyCI([1, 1, 1, 0, 1, 0, 1, 1, 1, 1], {
      resamples: 2000,
      seed: 42,
    });
    expect(boot1.value).toBeCloseTo(0.8, 6);
    expect(boot1.ciLo).toBe(boot2.ciLo);
    expect(boot1.ciHi).toBe(boot2.ciHi);
    expect(boot1.ciLo).toBeLessThanOrEqual(0.8);
    expect(boot1.ciHi).toBeGreaterThanOrEqual(0.8);

    // Parallel boolean arrays: b = 10 (A pass, B fail), c = 2 (A fail, B pass), 8 concordant
    const pairsA = [
      ...Array(10).fill(true),
      ...Array(2).fill(false),
      ...Array(5).fill(true),
      ...Array(3).fill(false),
    ];
    const pairsB = [
      ...Array(10).fill(false),
      ...Array(2).fill(true),
      ...Array(5).fill(true),
      ...Array(3).fill(false),
    ];
    const mcnemar = locomoShared.pairedMcNemarExactP(pairsA, pairsB);
    expect(mcnemar.b).toBe(10);
    expect(mcnemar.c).toBe(2);
    expect(mcnemar.discordant).toBe(12);
    expect(mcnemar.totalPaired).toBe(20);
    expect(mcnemar.pValue).toBeCloseTo(exactMcNemarPValue(10, 2), 10);
    expect(mcnemar.significant).toBe(true);

    // Keyed { caseId, passed } records and tie case (b = c = 3 -> p = 1)
    const tie = locomoShared.pairedMcNemarExactP(
      [
        { caseId: '1', passed: true },
        { caseId: '2', passed: true },
        { caseId: '3', passed: true },
        { caseId: '4', passed: false },
        { caseId: '5', passed: false },
        { caseId: '6', passed: false },
      ],
      [
        { caseId: '1', passed: false },
        { caseId: '2', passed: false },
        { caseId: '3', passed: false },
        { caseId: '4', passed: true },
        { caseId: '5', passed: true },
        { caseId: '6', passed: true },
      ],
    );
    expect(tie.b).toBe(3);
    expect(tie.c).toBe(3);
    expect(tie.pValue).toBe(1);
    expect(tie.significant).toBe(false);
  });

  it('validates CLI arguments for vendors/run-locomo-vendors.mjs and COMPETITOR_NUMBERS.locomo citations', () => {
    const defaults = locomoRunner.parseLocomoVendorArgs([]);
    expect(defaults).toMatchObject({
      dataset: 'data/locomo/locomo10.json',
      output: 'results/2026-12/locomo-vendor-head2head.json',
      runsDir: 'results/runs/locomo-head2head',
      perCategory: 20,
      full: false,
      reader: 'gpt-4o-2024-08-06',
      fastReader: 'gpt-4o-mini-2024-07-18',
      embedder: 'text-embedding-3-small',
      topK: 20,
      strictJudge: 'gpt-4o-2024-08-06',
      lenientJudge: 'gpt-4o-mini-2024-07-18',
      fprProbes: 50,
      concurrency: 5,
      maxUsd: 8.0,
      seed: 20261228,
    });

    const custom = locomoRunner.parseLocomoVendorArgs([
      '--full',
      '--top-k',
      '15',
      '--max-usd',
      '5.5',
      '--fast-reader',
      'none',
    ]);
    expect(custom.full).toBe(true);
    expect(custom.topK).toBe(15);
    expect(custom.maxUsd).toBe(5.5);
    expect(custom.fastReader).toBeNull();

    expect(() => locomoRunner.parseLocomoVendorArgs(['--top-k', '0'])).toThrow(/--top-k/);
    expect(() => locomoRunner.parseLocomoVendorArgs(['--unknown-flag'])).toThrow(/Unknown CLI flag/);

    const locomoCompetitors = COMPETITOR_NUMBERS.locomo;
    expect(locomoCompetitors.length).toBeGreaterThanOrEqual(2);
    expect(
      locomoCompetitors.some(
        (c) => c.accuracy === 0.669 && c.source === 'https://arxiv.org/abs/2504.19413',
      ),
    ).toBe(true);
    expect(
      locomoCompetitors.some(
        (c) => c.accuracy === 0.751 && c.source === 'https://arxiv.org/abs/2501.13956',
      ),
    ).toBe(true);
    expect(bestPublished('locomo')?.accuracy).toBe(0.751);
  });
});
