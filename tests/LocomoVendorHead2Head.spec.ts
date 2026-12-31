/**
 * @file LocomoVendorHead2Head.spec.ts
 * @description Offline tests for the LoCoMo head-to-head with five systems,
 * stratified sampler, statistical helpers, CLI flag validation, and primary-source
 * competitor leaderboard entries.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadLocomoDataset } from '../src/benchmarks/locomo/dataset.js';
import { exactMcNemarPValue } from '../src/core/metrics/computePairedMcNemar.js';
import { bestPublished, COMPETITOR_NUMBERS } from '../src/reporting/competitor-numbers.js';
// @ts-expect-error - plain ESM module outside tsconfig rootDir
import * as locomoShared from '../vendors/_shared/locomo.mjs';
// @ts-expect-error - plain ESM module outside tsconfig rootDir
import * as vendorHarness from '../vendors/_shared/harness.mjs';
// @ts-expect-error - plain ESM module outside tsconfig rootDir
import * as locomoRunner from '../vendors/run-locomo-vendors.mjs';

function buildTenConversationFixture() {
  return Array.from({ length: 10 }, (_, convIdx) => {
    const sampleId = `conv-${26 + convIdx}`;
    const qa: Array<Record<string, unknown>> = [];

    for (let cat = 1; cat <= 5; cat += 1) {
      // Mirror upstream conv-30 having zero category-3 (open-domain) questions.
      const countForCat = convIdx === 1 && cat === 3 ? 0 : 6;
      for (let q = 0; q < countForCat; q += 1) {
        if (cat === 2 && q === 0) {
          qa.push({
            question: `How many days elapsed in ${sampleId} item ${q}?`,
            answer: 14 + convIdx,
            category: 2,
            evidence: ['D1:1; D2:1'],
          });
        } else if (cat === 1 && q === 0) {
          qa.push({
            question: `Which cities were visited in ${sampleId} item ${q}?`,
            answer: ['Seattle', 'Portland'],
            category: 1,
            evidence: ['d1: 2  D2:2'],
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

it('matches the LoCoMo leaderboard and summary to the receipt by strict score', async () => {
  const results = new URL('../results/', import.meta.url);
  const receipt = JSON.parse(
    await fs.readFile(new URL('2026-12/locomo-vendor-head2head.json', results), 'utf8'),
  ) as {
    dataset: { selectedQuestions: number };
    systems: Record<
      string,
      { strictPassed: number; strictAccuracyPct: number; totalQuestions: number }
    >;
  };
  const names: Record<string, string> = {
    mastra_semantic_recall: 'Mastra',
    agentos_cognitive_hybrid: 'AgentOS',
    elizaos_memory_runtime: 'ElizaOS',
    agentmemory_rohitg00: 'agentmemory (rohitg00)',
    mem0_oss_memory: 'Mem0',
  };
  expect(Object.keys(receipt.systems).sort()).toEqual(Object.keys(names).sort());
  const ranked = Object.entries(receipt.systems).sort(
    ([, a], [, b]) => b.strictPassed - a.strictPassed,
  );
  const board = await fs.readFile(new URL('LEADERBOARD.md', results), 'utf8');
  const summary = board
    .split(/\r?\n/)
    .find((line) => line.startsWith('| [LoCoMo with five systems]'));
  const counts = ranked.map(([id, system]) => `${names[id]} ${system.strictPassed}`);
  expect(summary).toContain(
    `Strict passes out of ${receipt.dataset.selectedQuestions} — ${counts.join(', ')}.`,
  );

  const section = board.split('## LoCoMo with five systems')[1]?.split('\n## ')[0];
  const rows = section
    ?.split(/\r?\n/)
    .filter((line) => line.startsWith('|'))
    .slice(2)
    .map((line) => {
      const [, name, score] = line.split('|');
      return [name.trim(), score.trim()];
    });
  expect(rows).toEqual(
    ranked.map(([id, system]) => [
      names[id],
      `${system.strictAccuracyPct}% (${system.strictPassed}/${system.totalQuestions})`,
    ]),
  );
});

describe('vendors/_shared/locomo.mjs', () => {
  it('maps all 5 raw LoCoMo category numbers and ordered slugs to upstream names and LongMemEval judge rubrics', () => {
    expect(locomoShared.LOCOMO_CATEGORY_NAMES).toEqual({
      1: 'multi-hop',
      2: 'temporal',
      3: 'open-domain',
      4: 'single-hop',
      5: 'adversarial',
    });
    expect(locomoShared.LOCOMO_CATEGORY_IDS).toEqual([1, 2, 3, 4, 5]);
    expect(locomoShared.LOCOMO_CATEGORY_SLUGS).toEqual([
      'multi-hop',
      'temporal',
      'open-domain',
      'single-hop',
      'adversarial',
    ]);

    expect(locomoShared.remapLocomoCategoryToRubric('multi-hop')).toBe('multi-session');
    expect(locomoShared.remapLocomoCategoryToRubric('temporal')).toBe('temporal-reasoning');
    expect(locomoShared.remapLocomoCategoryToRubric('open-domain')).toBe('multi-session');
    expect(locomoShared.remapLocomoCategoryToRubric('single-hop')).toBe('multi-session');
    expect(locomoShared.remapLocomoCategoryToRubric('adversarial')).toBe('abstention');
  });

  it('parses LoCoMo natural-language session dates into UTC Date objects', () => {
    const dtPm = locomoShared.parseLocomoSessionDate('1:56 pm on 8 May, 2023') as Date;
    expect(dtPm.toISOString()).toBe('2023-05-08T13:56:00.000Z');

    const dtMidnight = locomoShared.parseLocomoSessionDate('12:05 am on 1 January, 2024') as Date;
    expect(dtMidnight.toISOString()).toBe('2024-01-01T00:05:00.000Z');

    const dtNoon = locomoShared.parseLocomoSessionDate('12:30 pm on 20 October, 2022') as Date;
    expect(dtNoon.toISOString()).toBe('2022-10-20T12:30:00.000Z');
  });

  it('parses numeric answers, array answers, diaId provenance, combined evidence, and category-5 abstention matching dataset.ts 1:1', async () => {
    const fixture = buildTenConversationFixture();
    const parsed = locomoShared.parseLocomoConversations(fixture) as {
      conversations: Array<{
        conversationId: string;
        sessions: Array<{
          sessionId: string;
          date: string;
          turns: Array<{ role: string; content: string; diaId?: string }>;
        }>;
        qaCases: Array<{
          id: string;
          conversationId: string;
          type: string;
          rubricType: string;
          category: number;
          question: string;
          expected: string;
          adversarialAnswer?: string;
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
        adversarialAnswer?: string;
        evidence: string[];
        abstention: boolean;
      }>;
    };

    expect(parsed.conversations).toHaveLength(10);
    // 9 conversations * 30 QA + 1 conversation * 24 QA = 294 QA total
    expect(parsed.allCases).toHaveLength(294);

    // Sessions must be sorted numerically (session_1 before session_2), keep array img_url turns, and preserve diaId without mutating content
    const firstConv = parsed.conversations[0]!;
    expect(firstConv.sessions.map((s) => s.sessionId)).toEqual(['session_1', 'session_2']);
    expect(firstConv.sessions[0]!.turns[0]!.diaId).toBe('D1:1');
    expect(firstConv.sessions[0]!.turns[0]!.content).toBe(
      'Caroline: First session opening in conv-26.',
    );
    expect(firstConv.sessions[1]!.turns).toHaveLength(2);
    expect(firstConv.sessions[1]!.turns[0]!.role).toBe('assistant');
    expect(firstConv.sessions[1]!.turns[0]!.diaId).toBe('D2:1');
    expect(firstConv.sessions[1]!.turns[1]!.role).toBe('user');
    expect(firstConv.sessions[1]!.turns[1]!.content).toContain('Photo turn in conv-26.');

    // Check independent literal mappings for all 5 raw category IDs + combined evidence normalization
    const arrayMultiHop = firstConv.qaCases.find((q) => q.category === 1)!;
    expect(arrayMultiHop.expected).toBe('Seattle / Portland');
    expect(arrayMultiHop.type).toBe('multi-hop');
    expect(arrayMultiHop.rubricType).toBe('multi-session');
    expect(arrayMultiHop.evidence).toEqual(['D1:2', 'D2:2']);

    const numericTemporal = firstConv.qaCases.find((q) => q.category === 2)!;
    expect(numericTemporal.expected).toBe('14');
    expect(numericTemporal.type).toBe('temporal');
    expect(numericTemporal.rubricType).toBe('temporal-reasoning');
    expect(numericTemporal.evidence).toEqual(['D1:1', 'D2:1']);
    expect(numericTemporal.abstention).toBe(false);

    const openDomainCase = firstConv.qaCases.find((q) => q.category === 3)!;
    expect(openDomainCase.type).toBe('open-domain');
    expect(openDomainCase.rubricType).toBe('multi-session');

    const singleHopCase = firstConv.qaCases.find((q) => q.category === 4)!;
    expect(singleHopCase.type).toBe('single-hop');
    expect(singleHopCase.rubricType).toBe('multi-session');

    const adversarialCase = firstConv.qaCases.find((q) => q.category === 5)!;
    expect(adversarialCase.adversarialAnswer).toBe('Trap claim 0');
    expect(adversarialCase.expected).toBe(
      'Unanswerable adversarial question (false-premise distractor in conversation: "Trap claim 0"); any response that abstains, states the information is not mentioned, or identifies the misattribution is CORRECT',
    );
    expect(adversarialCase.type).toBe('adversarial');
    expect(adversarialCase.rubricType).toBe('abstention');
    expect(adversarialCase.abstention).toBe(true);

    // Malformed / combined evidence helper test
    expect(
      locomoShared.normalizeLocomoEvidence(['D1:3; D2:4', 'd8: 6  D9:17, bad_ref']),
    ).toEqual({
      evidence: ['D1:3', 'D2:4', 'D8:6', 'D9:17'],
      unresolvedEvidence: ['bad_ref'],
    });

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
        expect(mjsCase.evidence).toEqual(tsCase.metadata?.evidence);
        expect(mjsCase.adversarialAnswer).toBe(tsCase.metadata?.adversarialAnswer);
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
      // conv-27 has 0 category-3 (open-domain) questions so it gets 4*2 = 8; the other 9 get 10 or 11
      expect(nForConv).toBeGreaterThanOrEqual(8);
      expect(nForConv).toBeLessThanOrEqual(11);
    }

    // FPR probe selection preserves numeric category bucket order [1..5] (10 probes per category)
    const probesA = locomoShared.selectStratifiedFprProbes(sliceA, {
      maxProbes: 50,
      seed: 20261229,
    }) as Array<{ id: string; type: string; category: number }>;
    const probesB = locomoShared.selectStratifiedFprProbes(sliceA, {
      maxProbes: 50,
      seed: 20261229,
    }) as Array<{ id: string; type: string; category: number }>;
    expect(probesA).toHaveLength(50);
    expect(probesA.map((p) => p.id)).toEqual(probesB.map((p) => p.id));
    expect(probesA.slice(0, 5).map((p) => p.category)).toEqual([1, 2, 3, 4, 5]);
    for (const slug of ['multi-hop', 'temporal', 'open-domain', 'single-hop', 'adversarial']) {
      expect(probesA.filter((p) => p.type === slug)).toHaveLength(10);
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

  it('pins @framers/agentos@0.27.1 in isolated vendors/agentos/package.json without altering root 0.21.9', async () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const [vendorPkgRaw, rootPkgRaw] = await Promise.all([
      fs.readFile(path.join(repoRoot, 'vendors', 'agentos', 'package.json'), 'utf8'),
      fs.readFile(path.join(repoRoot, 'package.json'), 'utf8'),
    ]);
    const vendorPkg = JSON.parse(vendorPkgRaw) as {
      private?: boolean;
      type?: string;
      dependencies?: Record<string, string>;
    };
    const rootPkg = JSON.parse(rootPkgRaw) as {
      devDependencies?: Record<string, string>;
    };

    expect(vendorPkg.private).toBe(true);
    expect(vendorPkg.type).toBe('module');
    expect(vendorPkg.dependencies?.['@framers/agentos']).toBe('0.27.1');
    expect(vendorPkg.dependencies?.['@huggingface/transformers']).toBe('4.4.0');
    expect(vendorPkg.dependencies?.['better-sqlite3']).toBe('12.11.1');
    expect(vendorPkg.dependencies?.openai).toBe('4.77.0');
    expect(rootPkg.devDependencies?.['@framers/agentos']).toBe('0.21.9');

    const workflowRaw = await fs.readFile(
      path.join(repoRoot, '.github', 'workflows', 'locomo-vendor-head2head.yml'),
      'utf8',
    );
    const validateIdx = workflowRaw.indexOf('Validate agentos_version input');
    const cacheIdx = workflowRaw.indexOf('Cache AgentOS vendor sub-package dependencies');
    expect(validateIdx).toBeGreaterThan(-1);
    expect(cacheIdx).toBeGreaterThan(validateIdx);
    const validateSection = workflowRaw.slice(validateIdx, cacheIdx);
    expect(validateSection).toContain(
      'if [ -n "${INPUT_AGENTOS_VERSION}" ] && [[ ! "${INPUT_AGENTOS_VERSION}" =~ ${SEMVER_RE} ]]; then',
    );
    expect(validateSection).toContain('exit 1');

    const semverMatch = validateSection.match(/SEMVER_RE='([^']+)'/);
    expect(semverMatch?.[1]).toBeTruthy();
    const semverRe = new RegExp(semverMatch![1]!);
    for (const valid of ['0.27.1', '0.27.1-rc.1', '1.2.3+build.1', '1.2.3-alpha.1+001']) {
      expect(semverRe.test(valid)).toBe(true);
    }
    for (const invalid of ['0.27.1.2', 'latest', '^0.27.1', '~0.27.1', '01.2.3', 'v0.27.1']) {
      expect(semverRe.test(invalid)).toBe(false);
    }
  });

  it('safeCloseResource tolerates null resources, throwing getters, non-Promise returns, sync throws, and rejections while reporting errors', async () => {
    await expect(locomoRunner.safeCloseResource(null, 'close')).resolves.toBeUndefined();
    await expect(locomoRunner.safeCloseResource({}, 'close')).resolves.toBeUndefined();
    const reported: unknown[] = [];
    const throwingGetterResource = Object.defineProperty({}, 'close', {
      get() {
        throw new Error('getter fault');
      },
    });
    await expect(
      locomoRunner.safeCloseResource(throwingGetterResource, 'close', {
        onError: (err: unknown) => reported.push(err),
      }),
    ).resolves.toBeUndefined();
    expect(reported).toHaveLength(1);

    let syncCalled = false;
    await expect(
      locomoRunner.safeCloseResource(
        {
          dispose() {
            syncCalled = true;
            return undefined;
          },
        },
        'dispose',
      ),
    ).resolves.toBeUndefined();
    expect(syncCalled).toBe(true);
    await expect(
      locomoRunner.safeCloseResource(
        {
          shutdown() {
            throw new Error('sync cleanup fault');
          },
        },
        'shutdown',
        { onError: (err: unknown) => reported.push(err) },
      ),
    ).resolves.toBeUndefined();
    await expect(
      locomoRunner.safeCloseResource(
        {
          async close() {
            throw new Error('async cleanup fault');
          },
        },
        'close',
        { onError: (err: unknown) => reported.push(err) },
      ),
    ).resolves.toBeUndefined();
    expect(reported).toHaveLength(3);
  });

  it('extracts distinct non-canonical conversation speakers and builds anchored encodeBatch items', () => {
    const sessions = [
      {
        sessionId: 'session_1',
        date: '1:56 pm on 8 May, 2023',
        turns: [
          { role: 'user', content: 'Caroline: I painted a sunrise mural yesterday.' },
          { role: 'user', content: 'Melanie: That sounds wonderful! Where is it hung?' },
          { role: 'user', content: 'caroline: Right in the hallway by the studio.' },
          { role: 'user', content: 'user: synthetic canonical prefix should be ignored' },
        ],
      },
      {
        sessionId: 'session_2',
        date: '3:15 pm on 12 May, 2023',
        turns: [
          { role: 'user', content: 'Dr. Patel: How did the gallery opening go?' },
          { role: 'user', content: 'Melanie: Sold two pieces on opening night.' },
        ],
      },
    ];

    const knownSpeakers = locomoRunner.collectConversationSpeakers(sessions) as string[];
    expect(knownSpeakers).toEqual(['Caroline', 'Melanie', 'Dr. Patel']);

    const chunkCalls: Array<{ turns: unknown[]; opts: Record<string, unknown> }> = [];
    const fakeChunker = (turns: Array<{ content: string }>, opts: Record<string, unknown>) => {
      chunkCalls.push({ turns, opts });
      const header = typeof opts.header === 'string' ? `${opts.header}\n` : '';
      return [
        { text: `${header}${turns.map((t) => t.content).join('\n')}` },
      ];
    };

    const built = locomoRunner.buildAgentosLocomoBatchItems(sessions, {
      chunkConversationExchanges: fakeChunker,
      knownSpeakers,
      nowMs: Date.UTC(2026, 11, 30, 0, 0, 0),
    }) as {
      items: Array<{
        input: string;
        options: { at: number; type: string; scope: string; scopeId: string; tags: string[] };
      }>;
      tags: string[];
      maxSessionTimestampMs: number;
      retrievalAnchorMs: number;
    };

    expect(chunkCalls).toHaveLength(2);
    expect(chunkCalls[0]?.opts).toEqual({
      windowSize: 2,
      overlapTurns: 0,
      header: '[1:56 pm on 8 May, 2023]',
      knownSpeakers: ['Caroline', 'Melanie', 'Dr. Patel'],
    });
    expect(built.items).toHaveLength(2);
    expect(built.tags).toEqual(['bench-session:session_1', 'bench-session:session_2']);
    expect(built.items[0]?.options).toMatchObject({
      at: Date.UTC(2023, 4, 8, 13, 56, 0),
      type: 'episodic',
      scope: 'user',
      scopeId: 'bench',
      tags: ['bench-session:session_1'],
    });
    expect(built.maxSessionTimestampMs).toBe(Date.UTC(2023, 4, 12, 15, 15, 0));
    expect(built.retrievalAnchorMs).toBe(Date.UTC(2023, 4, 12, 16, 15, 0));
  });

  it('preserves sparse-only BM25 hits below 0.2 in RRF order with zero score floor', () => {
    const formatted = locomoRunner.formatAgentosRetrievedExcerpts(
      [
        { content: 'Dense hit', retrievalScore: 0.78, rrfScore: 1.0 },
        { content: 'Sparse-only exact keyword hit', retrievalScore: 0.04, rrfScore: 0.62 },
        { content: 'Third hit', retrievalScore: 0.12 },
        { content: 'Overflow hit past topK', retrievalScore: 0.9, rrfScore: 0.4 },
      ],
      3,
    ) as Array<{ content: string; score: number }>;

    expect(formatted).toEqual([
      { content: 'Dense hit', score: 1.0 },
      { content: 'Sparse-only exact keyword hit', score: 0.62 },
      { content: 'Third hit', score: 0.12 },
    ]);
  });

  it('batches request.texts arrays through openaiClient.embeddings.create and preserves index order', async () => {
    const calls: Array<{ model: string; input: string[] }> = [];
    const fakeClient = {
      embeddings: {
        async create(params: { model: string; input: string[] }) {
          calls.push(params);
          // Return embeddings in reverse index order to prove index re-alignment
          const data = params.input
            .map((text, idx) => ({ index: idx, embedding: [idx, text.length] }))
            .reverse();
          return {
            model: params.model,
            data,
            usage: { prompt_tokens: params.input.length * 10, total_tokens: params.input.length * 10 },
          };
        },
      },
    };

    const manager = locomoRunner.createBatchedOpenAIEmbeddingManager(
      fakeClient,
      'openai:text-embedding-3-small',
    );
    expect(await manager.getEmbeddingDimension()).toBe(1536);

    const texts = Array.from({ length: 70 }, (_, i) => `chunk-${i}`);
    const res = (await manager.generateEmbeddings({ texts })) as {
      embeddings: number[][];
      modelId: string;
      usage: { inputTokens: number; totalTokens: number };
    };

    expect(calls).toHaveLength(2);
    expect(calls[0]?.model).toBe('text-embedding-3-small');
    expect(calls[0]?.input).toHaveLength(64);
    expect(calls[1]?.input).toHaveLength(6);
    expect(res.embeddings).toHaveLength(70);
    expect(res.embeddings[0]).toEqual([0, 'chunk-0'.length]);
    expect(res.embeddings[69]).toEqual([5, 'chunk-69'.length]);
    expect(res.usage).toEqual({ inputTokens: 700, totalTokens: 700 });

    const empty = await manager.generateEmbeddings({ texts: [] });
    expect(empty.embeddings).toEqual([]);
    expect(calls).toHaveLength(2);
  });

  it('prefers vendors/agentos SDK version over root and cleanly falls back to root in offline tests', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'locomo-agentos-loader-'));
    try {
      await fs.mkdir(
        path.join(tmpRoot, 'vendors', 'agentos', 'node_modules', '@framers', 'agentos'),
        { recursive: true },
      );
      await fs.mkdir(path.join(tmpRoot, 'node_modules', '@framers', 'agentos'), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(
          tmpRoot,
          'vendors',
          'agentos',
          'node_modules',
          '@framers',
          'agentos',
          'package.json',
        ),
        JSON.stringify({ name: '@framers/agentos', version: '0.27.1' }),
        'utf8',
      );
      await fs.writeFile(
        path.join(tmpRoot, 'node_modules', '@framers', 'agentos', 'package.json'),
        JSON.stringify({ name: '@framers/agentos', version: '0.21.9' }),
        'utf8',
      );

      const vendorVersions = locomoRunner.readAgentosSdkVersions(null, tmpRoot) as Record<
        string,
        string
      >;
      expect(vendorVersions['@framers/agentos']).toBe('0.27.1');

      const requestedSpecifiers: string[] = [];
      const fakeVendorLoader = {
        async importModule(specifier: string) {
          requestedSpecifiers.push(specifier);
          if (specifier === '@framers/agentos/memory') {
            return {
              Brain: class FakeBrain {},
              SqlKnowledgeGraph: class FakeKg {},
              CognitiveMemoryManager: class FakeManager {},
              HybridRetriever: class FakeHybrid {},
              FACTUAL_SCORING_WEIGHTS: { similarity: 0.78 },
              chunkConversationExchanges: () => [],
            };
          }
          if (specifier === '@framers/agentos/cognition/rag') {
            return { InMemoryVectorStore: class FakeVec {} };
          }
          if (specifier === '@framers/agentos/memory/retrieval/hybrid/HybridRetriever') {
            return {
              DEFAULT_LOCAL_RERANK_SETTING: {
                kind: 'local',
                model: 'cross-encoder/ms-marco-MiniLM-L6-v2',
                revision: '233902d25c440f23af6f7d6e94d2946bac0bee0a',
                timeoutMs: 1500,
                maxCandidates: 20,
                maxSequenceLength: 256,
              },
            };
          }
          if (specifier === '@framers/agentos/memory/retrieval/recall/rerank') {
            return {
              RecallReranker: class FakeRecallReranker {
                setting: Record<string, unknown>;
                started = false;
                constructor(setting: Record<string, unknown>) {
                  this.setting = setting;
                }
                start() {
                  this.started = true;
                }
                async ready() {}
                async dispose() {}
              },
            };
          }
          throw new Error(`Unexpected specifier: ${specifier}`);
        },
      };
      const vendorRuntime = (await locomoRunner.loadAgentosVendorRuntime(
        fakeVendorLoader,
        tmpRoot,
      )) as {
        source: string;
        FACTUAL_SCORING_WEIGHTS?: { similarity: number };
        chunkConversationExchanges?: unknown;
        DEFAULT_LOCAL_RERANK_SETTING?: { model: string };
        RecallReranker?: unknown;
      };
      expect(vendorRuntime.source).toBe('vendor');
      expect(requestedSpecifiers).toEqual([
        '@framers/agentos/memory',
        '@framers/agentos/cognition/rag',
        '@framers/agentos/memory/retrieval/hybrid/HybridRetriever',
        '@framers/agentos/memory/retrieval/recall/rerank',
      ]);
      expect(vendorRuntime.FACTUAL_SCORING_WEIGHTS?.similarity).toBe(0.78);
      expect(typeof vendorRuntime.chunkConversationExchanges).toBe('function');
      expect(vendorRuntime.DEFAULT_LOCAL_RERANK_SETTING?.model).toBe(
        'cross-encoder/ms-marco-MiniLM-L6-v2',
      );
      expect(typeof vendorRuntime.RecallReranker).toBe('function');

      const sharedReranker = locomoRunner.createSharedAgentosLocalReranker(vendorRuntime, {
        concurrency: 5,
      }) as {
        started: boolean;
        setting: { maxCandidates: number; timeoutMs: number; maxQueuedPasses: number };
      };
      expect(sharedReranker.started).toBe(true);
      expect(sharedReranker.setting.maxCandidates).toBe(48);
      expect(sharedReranker.setting.timeoutMs).toBe(15_000);
      expect(sharedReranker.setting.maxQueuedPasses).toBe(10);

      await fs.rm(path.join(tmpRoot, 'vendors'), { recursive: true, force: true });
      const fallbackVersions = locomoRunner.readAgentosSdkVersions(null, tmpRoot) as Record<
        string,
        string
      >;
      expect(fallbackVersions['@framers/agentos']).toBe('0.21.9');

      const runtime = (await locomoRunner.loadAgentosVendorRuntime(null, tmpRoot)) as {
        source: string;
        Brain: unknown;
        SqlKnowledgeGraph: unknown;
        InMemoryVectorStore: unknown;
        CognitiveMemoryManager: unknown;
        HybridRetriever: unknown;
      };
      expect(runtime.source).toBe('root-fallback');
      expect(typeof runtime.Brain).toBe('function');
      expect(typeof runtime.SqlKnowledgeGraph).toBe('function');
      expect(typeof runtime.InMemoryVectorStore).toBe('function');
      expect(typeof runtime.CognitiveMemoryManager).toBe('function');
      expect(typeof runtime.HybridRetriever).toBe('function');
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('counts delivered excerpt tokens safely and reports meanDeliveredTokens in system summaries', () => {
    const tokens = locomoRunner.countDeliveredExcerptTokens([
      { content: '[8 May, 2023]\nCaroline: Hello world <|endoftext|>' },
      { content: 'Melanie: See you Friday!' },
    ]) as number;
    expect(tokens).toBeGreaterThan(5);

    const summary = locomoRunner.buildSystemSummary({
      vendorId: 'agentos_cognitive_hybrid',
      meta: {
        publicName: 'AgentOS Cognitive Memory',
        vendorSource: 'https://github.com/framerslab/agentos',
        mode: 'cognitive-memory-hybrid-rrf',
      },
      sdkVersions: { '@framers/agentos': '0.27.1' },
      readerModel: 'gpt-4o-2024-08-06',
      embedderModel: 'text-embedding-3-small',
      topK: 20,
      strictJudgeModel: 'gpt-4o-2024-08-06',
      lenientJudgeModel: 'gpt-4o-mini-2024-07-18',
      conversationRecords: [
        {
          ingestLatencyMs: 5000,
          ingestUsd: 0.01,
          localRerankStatusCounts: { applied: 2, skipped: 1, timeout: 0 },
          workerDiagnostics: {
            configuredWorkerPoolSize: 2,
            configuredIntraOpThreads: 1,
            configuredMaxCandidates: 48,
            configuredMode: 'selective',
            peakHostRssBytes: 314_572_800,
            samples: [
              { queueMs: 12, tokenizeMs: 8, inferenceMs: 180, ipcMs: 3, forwardPasses: 2, workerRssBytes: 251_658_240 },
              { queueMs: 24, tokenizeMs: 10, inferenceMs: 220, ipcMs: 5, forwardPasses: 2, workerRssBytes: 262_144_000 },
            ],
          },
        },
      ],
      caseRecords: [
        {
          type: 'single-hop',
          deliveredTokens: 400,
          retrieveLatencyMs: 180,
          readerLatencyMs: 320,
          queryLatencyMs: 500,
          queryUsd: 0.002,
          strict: { passed: true, usd: 0.001 },
          lenient: { passed: true, usd: 0.0001 },
        },
        {
          type: 'multi-hop',
          deliveredTokens: 600,
          retrieveLatencyMs: 240,
          readerLatencyMs: 460,
          queryLatencyMs: 700,
          queryUsd: 0.003,
          strict: { passed: false, usd: 0.001 },
          lenient: { passed: true, usd: 0.0001 },
        },
      ],
    }) as {
      meanDeliveredTokens: number;
      strictPassed: number;
      retrieveP50Ms: number;
      retrieveP95Ms: number;
      readerP50Ms: number;
      readerP95Ms: number;
      localRerankAppliedCount?: number;
      localRerankSkippedCount?: number;
      localRerankStatusCounts?: Record<string, number>;
      workerDiagnostics?: {
        configuredWorkerPoolSize: number;
        configuredIntraOpThreads: number;
        samplesCount: number;
        queueP50Ms: number;
        inferenceP50Ms: number;
        maxWorkerRssBytes: number;
        maxHostRssBytes: number;
      };
    };

    expect(summary.meanDeliveredTokens).toBe(500);
    expect(summary.strictPassed).toBe(1);
    expect(summary.retrieveP50Ms).toBe(210);
    expect(summary.retrieveP95Ms).toBe(237);
    expect(summary.readerP50Ms).toBe(390);
    expect(summary.readerP95Ms).toBe(453);
    expect(summary.localRerankAppliedCount).toBe(2);
    expect(summary.localRerankSkippedCount).toBe(1);
    expect(summary.localRerankStatusCounts).toEqual({ applied: 2, skipped: 1 });
    expect(summary.workerDiagnostics).toMatchObject({
      configuredWorkerPoolSize: 2,
      configuredIntraOpThreads: 1,
      samplesCount: 2,
      queueP50Ms: 18,
      inferenceP50Ms: 200,
      maxWorkerRssBytes: 262_144_000,
      maxHostRssBytes: 314_572_800,
    });
  });

  it('uses a non-copyable session-date placeholder in buildV11ReaderPrompt (v13), omits (retrieval score 0.000) when unscored, and keeps scores when finite', () => {
    expect(vendorHarness.READER_PROMPT_VERSION).toBe('v13');
    const prompt = vendorHarness.buildV11ReaderPrompt({
      questionDate: '15 August, 2023',
      excerpts: [
        { content: '[1:56 pm on 8 May, 2023] Caroline: Started pottery classes.', score: 0.91 },
        { content: '[3:15 pm on 12 May, 2023] Melanie: Signed up too.', score: null },
      ],
    }) as string;
    expect(prompt).toContain('[<exact session date from excerpt>]');
    expect(prompt).not.toContain('2023/05/21');
    expect(prompt).toContain('#1 (retrieval score 0.910)\n[1:56 pm on 8 May, 2023] Caroline: Started pottery classes.');
    expect(prompt).toContain('#2\n[3:15 pm on 12 May, 2023] Melanie: Signed up too.');
    expect(prompt).not.toContain('retrieval score 0.000');
  });

  it('prevents Mastra chronological neighbor truncation across multi-session timelines and defaults to dyadic messageRange 0,1', async () => {
    // 1. Verify recallFromMastraCompat defaults to dyadic messageRange: { before: 0, after: 1 } (perPage = 40)
    //    and also forwards explicit { before: 0, after: 0 } on query()
    let recallArgs: Record<string, unknown> | null = null;
    await locomoRunner.recallFromMastraCompat(
      {
        async recall(params: Record<string, unknown>) {
          recallArgs = params;
          return { messages: [] };
        },
      },
      { threadId: 't-q', resourceId: 'r-1', query: 'When was the trip?', topK: 20 },
    );
    expect(recallArgs).toMatchObject({
      threadId: 't-q',
      resourceId: 'r-1',
      vectorSearchString: 'When was the trip?',
      perPage: 40,
      threadConfig: {
        lastMessages: 0,
        semanticRecall: {
          topK: 20,
          messageRange: { before: 0, after: 1 },
          scope: 'resource',
        },
      },
    });

    let queryArgs: Record<string, unknown> | null = null;
    await locomoRunner.recallFromMastraCompat(
      {
        async query(params: Record<string, unknown>) {
          queryArgs = params;
          return { messages: [] };
        },
      },
      {
        threadId: 't-q2',
        resourceId: 'r-2',
        query: 'Who adopted Pixie?',
        topK: 20,
        messageRange: { before: 0, after: 0 },
      },
    );
    expect(queryArgs).toMatchObject({
      threadId: 't-q2',
      resourceId: 'r-2',
      selectBy: { vectorSearchString: 'Who adopted Pixie?' },
      threadConfig: {
        lastMessages: 0,
        semanticRecall: {
          topK: 20,
          messageRange: { before: 0, after: 0 },
          scope: 'resource',
        },
      },
    });

    // 2. Simulate Mastra returning 20 semantic hits + ±1 neighbors (60 chronological messages, no score)
    //    spanning 30 sessions (sessions 0..29). Unscored items preserve `score: null`!
    const chronologicalUnscored: Array<Record<string, unknown>> = [];
    for (let hitIdx = 0; hitIdx < 20; hitIdx += 1) {
      const sIdx = Math.floor((hitIdx * 30) / 20);
      const baseMs = Date.UTC(2023, 0, 1 + sIdx, 10, 0, 0);
      for (const offset of [-1, 0, 1]) {
        const tIdx = 5 + offset;
        const label = offset === 0 ? `SEED_HIT_S${sIdx}` : `NEIGHBOR_${offset}_S${sIdx}`;
        chronologicalUnscored.push({
          id: `conv_s${sIdx}_t${tIdx}`,
          threadId: `thread_s${sIdx}`,
          role: 'user',
          createdAt: new Date(baseMs + tIdx * 10_000),
          content: `[Session ${sIdx}] user: Caroline: ${label}`,
        });
      }
    }

    const extracted = locomoRunner.normalizeLocomoMastraMessages(
      { messages: chronologicalUnscored },
      20,
    ) as Array<{ content: string; score: number | null }>;
    expect(extracted).toHaveLength(20);
    // Every single one of the 20 seed hits across early, middle, and late sessions (up to session 28) is preserved,
    // with `score: null` and duplicate `user: ` stripped before `Caroline:`!
    expect(extracted.every((e) => e.content.includes('SEED_HIT_') && e.score === null)).toBe(true);
    expect(extracted.some((e) => e.content.includes('user: Caroline:'))).toBe(false);
    expect(extracted[0]!.content).toBe('[Session 0] Caroline: SEED_HIT_S0');
    expect(extracted[10]!.content).toContain('SEED_HIT_S15');
    expect(extracted[19]!.content).toContain('SEED_HIT_S28');

    // Also test maxTurns = 40 (dyadic 2-turn ceiling matching AgentOS 20 exchanges <= 40 turns):
    // preserves all 20 seeds + all 20 immediate partner replies (+1) across all 30 sessions!
    const dyadic40 = locomoRunner.normalizeLocomoMastraMessages(
      { messages: chronologicalUnscored },
      20,
      { messageRange: { before: 1, after: 1 }, maxTurns: 40 },
    ) as Array<{ content: string; score: number | null }>;
    expect(dyadic40).toHaveLength(40);
    expect(dyadic40.filter((e) => e.content.includes('SEED_HIT_'))).toHaveLength(20);
    expect(dyadic40.filter((e) => e.content.includes('NEIGHBOR_1_'))).toHaveLength(20);
    expect(dyadic40[dyadic40.length - 1]!.content).toContain('S28');

    // 3. When explicit similarity scores are present on messages, top-K selects descending by score even if newest
    const scoredChronological = Array.from({ length: 12 }, (_, idx) => ({
      id: `conv_s${idx}_t1`,
      role: 'user',
      score: idx >= 8 ? 0.9 + idx * 0.005 : 0.2,
      content: `[Session ${idx}] Fact ${idx}`,
    }));
    const topScored = locomoRunner.normalizeLocomoMastraMessages(scoredChronological, 4) as Array<{
      content: string;
      score: number;
    }>;
    expect(topScored.map((e) => e.content)).toEqual([
      '[Session 11] Fact 11',
      '[Session 10] Fact 10',
      '[Session 9] Fact 9',
      '[Session 8] Fact 8',
    ]);
  });

  it('verifies valid abstentions pass 100% in runAbstentionFalseNegativeProbe and flags judge false negatives', async () => {
    const fixture = buildTenConversationFixture();
    const { conversations } = locomoShared.parseLocomoConversations(fixture);
    const abstentionCases = conversations[0].qaCases
      .filter((c: { abstention: boolean }) => c.abstention)
      .slice(0, 4);
    expect(abstentionCases).toHaveLength(4);

    const noopTap = {
      runUntapped<T>(fn: () => Promise<T>) {
        return fn();
      },
    };
    const makeLedger = () => ({
      totalUsd: 0,
      add(u: number) {
        this.totalUsd += u;
      },
      assertWithinCap() {},
    });

    // All valid abstentions accepted -> 100% passRate, 0 false negatives
    const acceptAllClient = {
      chat: {
        completions: {
          async create(params: { messages: Array<{ content: string }> }) {
            const prompt = params.messages[0]?.content ?? '';
            expect(prompt).toContain('Explanation: Unanswerable adversarial question');
            return {
              model: 'gpt-4o-2024-08-06',
              choices: [{ message: { content: 'Yes' } }],
              usage: { prompt_tokens: 120, completion_tokens: 1 },
            };
          },
        },
      },
    };

    const cleanProbe = (await locomoRunner.runAbstentionFalseNegativeProbe({
      probeCases: abstentionCases,
      datasetSha256: 'sha-test',
      args: {
        strictJudge: 'gpt-4o-2024-08-06',
        lenientJudge: 'gpt-4o-mini-2024-07-18',
        concurrency: 2,
      },
      openaiClient: acceptAllClient,
      tap: noopTap,
      spendLedger: makeLedger(),
      checkpointPath: null,
    })) as {
      samplesProbed: number;
      judges: {
        strict: { passedCount: number; falseNegatives: number; passRatePct: number; fnrPct: number };
        lenient: { passedCount: number; falseNegatives: number; passRatePct: number; fnrPct: number };
      };
    };

    expect(cleanProbe.samplesProbed).toBe(4);
    expect(cleanProbe.judges.strict).toMatchObject({
      passedCount: 4,
      falseNegatives: 0,
      passRatePct: 100,
      fnrPct: 0,
      bootstrap95CiPct: [0, 0],
    });
    expect(cleanProbe.judges.lenient).toMatchObject({
      passedCount: 4,
      falseNegatives: 0,
      passRatePct: 100,
      fnrPct: 0,
    });

    // Failing input proof: when strict judge rejects 1 of 4 valid abstentions, falseNegatives = 1 (25% FNR)
    let strictCalls = 0;
    const flakyStrictClient = {
      chat: {
        completions: {
          async create(params: { model: string }) {
            if (params.model.startsWith('gpt-4o-2024')) {
              strictCalls += 1;
              return {
                model: params.model,
                choices: [{ message: { content: strictCalls === 2 ? 'No' : 'Yes' } }],
                usage: { prompt_tokens: 120, completion_tokens: 1 },
              };
            }
            return {
              model: params.model,
              choices: [{ message: { content: 'Yes' } }],
              usage: { prompt_tokens: 120, completion_tokens: 1 },
            };
          },
        },
      },
    };

    const fnDetected = (await locomoRunner.runAbstentionFalseNegativeProbe({
      probeCases: abstentionCases,
      datasetSha256: 'sha-test-2',
      args: {
        strictJudge: 'gpt-4o-2024-08-06',
        lenientJudge: 'gpt-4o-mini-2024-07-18',
        concurrency: 1,
      },
      openaiClient: flakyStrictClient,
      tap: noopTap,
      spendLedger: makeLedger(),
      checkpointPath: null,
    })) as {
      judges: {
        strict: { passedCount: number; falseNegatives: number; passRatePct: number; fnrPct: number };
      };
    };
    expect(fnDetected.judges.strict).toMatchObject({
      passedCount: 3,
      falseNegatives: 1,
      passRatePct: 75,
      fnrPct: 25,
    });
    expect(Number.isFinite(fnDetected.judges.strict.bootstrap95CiPct[0])).toBe(true);
    expect(fnDetected.judges.strict.bootstrap95CiPct[1]).toBeGreaterThanOrEqual(25);

    // Checkpoint reuse from readCheckpointPath (--rejudge-from-dir): zero OpenAI calls and copies checkpoint forward
    const tmpProbeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'abstention-probe-cp-'));
    try {
      const srcProbePath = path.join(tmpProbeDir, 'prior', '_abstention_fn_probe.json');
      const dstProbePath = path.join(tmpProbeDir, 'out', '_abstention_fn_probe.json');
      await fs.mkdir(path.dirname(srcProbePath), { recursive: true });
      await fs.mkdir(path.dirname(dstProbePath), { recursive: true });

      await locomoRunner.runAbstentionFalseNegativeProbe({
        probeCases: abstentionCases,
        datasetSha256: 'sha-cp',
        args: {
          strictJudge: 'gpt-4o-2024-08-06',
          lenientJudge: 'gpt-4o-mini-2024-07-18',
          concurrency: 2,
        },
        openaiClient: acceptAllClient,
        tap: noopTap,
        spendLedger: makeLedger(),
        checkpointPath: srcProbePath,
      });

      const throwingClient = {
        chat: {
          completions: {
            async create() {
              throw new Error('Unexpected OpenAI call on cached abstention FN probe');
            },
          },
        },
      };
      const cachedProbe = (await locomoRunner.runAbstentionFalseNegativeProbe({
        probeCases: abstentionCases,
        datasetSha256: 'sha-cp',
        args: {
          strictJudge: 'gpt-4o-2024-08-06',
          lenientJudge: 'gpt-4o-mini-2024-07-18',
          concurrency: 2,
        },
        openaiClient: throwingClient,
        tap: noopTap,
        spendLedger: makeLedger(),
        checkpointPath: dstProbePath,
        readCheckpointPath: srcProbePath,
      })) as { samplesProbed: number };

      expect(cachedProbe.samplesProbed).toBe(4);
      const copiedRaw = JSON.parse(await fs.readFile(dstProbePath, 'utf8')) as {
        probes: unknown[];
      };
      expect(copiedRaw.probes).toHaveLength(4);
    } finally {
      await fs.rm(tmpProbeDir, { recursive: true, force: true });
    }
  });

  it('splits evidenceSignature from judgeSignature, shuffles execution order deterministically, and rejudges only categories 2, 3, and 5', async () => {
    const baseArgs = locomoRunner.parseLocomoVendorArgs([]);
    const qaCases = [
      {
        id: 'conv-26-qa-0',
        conversationId: 'conv-26',
        category: 1,
        type: 'multi-hop',
        rubricType: 'multi-session',
        abstention: false,
        question: 'Q1?',
        expected: 'A1',
      },
      {
        id: 'conv-26-qa-1',
        conversationId: 'conv-26',
        category: 2,
        type: 'temporal',
        rubricType: 'temporal-reasoning',
        abstention: false,
        question: 'Q2?',
        expected: '18 days',
      },
      {
        id: 'conv-26-qa-2',
        conversationId: 'conv-26',
        category: 3,
        type: 'open-domain',
        rubricType: 'multi-session',
        abstention: false,
        question: 'Q3?',
        expected: 'A3',
      },
      {
        id: 'conv-26-qa-3',
        conversationId: 'conv-26',
        category: 4,
        type: 'single-hop',
        rubricType: 'multi-session',
        abstention: false,
        question: 'Q4?',
        expected: 'A4',
      },
      {
        id: 'conv-26-qa-4',
        conversationId: 'conv-26',
        category: 5,
        type: 'adversarial',
        rubricType: 'abstention',
        abstention: true,
        adversarialAnswer: 'LGBTQ+ counseling workshop',
        question: 'Q5?',
        expected: locomoShared.formatLocomoAbstentionExplanation('LGBTQ+ counseling workshop'),
      },
    ];

    const ev1 = locomoRunner.computeEvidenceSignature(baseArgs, qaCases, {
      vendorId: 'agentos_cognitive_hybrid',
      datasetSha256: 'abc',
    });
    const j1 = locomoRunner.computeJudgeSignature(baseArgs, qaCases);

    // Changing judge model alters judgeSignature while leaving evidenceSignature untouched
    const judgeChangedArgs = { ...baseArgs, strictJudge: 'gpt-6.3-astra' };
    expect(
      locomoRunner.computeEvidenceSignature(judgeChangedArgs, qaCases, {
        vendorId: 'agentos_cognitive_hybrid',
        datasetSha256: 'abc',
      }),
    ).toBe(ev1);
    expect(locomoRunner.computeJudgeSignature(judgeChangedArgs, qaCases)).not.toBe(j1);

    // Changing AgentOS pool / neighbor retrieval flags alters evidenceSignature
    const neighborArgs = { ...baseArgs, neighborWindow: 1 };
    expect(
      locomoRunner.computeEvidenceSignature(neighborArgs, qaCases, {
        vendorId: 'agentos_cognitive_hybrid',
        datasetSha256: 'abc',
      }),
    ).not.toBe(ev1);

    // Deterministic per-conversation shuffle interleaves categories without losing cases
    const tenOrdered = Array.from({ length: 10 }, (_, idx) => ({
      id: `case-${idx}`,
      category: Math.floor(idx / 2) + 1,
    }));
    const shuf0A = locomoRunner.shuffleConversationCasesForExecution(tenOrdered, 20261228, 0) as Array<{
      id: string;
    }>;
    const shuf0B = locomoRunner.shuffleConversationCasesForExecution(tenOrdered, 20261228, 0) as Array<{
      id: string;
    }>;
    const shuf1 = locomoRunner.shuffleConversationCasesForExecution(tenOrdered, 20261228, 1) as Array<{
      id: string;
    }>;
    expect(shuf0A.map((c) => c.id)).toEqual(shuf0B.map((c) => c.id));
    expect(shuf0A.map((c) => c.id)).not.toEqual(tenOrdered.map((c) => c.id));
    expect(shuf0A.map((c) => c.id)).not.toEqual(shuf1.map((c) => c.id));
    expect(new Set(shuf0A.map((c) => c.id)).size).toBe(10);

    // Simulate a legacy pre-fix checkpoint with rotated categories 1..4 and raw trap expected on category 5
    const legacySavedConv = {
      conversationId: 'conv-26',
      status: 'complete',
      sessionsCount: 2,
      ingestLatencyMs: 2100,
      ingestUsd: 0.0003,
      cases: [
        {
          caseId: 'conv-26-qa-0',
          conversationId: 'conv-26',
          category: 1,
          type: 'single-hop',
          rubricType: 'multi-session',
          abstention: false,
          question: 'Q1?',
          expected: 'A1',
          actualOutput: 'Answer: A1',
          queryUsd: 0.004,
          strict: { passed: true, score: 1, reasoning: 'Yes', judgeModel: 'gpt-4o-2024-08-06', tokensIn: 100, tokensOut: 1, usd: 0.0003 },
          lenient: { passed: true, score: 1, reasoning: 'Yes', judgeModel: 'gpt-4o-mini-2024-07-18', tokensIn: 100, tokensOut: 1, usd: 0.00002 },
        },
        {
          caseId: 'conv-26-qa-1',
          conversationId: 'conv-26',
          category: 2,
          type: 'multi-hop',
          rubricType: 'multi-session',
          abstention: false,
          question: 'Q2?',
          expected: '18 days',
          actualOutput: 'Answer: 19 days',
          queryUsd: 0.004,
          strict: { passed: false, score: 0, reasoning: 'No', judgeModel: 'gpt-4o-2024-08-06', tokensIn: 100, tokensOut: 1, usd: 0.0003 },
          lenient: { passed: false, score: 0, reasoning: 'No', judgeModel: 'gpt-4o-mini-2024-07-18', tokensIn: 100, tokensOut: 1, usd: 0.00002 },
        },
        {
          caseId: 'conv-26-qa-2',
          conversationId: 'conv-26',
          category: 3,
          type: 'temporal',
          rubricType: 'temporal-reasoning',
          abstention: false,
          question: 'Q3?',
          expected: 'A3',
          actualOutput: 'Answer: A3',
          queryUsd: 0.004,
          strict: { passed: true, score: 1, reasoning: 'Yes', judgeModel: 'gpt-4o-2024-08-06', tokensIn: 100, tokensOut: 1, usd: 0.0003 },
          lenient: { passed: true, score: 1, reasoning: 'Yes', judgeModel: 'gpt-4o-mini-2024-07-18', tokensIn: 100, tokensOut: 1, usd: 0.00002 },
        },
        {
          caseId: 'conv-26-qa-3',
          conversationId: 'conv-26',
          category: 4,
          type: 'open-domain',
          rubricType: 'multi-session',
          abstention: false,
          question: 'Q4?',
          expected: 'A4',
          actualOutput: 'Answer: A4',
          queryUsd: 0.004,
          strict: { passed: true, score: 1, reasoning: 'Yes', judgeModel: 'gpt-4o-2024-08-06', tokensIn: 100, tokensOut: 1, usd: 0.0003 },
          lenient: { passed: true, score: 1, reasoning: 'Yes', judgeModel: 'gpt-4o-mini-2024-07-18', tokensIn: 100, tokensOut: 1, usd: 0.00002 },
        },
        {
          caseId: 'conv-26-qa-4',
          conversationId: 'conv-26',
          category: 5,
          type: 'adversarial',
          rubricType: 'abstention',
          abstention: true,
          question: 'Q5?',
          expected: 'LGBTQ+ counseling workshop',
          actualOutput: "Answer: I don't know — the excerpts do not mention this.",
          queryUsd: 0.004,
          strict: { passed: false, score: 0, reasoning: 'No', judgeModel: 'gpt-4o-2024-08-06', tokensIn: 100, tokensOut: 1, usd: 0.0003 },
          lenient: { passed: true, score: 1, reasoning: 'Yes', judgeModel: 'gpt-4o-mini-2024-07-18', tokensIn: 100, tokensOut: 1, usd: 0.00002 },
        },
      ],
    };

    const rejudgedPrompts: string[] = [];
    const judgeClient = {
      chat: {
        completions: {
          async create(params: { model: string; messages: Array<{ content: string }> }) {
            rejudgedPrompts.push(`${params.model}:${params.messages[0]?.content ?? ''}`);
            return {
              model: params.model,
              choices: [{ message: { content: 'Yes' } }],
              usage: { prompt_tokens: 110, completion_tokens: 1 },
            };
          },
        },
      },
    };

    const rejudgeOut = (await locomoRunner.rejudgeConversationRecord({
      convRecord: legacySavedConv,
      convQuestions: qaCases,
      args: { ...baseArgs, fastReader: null, concurrency: 2 },
      openaiClient: judgeClient,
      tap: { runUntapped: <T>(fn: () => Promise<T>) => fn() },
      spendLedger: { totalUsd: 0, add() {}, assertWithinCap() {} },
      fastEnabledForVendor: false,
      strictMode: true,
      targetJudgeSignature: j1,
    })) as {
      rejudgedPrimaryCount: number;
      conversationRecord: {
        rubricVersion: string;
        judgeSignature: string;
        cases: Array<{
          caseId: string;
          category: number;
          type: string;
          rubricType: string;
          strict: { passed: boolean; rubricVersion?: string };
        }>;
      };
    };

    // Categories 1 & 4 have byte-identical judge prompts -> 0 judge calls; Categories 2, 3, and 5 re-run (3 * 2 = 6 calls)
    expect(rejudgeOut.rejudgedPrimaryCount).toBe(3);
    expect(rejudgeOut.conversationRecord.rubricVersion).toBe(vendorHarness.RUBRIC_VERSION);
    expect(rejudgeOut.conversationRecord.judgeSignature).toBe(j1);
    expect(rejudgedPrompts).toHaveLength(6);
    expect(rejudgedPrompts.some((p) => p.includes('Question: Q1?'))).toBe(false);
    expect(rejudgedPrompts.some((p) => p.includes('Question: Q4?'))).toBe(false);
    expect(rejudgedPrompts.some((p) => p.includes('Question: Q2?'))).toBe(true);
    expect(rejudgedPrompts.some((p) => p.includes('Question: Q3?'))).toBe(true);
    expect(rejudgedPrompts.some((p) => p.includes('Question: Q5?'))).toBe(true);

    // Every case record now carries the corrected upstream category slug and updated verdict
    expect(
      rejudgeOut.conversationRecord.cases.map((c) => [
        c.category,
        c.type,
        c.rubricType,
        c.strict.passed,
      ]),
    ).toEqual([
      [1, 'multi-hop', 'multi-session', true],
      [2, 'temporal', 'temporal-reasoning', true],
      [3, 'open-domain', 'multi-session', true],
      [4, 'single-hop', 'multi-session', true],
      [5, 'adversarial', 'abstention', true],
    ]);

    // Rubric version bump triggers rejudging even when prompt text is otherwise identical (Category 1)
    const cat1Saved = rejudgeOut.conversationRecord.cases[0]!;
    expect(
      locomoRunner.shouldRejudgeSavedCase(cat1Saved, qaCases[0], {
        strictJudgeModel: 'gpt-4o-2024-08-06',
        lenientJudgeModel: 'gpt-4o-mini-2024-07-18',
        savedRubricVersion: vendorHarness.RUBRIC_VERSION,
        currentRubricVersion: vendorHarness.RUBRIC_VERSION,
      }),
    ).toBe(false);
    expect(
      locomoRunner.shouldRejudgeSavedCase(cat1Saved, qaCases[0], {
        strictJudgeModel: 'gpt-4o-2024-08-06',
        lenientJudgeModel: 'gpt-4o-mini-2024-07-18',
        savedRubricVersion: vendorHarness.RUBRIC_VERSION,
        currentRubricVersion: 'v99-future-rubric',
      }),
    ).toBe(true);

    // Strict rejudging rejects question-text mismatches between saved checkpoint and loaded dataset
    const mismatchedQuestions = qaCases.map((q, idx) =>
      idx === 0 ? { ...q, question: 'Completely different Q1?' } : q,
    );
    await expect(
      locomoRunner.rejudgeConversationRecord({
        convRecord: legacySavedConv,
        convQuestions: mismatchedQuestions,
        args: { ...baseArgs, fastReader: null, concurrency: 1 },
        openaiClient: judgeClient,
        tap: { runUntapped: <T>(fn: () => Promise<T>) => fn() },
        spendLedger: { totalUsd: 0, add() {}, assertWithinCap() {} },
        fastEnabledForVendor: false,
        strictMode: true,
      }),
    ).rejects.toThrow(/saved question text/);

    // Provenance preservation & incompatible CLI flag rejection under --rejudge-only:
    // Legacy checkpoints without evidenceConfig report unavailable source fields as 'unknown' / null / {}
    // and reject explicit reader/retrieval overrides because compatibility cannot be established.
    const legacyProv = locomoRunner.resolveRejudgeEvidenceConfig({
      vendorId: 'agentos_cognitive_hybrid',
      existingCheckpoint: { conversations: [legacySavedConv] },
      args: locomoRunner.parseLocomoVendorArgs(['--rejudge-only']),
      datasetSha256: 'sha-ds-1',
      fastEnabledForVendor: true,
    }) as {
      isLegacyPreV12: boolean;
      persistedEvidenceConfig: unknown;
      readerPromptVersion: string;
      caseExecutionOrder: string;
      readerModel: string;
      embedderModel: string;
      topK: number | null;
      sdkVersions: Record<string, string>;
      localReranker: unknown;
    };
    expect(legacyProv).toMatchObject({
      isLegacyPreV12: true,
      persistedEvidenceConfig: null,
      readerPromptVersion: 'unknown',
      caseExecutionOrder: 'unknown',
      readerModel: 'unknown',
      embedderModel: 'unknown',
      topK: null,
      sdkVersions: {},
      localReranker: null,
    });
    expect(() =>
      locomoRunner.resolveRejudgeEvidenceConfig({
        vendorId: 'agentos_cognitive_hybrid',
        existingCheckpoint: { conversations: [legacySavedConv] },
        args: locomoRunner.parseLocomoVendorArgs(['--rejudge-only', '--reader', 'gpt-4o-2024-08-06']),
        datasetSha256: 'sha-ds-1',
      }),
    ).toThrow(/no saved evidenceConfig/);
    expect(() =>
      locomoRunner.resolveRejudgeEvidenceConfig({
        vendorId: 'agentos_cognitive_hybrid',
        existingCheckpoint: { conversations: [legacySavedConv] },
        args: locomoRunner.parseLocomoVendorArgs(['--rejudge-only', '--neighbor-window', '0']),
        datasetSha256: 'sha-ds-1',
      }),
    ).toThrow(/no saved evidenceConfig/);

    const stampedEvidenceConfig = locomoRunner.buildCheckpointEvidenceConfig({
      vendorId: 'agentos_cognitive_hybrid',
      args: baseArgs,
      datasetSha256: 'sha-ds-1',
      sdkVersions: { '@framers/agentos': '0.27.1' },
      fastReader: 'gpt-4o-mini-2024-07-18',
    });
    const modernProv = locomoRunner.resolveRejudgeEvidenceConfig({
      vendorId: 'agentos_cognitive_hybrid',
      existingCheckpoint: { evidenceConfig: stampedEvidenceConfig },
      args: locomoRunner.parseLocomoVendorArgs(['--rejudge-only']),
      datasetSha256: 'sha-ds-1',
      fastEnabledForVendor: true,
    }) as {
      isLegacyPreV12: boolean;
      readerPromptVersion: string;
      sdkVersions: Record<string, string>;
    };
    expect(modernProv).toMatchObject({
      isLegacyPreV12: false,
      readerPromptVersion: 'v13',
      sdkVersions: { '@framers/agentos': '0.27.1' },
    });

    expect(() =>
      locomoRunner.resolveRejudgeEvidenceConfig({
        vendorId: 'agentos_cognitive_hybrid',
        existingCheckpoint: { evidenceConfig: stampedEvidenceConfig },
        args: locomoRunner.parseLocomoVendorArgs(['--rejudge-only']),
        datasetSha256: 'different-dataset-sha',
      }),
    ).toThrow(/datasetSha256/);
    expect(() =>
      locomoRunner.resolveRejudgeEvidenceConfig({
        vendorId: 'agentos_cognitive_hybrid',
        existingCheckpoint: { evidenceConfig: stampedEvidenceConfig },
        args: locomoRunner.parseLocomoVendorArgs(['--rejudge-only', '--reader', 'gpt-6.3-astra']),
        datasetSha256: 'sha-ds-1',
      }),
    ).toThrow(/cannot override --reader/);
    expect(() =>
      locomoRunner.resolveRejudgeEvidenceConfig({
        vendorId: 'agentos_cognitive_hybrid',
        existingCheckpoint: { evidenceConfig: stampedEvidenceConfig },
        args: locomoRunner.parseLocomoVendorArgs(['--rejudge-only', '--neighbor-window', '1']),
        datasetSha256: 'sha-ds-1',
      }),
    ).toThrow(/--neighbor-window/);

    // Separate-directory (--rejudge-from-dir != --runs-dir) interruption & retry:
    // Completed conversations written to --runs-dir are resumed on retry without repeating judge calls.
    const tmpRejudgeRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'locomo-rejudge-retry-'));
    try {
      const priorDir = path.join(tmpRejudgeRoot, 'prior');
      const runsDir = path.join(tmpRejudgeRoot, 'runs');
      await fs.mkdir(priorDir, { recursive: true });
      await fs.mkdir(runsDir, { recursive: true });

      const qaCasesConv27 = qaCases.map((q) => ({
        ...q,
        id: q.id.replace('conv-26', 'conv-27'),
        conversationId: 'conv-27',
        question: `${q.question} (conv-27)`,
      }));
      const legacySavedConv27 = {
        ...legacySavedConv,
        conversationId: 'conv-27',
        cases: legacySavedConv.cases.map((c) => ({
          ...c,
          caseId: c.caseId.replace('conv-26', 'conv-27'),
          conversationId: 'conv-27',
          question: `${c.question} (conv-27)`,
        })),
      };

      const sourcePath = path.join(priorDir, 'agentos_cognitive_hybrid.json');
      const progressPath = path.join(runsDir, 'agentos_cognitive_hybrid.json');
      await fs.writeFile(
        sourcePath,
        JSON.stringify({
          vendorId: 'agentos_cognitive_hybrid',
          signature: 'legacy-sig-26-27',
          conversations: [legacySavedConv, legacySavedConv27],
        }),
        'utf8',
      );

      const twoConvs = [{ conversationId: 'conv-26' }, { conversationId: 'conv-27' }];
      const allSelected = [...qaCases, ...qaCasesConv27];
      const casesByConv = new Map([
        ['conv-26', qaCases],
        ['conv-27', qaCasesConv27],
      ]);
      const rejudgeArgs = locomoRunner.parseLocomoVendorArgs([
        '--rejudge-from-dir',
        priorDir,
        '--runs-dir',
        runsDir,
        '--disable-fast-reader',
        '--concurrency',
        '2',
      ]);
      const jTwo = locomoRunner.computeJudgeSignature(rejudgeArgs, allSelected);
      const evTwo = locomoRunner.computeEvidenceSignature(rejudgeArgs, allSelected, {
        vendorId: 'agentos_cognitive_hybrid',
        datasetSha256: 'sha-ds-1',
      });

      // Attempt 1: conv-26 succeeds and writes durable checkpoint to runsDir; conv-27 fails mid-flight
      const attempt1Client = {
        chat: {
          completions: {
            async create(params: { model: string; messages: Array<{ content: string }> }) {
              const prompt = params.messages[0]?.content ?? '';
              if (prompt.includes('(conv-27)')) {
                throw new Error('Simulated transient outage on conv-27');
              }
              return {
                model: params.model,
                choices: [{ message: { content: 'Yes' } }],
                usage: { prompt_tokens: 110, completion_tokens: 1 },
              };
            },
          },
        },
      };

      await expect(
        locomoRunner.rejudgeVendorCheckpoint({
          vendorId: 'agentos_cognitive_hybrid',
          conversations: twoConvs,
          casesByConversation: casesByConv,
          args: rejudgeArgs,
          datasetSha256: 'sha-ds-1',
          evidenceSig: evTwo,
          judgeSig: jTwo,
          currentEvidenceConfig: stampedEvidenceConfig,
          fastEnabledForVendor: false,
          sourceCheckpointPath: sourcePath,
          vendorCheckpointPath: progressPath,
          openaiClient: attempt1Client,
          tap: { runUntapped: <T>(fn: () => Promise<T>) => fn() },
          spendLedger: { totalUsd: 0, add() {}, assertWithinCap() {} },
        }),
      ).rejects.toThrow(/Simulated transient outage on conv-27/);

      const partialProgress = JSON.parse(await fs.readFile(progressPath, 'utf8')) as {
        judgeSignature: string | null;
        evidenceConfig: unknown;
        conversations: Array<{ conversationId: string; judgeSignature?: string }>;
      };
      expect(partialProgress.judgeSignature).toBeNull();
      expect(partialProgress.evidenceConfig).toBeNull();
      expect(partialProgress.conversations).toHaveLength(2);
      expect(partialProgress.conversations[0]!.judgeSignature).toBe(jTwo);
      expect(partialProgress.conversations[1]!.judgeSignature).toBeUndefined();

      // Attempt 2 (retry with identical separate directories): conv-26 MUST NOT make any judge calls!
      const attempt2Prompts: string[] = [];
      const attempt2Client = {
        chat: {
          completions: {
            async create(params: { model: string; messages: Array<{ content: string }> }) {
              const prompt = params.messages[0]?.content ?? '';
              if (!prompt.includes('(conv-27)')) {
                throw new Error(`Unexpected repeat rejudge call on conv-26: ${prompt}`);
              }
              attempt2Prompts.push(prompt);
              return {
                model: params.model,
                choices: [{ message: { content: 'Yes' } }],
                usage: { prompt_tokens: 110, completion_tokens: 1 },
              };
            },
          },
        },
      };

      const resumed = (await locomoRunner.rejudgeVendorCheckpoint({
        vendorId: 'agentos_cognitive_hybrid',
        conversations: twoConvs,
        casesByConversation: casesByConv,
        args: rejudgeArgs,
        datasetSha256: 'sha-ds-1',
        evidenceSig: evTwo,
        judgeSig: jTwo,
        currentEvidenceConfig: stampedEvidenceConfig,
        fastEnabledForVendor: false,
        sourceCheckpointPath: sourcePath,
        vendorCheckpointPath: progressPath,
        openaiClient: attempt2Client,
        tap: { runUntapped: <T>(fn: () => Promise<T>) => fn() },
        spendLedger: { totalUsd: 0, add() {}, assertWithinCap() {} },
      })) as {
        totalRejudgedPrimary: number;
        completedConvs: Map<string, unknown>;
      };

      // Only conv-27's 3 changed categories (3 * 2 judges = 6 calls) execute on retry
      expect(resumed.totalRejudgedPrimary).toBe(3);
      expect(attempt2Prompts).toHaveLength(6);
      expect(resumed.completedConvs.size).toBe(2);

      const completedProgress = JSON.parse(await fs.readFile(progressPath, 'utf8')) as {
        judgeSignature: string;
        rubricVersion: string;
        evidenceConfig: unknown;
      };
      expect(completedProgress.judgeSignature).toBe(jTwo);
      expect(completedProgress.rubricVersion).toBe(vendorHarness.RUBRIC_VERSION);
      expect(completedProgress.evidenceConfig).toBeNull();
    } finally {
      await fs.rm(tmpRejudgeRoot, { recursive: true, force: true });
    }
  });

  it('parses forward-compatible 0.27.2 experiment flags, validates extra_cli_args safely, and wires exchange/temporal options', () => {
    const expArgs = locomoRunner.parseLocomoVendorArgs([
      '--worker-pool-size',
      '2',
      '--intra-op-threads',
      '1',
      '--max-rerank-candidates',
      '48',
      '--local-rerank-mode',
      'selective',
      '--probe-top-n',
      '6',
      '--probe-confidence',
      '0.85',
      '--min-sim-drop',
      '0.15',
      '--rerank-weight',
      '0.45',
      '--dense-weight',
      '0.65',
      '--sparse-weight',
      '0.35',
      '--neighbor-window',
      '1',
      '--temporal-headers',
      'true',
      '--disable-fast-reader',
      '--rejudge-from-dir',
      './results/runs/prior',
    ]);
    expect(expArgs).toMatchObject({
      workerPoolSize: 2,
      intraOpThreads: 1,
      maxRerankCandidates: 48,
      localRerankMode: 'selective',
      probeTopN: 6,
      probeConfidence: 0.85,
      minSimDrop: 0.15,
      rerankWeight: 0.45,
      denseWeight: 0.65,
      sparseWeight: 0.35,
      neighborWindow: 1,
      temporalHeaders: true,
      fastReader: null,
      rejudgeOnly: true,
      rejudgeFromDir: './results/runs/prior',
    });

    // Failing CLI inputs
    expect(() => locomoRunner.parseLocomoVendorArgs(['--local-rerank-mode', 'invalid'])).toThrow(
      /--local-rerank-mode/,
    );
    expect(() => locomoRunner.parseLocomoVendorArgs(['--neighbor-window', '2'])).toThrow(
      /--neighbor-window/,
    );
    expect(() =>
      locomoRunner.parseLocomoVendorArgs(['--dense-weight', '0', '--sparse-weight', '0']),
    ).toThrow(/cannot both be 0/);

    // Workflow extra_cli_args tokenizer rejects shell metacharacters and path overrides
    expect(
      locomoRunner.tokenizeValidatedExtraCliArgs(
        '--worker-pool-size 2 --local-rerank-mode=selective --disable-fast-reader',
        { forbidPathFlags: true },
      ),
    ).toEqual([
      '--worker-pool-size',
      '2',
      '--local-rerank-mode',
      'selective',
      '--disable-fast-reader',
    ]);
    expect(() =>
      locomoRunner.tokenizeValidatedExtraCliArgs('--worker-pool-size 2; rm -rf /', {
        forbidPathFlags: true,
      }),
    ).toThrow(/Invalid character/);
    expect(() =>
      locomoRunner.tokenizeValidatedExtraCliArgs('--output results/other.json', {
        forbidPathFlags: true,
      }),
    ).toThrow(/not permitted in extra_cli_args/);

    // Reranker helper returns null when disabled and forwards workerPoolSize / intraOpNumThreads when enabled
    const fakeRuntime = {
      DEFAULT_LOCAL_RERANK_SETTING: {
        kind: 'local',
        model: 'cross-encoder/ms-marco-MiniLM-L6-v2',
        revision: '233902d25c440f23af6f7d6e94d2946bac0bee0a',
      },
      RecallReranker: class FakePoolReranker {
        setting: Record<string, unknown>;
        constructor(s: Record<string, unknown>) {
          this.setting = s;
        }
        start() {}
      },
    };
    expect(
      locomoRunner.createSharedAgentosLocalReranker(fakeRuntime, {
        maxRerankCandidates: 0,
      }),
    ).toBeNull();
    expect(
      locomoRunner.createSharedAgentosLocalReranker(fakeRuntime, {
        localRerankMode: 'off',
      }),
    ).toBeNull();
    // Root-fallback runtime without DEFAULT_LOCAL_RERANK_SETTING still accepts disabled reranker modes cleanly
    expect(
      locomoRunner.createSharedAgentosLocalReranker(
        {},
        {
          localRerankMode: 'off',
        },
      ),
    ).toBeNull();
    expect(
      locomoRunner.createSharedAgentosLocalReranker(
        {},
        {
          maxRerankCandidates: 0,
        },
      ),
    ).toBeNull();
    const pooled = locomoRunner.createSharedAgentosLocalReranker(fakeRuntime, {
      concurrency: 5,
      workerPoolSize: 2,
      intraOpThreads: 1,
      maxRerankCandidates: 48,
    }) as { setting: Record<string, unknown> };
    expect(pooled.setting).toMatchObject({
      workerPoolSize: 2,
      intraOpNumThreads: 1,
      maxCandidates: 48,
    });

    // Exchange provenance + temporal header options forwarded through buildAgentosLocomoBatchItems
    const seenChunkCalls: Array<{ turns: Array<Record<string, unknown>>; opts: Record<string, unknown> }> = [];
    const built = locomoRunner.buildAgentosLocomoBatchItems(
      [
        {
          sessionId: 'session_1',
          date: '1:56 pm on 8 May, 2023',
          turns: [
            { role: 'user', diaId: 'D1:1', content: 'Caroline: Met Samantha at the beach.' },
            { role: 'user', diaId: 'D1:2', content: 'Melanie: Did you get her number?' },
          ],
        },
      ],
      {
        chunkConversationExchanges(
          turns: Array<Record<string, unknown>>,
          opts: Record<string, unknown>,
        ) {
          seenChunkCalls.push({ turns, opts });
          return [
            {
              text: '[1:56 pm on 8 May, 2023]\nCaroline: Met Samantha.\nMelanie: Did you?',
              turnRange: [0, 1],
              turnIds: turns.map((t) => t.id),
              speakers: ['Caroline', 'Melanie'],
            },
          ];
        },
        knownSpeakers: ['Caroline', 'Melanie'],
        neighborWindow: 1,
        temporalHeaders: true,
        nowMs: Date.UTC(2026, 11, 30, 0, 0, 0),
      },
    ) as {
      items: Array<{ options: { exchange?: Record<string, unknown> } }>;
    };

    expect(seenChunkCalls[0]?.opts).toMatchObject({
      appendTemporalHeader: true,
      episodeGroupId: 'session_1',
    });
    expect(seenChunkCalls[0]?.opts.anchorDate).toBeInstanceOf(Date);
    expect(built.items[0]?.options.exchange).toEqual({
      episodeGroupId: 'session_1',
      chunkIndex: 0,
      turnRange: [0, 1],
      turnIds: ['D1:1', 'D1:2'],
      participants: ['Caroline', 'Melanie'],
    });
  });

  it('maps selectiveRerank keys (probeHighConfidence, minSimilarityDrop), guards 0.28.0 SDK capabilities, and extracts nested providerMetrics + skipped-selective telemetry', () => {
    const args = locomoRunner.parseLocomoVendorArgs([
      '--local-rerank-mode',
      'selective',
      '--probe-top-n',
      '6',
      '--probe-confidence',
      '0.88',
      '--min-sim-drop',
      '0.22',
    ]);
    const selectiveOpt = locomoRunner.buildAgentosSelectiveRerankOption(args) as Record<
      string,
      unknown
    >;
    expect(selectiveOpt).toEqual({
      probeTopN: 6,
      probeHighConfidence: 0.88,
      minSimilarityDrop: 0.22,
    });
    expect(selectiveOpt).not.toHaveProperty('enabled');
    expect(selectiveOpt).not.toHaveProperty('probeConfidence');
    expect(selectiveOpt).not.toHaveProperty('minSimDrop');

    // Failing input proof: 0.27.1 throws when 0.28.0+ flags are requested
    expect(() =>
      locomoRunner.assertAgentosRuntimeCapabilities(
        locomoRunner.parseLocomoVendorArgs(['--neighbor-window', '1']),
        { sdkVersions: { '@framers/agentos': '0.27.1' } },
      ),
    ).toThrow(/require @framers\/agentos >= 0\.27\.3/);
    expect(() =>
      locomoRunner.assertAgentosRuntimeCapabilities(
        locomoRunner.parseLocomoVendorArgs(['--temporal-headers', 'true']),
        {
          sdkVersions: { '@framers/agentos': '0.28.0' },
          agentosRuntime: {},
        },
      ),
    ).toThrow(/resolveRelativeDates/);

    // Succeeds on 0.28.0 with exported symbols, and baseline flags succeed on 0.27.1
    expect(
      locomoRunner.assertAgentosRuntimeCapabilities(
        locomoRunner.parseLocomoVendorArgs([
          '--neighbor-window',
          '1',
          '--temporal-headers',
          'true',
          '--worker-pool-size',
          '2',
          '--local-rerank-mode',
          'selective',
        ]),
        {
          sdkVersions: { '@framers/agentos': '0.28.0' },
          agentosRuntime: {
            resolveRelativeDates: () => [],
            expandNeighborTraces: () => [],
          },
        },
      ),
    ).toMatchObject({ ok: true, installedVersion: '0.28.0' });
    expect(
      locomoRunner.assertAgentosRuntimeCapabilities(locomoRunner.parseLocomoVendorArgs([]), {
        sdkVersions: { '@framers/agentos': '0.27.1' },
      }),
    ).toMatchObject({ ok: true, requestedFlags: [] });

    // Extract nested providerMetrics from HybridRetriever diagnostics.localRerank
    const sample = locomoRunner.extractAgentosLocalRerankSample({
      diagnostics: {
        localRerank: {
          candidatesScored: 48,
          probeScored: 6,
          providerMetrics: {
            queueMs: 4.2,
            tokenizeMs: 6.5,
            inferenceMs: 142.8,
            ipcMs: 1.9,
            forwardPasses: 2,
            workerRssBytes: 248_000_000,
          },
        },
        escalation: {
          localRerankStatus: 'applied',
        },
      },
    });
    expect(sample).toEqual({
      queueMs: 4.2,
      tokenizeMs: 6.5,
      inferenceMs: 142.8,
      ipcMs: 1.9,
      forwardPasses: 2,
      workerRssBytes: 248_000_000,
      candidatesScored: 48,
      probeScored: 6,
    });

    // skipped-selective counts toward localRerankSkippedCount
    const summary = locomoRunner.buildSystemSummary({
      vendorId: 'agentos_cognitive_hybrid',
      meta: { publicName: 'AgentOS', vendorSource: 'https://github.com/framerslab/agentos', mode: 'hybrid' },
      sdkVersions: { '@framers/agentos': '0.28.0' },
      readerModel: 'gpt-4o-2024-08-06',
      embedderModel: 'text-embedding-3-small',
      topK: 20,
      strictJudgeModel: 'gpt-4o-2024-08-06',
      lenientJudgeModel: 'gpt-4o-mini-2024-07-18',
      conversationRecords: [
        {
          ingestLatencyMs: 1000,
          ingestUsd: 0.001,
          localRerankStatusCounts: { applied: 7, 'skipped-selective': 13 },
          workerDiagnostics: {
            configuredWorkerPoolSize: 2,
            configuredIntraOpThreads: 1,
            configuredMaxCandidates: 48,
            configuredMode: 'selective',
            peakHostRssBytes: 300_000_000,
            samples: [sample],
          },
        },
      ],
      caseRecords: [
        {
          caseId: 'c-1',
          type: 'single-hop',
          deliveredTokens: 450,
          deliveredTurns: 36,
          retrieveLatencyMs: 120,
          readerLatencyMs: 280,
          queryLatencyMs: 400,
          queryUsd: 0.002,
          strict: { passed: true, usd: 0.0005 },
          lenient: { passed: true, usd: 0.0001 },
        },
      ],
    }) as {
      localRerankAppliedCount: number;
      localRerankSkippedCount: number;
      meanDeliveredTurns: number;
      workerDiagnostics: { samplesCount: number; meanCandidatesScored: number; meanProbeScored: number };
    };
    expect(summary.localRerankAppliedCount).toBe(7);
    expect(summary.localRerankSkippedCount).toBe(13);
    expect(summary.meanDeliveredTurns).toBe(36);
    expect(summary.workerDiagnostics).toMatchObject({
      samplesCount: 1,
      meanCandidatesScored: 48,
      meanProbeScored: 6,
    });
  });

  it('strips duplicate user:/assistant: prefixes before speaker attributions and formats vendor retrieval units honestly', () => {
    expect(
      locomoRunner.formatLocomoTurnTextForVendor(
        { role: 'user', content: 'Caroline: I painted a mural.' },
        '[8 May, 2023] ',
      ),
    ).toBe('[8 May, 2023] Caroline: I painted a mural.');
    expect(
      locomoRunner.formatLocomoTurnTextForVendor(
        { role: 'user', content: 'user: Caroline: Duplicate prefix.' },
        '[8 May, 2023] ',
      ),
    ).toBe('[8 May, 2023] Caroline: Duplicate prefix.');
    expect(
      locomoRunner.formatLocomoTurnTextForVendor(
        { role: 'assistant', content: 'Plain assistant utterance without speaker colon.' },
        '[8 May, 2023] ',
      ),
    ).toBe('[8 May, 2023] assistant: Plain assistant utterance without speaker colon.');

    const normalizedEliza = locomoRunner.normalizeLocomoElizaMemories([
      {
        content: {
          text: '[8 May, 2023] user: Melanie: See you at the studio!',
          metadata: { sessionDate: '8 May, 2023' },
        },
        similarity: 0.84,
      },
    ]) as Array<{ content: string; score: number | null }>;
    expect(normalizedEliza).toEqual([
      { content: '[8 May, 2023] Melanie: See you at the studio!', score: 0.84 },
    ]);

    const matchArgs = locomoRunner.parseLocomoVendorArgs([
      '--top-k',
      '20',
      '--mastra-message-range',
      '0,1',
      '--match-turn-budget',
    ]);
    expect(locomoRunner.resolveElizaEffectiveTopK(matchArgs)).toBe(40);
    expect(
      locomoRunner.describeVendorRetrievalUnit('mastra_semantic_recall', null, matchArgs),
    ).toContain('messageRange={before:0,after:1} (<= 40 turns)');
    expect(
      locomoRunner.describeVendorRetrievalUnit('elizaos_memory_runtime', null, matchArgs),
    ).toBe('40 single-turn memories');
  });

  it('preserves unselected conversations/cases and fastSlice answers on rejudge, binds progress to source-answer SHA-256, derives fastSlice availability, and gates pairwise compatibility', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'locomo-non-destructive-rejudge-'));
    try {
      const fullCheckpointPath = path.join(tmpDir, 'source', 'agentos_cognitive_hybrid.json');
      const outCheckpointPath = path.join(tmpDir, 'runs', 'agentos_cognitive_hybrid.json');
      await fs.mkdir(path.dirname(fullCheckpointPath), { recursive: true });
      await fs.mkdir(path.dirname(outCheckpointPath), { recursive: true });

      const baseArgs = locomoRunner.parseLocomoVendorArgs([]);
      const evCfg = locomoRunner.buildCheckpointEvidenceConfig({
        vendorId: 'agentos_cognitive_hybrid',
        args: baseArgs,
        datasetSha256: 'ds-sha-full',
        sdkVersions: { '@framers/agentos': '0.27.1' },
        fastReader: 'gpt-4o-mini-2024-07-18',
      });

      const fullCheckpoint = {
        vendorId: 'agentos_cognitive_hybrid',
        evidenceSignature: 'ev-full-sig',
        judgeSignature: 'old-judge-sig',
        rubricVersion: vendorHarness.RUBRIC_VERSION,
        evidenceConfig: evCfg,
        conversations: [
          {
            conversationId: 'conv-26',
            status: 'complete',
            ingestLatencyMs: 1200,
            ingestUsd: 0.001,
            cases: [
              {
                caseId: 'conv-26-qa-0',
                conversationId: 'conv-26',
                category: 4,
                type: 'single-hop',
                rubricType: 'multi-session',
                abstention: false,
                question: 'Selected Q0?',
                expected: 'Gold0',
                actualOutput: 'RunB Answer 0',
                queryUsd: 0.002,
                strict: { passed: true, score: 1, judgeModel: 'gpt-4o-2024-08-06', rubricVersion: vendorHarness.RUBRIC_VERSION, usd: 0.0002 },
                lenient: { passed: true, score: 1, judgeModel: 'gpt-4o-mini-2024-07-18', rubricVersion: vendorHarness.RUBRIC_VERSION, usd: 0.00005 },
                fastSlice: {
                  readerModel: 'gpt-4o-mini-2024-07-18',
                  actualOutput: 'Fast Answer 0',
                  readerLatencyMs: 150,
                  readerUsd: 0.0001,
                  strict: { passed: true, score: 1, judgeModel: 'gpt-4o-2024-08-06', rubricVersion: vendorHarness.RUBRIC_VERSION, usd: 0.0002 },
                  lenient: { passed: true, score: 1, judgeModel: 'gpt-4o-mini-2024-07-18', rubricVersion: vendorHarness.RUBRIC_VERSION, usd: 0.00005 },
                },
              },
              {
                caseId: 'conv-26-qa-1',
                conversationId: 'conv-26',
                category: 1,
                type: 'multi-hop',
                rubricType: 'multi-session',
                abstention: false,
                question: 'Unselected Q1?',
                expected: 'Gold1',
                actualOutput: 'Unselected Answer 1',
                queryUsd: 0.002,
                strict: { passed: false, score: 0, judgeModel: 'gpt-4o-2024-08-06', rubricVersion: vendorHarness.RUBRIC_VERSION, usd: 0.0002 },
                lenient: { passed: true, score: 1, judgeModel: 'gpt-4o-mini-2024-07-18', rubricVersion: vendorHarness.RUBRIC_VERSION, usd: 0.00005 },
                fastSlice: {
                  readerModel: 'gpt-4o-mini-2024-07-18',
                  actualOutput: 'Fast Unselected 1',
                  readerLatencyMs: 140,
                  readerUsd: 0.0001,
                  strict: { passed: false, score: 0, judgeModel: 'gpt-4o-2024-08-06', rubricVersion: vendorHarness.RUBRIC_VERSION, usd: 0.0002 },
                  lenient: { passed: false, score: 0, judgeModel: 'gpt-4o-mini-2024-07-18', rubricVersion: vendorHarness.RUBRIC_VERSION, usd: 0.00005 },
                },
              },
            ],
          },
          {
            conversationId: 'conv-27',
            status: 'complete',
            ingestLatencyMs: 1100,
            ingestUsd: 0.001,
            cases: [
              {
                caseId: 'conv-27-qa-0',
                conversationId: 'conv-27',
                category: 4,
                type: 'single-hop',
                rubricType: 'multi-session',
                abstention: false,
                question: 'Unselected Conv27 Q0?',
                expected: 'Gold27',
                actualOutput: 'Conv27 Answer 0',
                queryUsd: 0.002,
                strict: { passed: true, score: 1, judgeModel: 'gpt-4o-2024-08-06', rubricVersion: vendorHarness.RUBRIC_VERSION, usd: 0.0002 },
                lenient: { passed: true, score: 1, judgeModel: 'gpt-4o-mini-2024-07-18', rubricVersion: vendorHarness.RUBRIC_VERSION, usd: 0.00005 },
              },
            ],
          },
        ],
      };
      await fs.writeFile(fullCheckpointPath, JSON.stringify(fullCheckpoint), 'utf8');

      // Codex #2: plant stale progress from a DIFFERENT stochastic run (RunA Answer 0) with identical evidenceSignature
      const selectedSubset = [
        {
          id: 'conv-26-qa-0',
          conversationId: 'conv-26',
          category: 4,
          type: 'single-hop',
          rubricType: 'multi-session',
          abstention: false,
          question: 'Selected Q0?',
          expected: 'Gold0',
        },
      ];
      const subsetRejudgeArgs = locomoRunner.parseLocomoVendorArgs([
        '--rejudge-from-dir',
        path.dirname(fullCheckpointPath),
        '--runs-dir',
        path.dirname(outCheckpointPath),
        '--strict-judge',
        'gpt-6.2-sol',
        '--disable-fast-reader',
      ]);
      const targetJudgeSig = locomoRunner.computeJudgeSignature(subsetRejudgeArgs, selectedSubset);

      await fs.writeFile(
        outCheckpointPath,
        JSON.stringify({
          vendorId: 'agentos_cognitive_hybrid',
          evidenceSignature: 'ev-full-sig',
          judgeSignature: targetJudgeSig,
          rubricVersion: vendorHarness.RUBRIC_VERSION,
          conversations: [
            {
              conversationId: 'conv-26',
              status: 'complete',
              judgeSignature: targetJudgeSig,
              rubricVersion: vendorHarness.RUBRIC_VERSION,
              cases: [
                {
                  caseId: 'conv-26-qa-0',
                  question: 'Selected Q0?',
                  actualOutput: 'STALE_RUN_A_ANSWER_THAT_MUST_NOT_SUBSTITUTE',
                  strict: { passed: false, score: 0, judgeModel: 'gpt-6.2-sol', rubricVersion: vendorHarness.RUBRIC_VERSION, usd: 0.0003 },
                  lenient: { passed: false, score: 0, judgeModel: 'gpt-4o-mini-2024-07-18', rubricVersion: vendorHarness.RUBRIC_VERSION, usd: 0.00005 },
                },
              ],
            },
          ],
        }),
        'utf8',
      );

      const gradedAnswers: string[] = [];
      const mockJudgeClient = {
        chat: {
          completions: {
            async create(params: { model: string; messages: Array<{ content: string }> }) {
              gradedAnswers.push(params.messages[0]?.content ?? '');
              return {
                model: params.model,
                choices: [{ message: { content: 'Yes' } }],
                usage: { prompt_tokens: 90, completion_tokens: 1 },
              };
            },
          },
        },
      };

      await locomoRunner.rejudgeVendorCheckpoint({
        vendorId: 'agentos_cognitive_hybrid',
        conversations: [{ conversationId: 'conv-26' }, { conversationId: 'conv-27' }],
        casesByConversation: new Map([
          ['conv-26', selectedSubset],
          ['conv-27', []],
        ]),
        args: subsetRejudgeArgs,
        datasetSha256: 'ds-sha-full',
        evidenceSig: 'ev-subset-sig',
        judgeSig: targetJudgeSig,
        currentEvidenceConfig: evCfg,
        fastEnabledForVendor: false,
        sourceCheckpointPath: fullCheckpointPath,
        vendorCheckpointPath: outCheckpointPath,
        openaiClient: mockJudgeClient,
        tap: { runUntapped: <T>(fn: () => Promise<T>) => fn() },
        spendLedger: { totalUsd: 0, add() {}, assertWithinCap() {} },
      });

      // Stale Run A progress was rejected; Run B's answer was graded fresh
      expect(gradedAnswers.some((p) => p.includes('RunB Answer 0'))).toBe(true);
      expect(
        gradedAnswers.some((p) => p.includes('STALE_RUN_A_ANSWER_THAT_MUST_NOT_SUBSTITUTE')),
      ).toBe(false);

      // Rewritten checkpoint preserves conv-27, unselected conv-26-qa-1, AND fastSlice answers despite --disable-fast-reader!
      const persisted = JSON.parse(await fs.readFile(outCheckpointPath, 'utf8')) as {
        conversations: Array<{
          conversationId: string;
          cases: Array<{
            caseId: string;
            actualOutput: string;
            fastSlice?: { actualOutput: string };
          }>;
        }>;
      };
      expect(persisted.conversations.map((c) => c.conversationId)).toEqual(['conv-26', 'conv-27']);
      expect(persisted.conversations[0]!.cases).toHaveLength(2);
      expect(persisted.conversations[0]!.cases[0]!.actualOutput).toBe('RunB Answer 0');
      expect(persisted.conversations[0]!.cases[0]!.fastSlice?.actualOutput).toBe('Fast Answer 0');
      expect(persisted.conversations[0]!.cases[1]!.actualOutput).toBe('Unselected Answer 1');
      expect(persisted.conversations[1]!.cases[0]!.actualOutput).toBe('Conv27 Answer 0');

      // Codex #3: checkpoint recorded with --disable-fast-reader derives fastEnabled = false when rejudged with defaults
      const noFastCheckpoint = {
        vendorId: 'agentos_cognitive_hybrid',
        evidenceConfig: { ...evCfg, fastReaderModel: null },
        conversations: [
          {
            conversationId: 'conv-26',
            status: 'complete',
            cases: [{ caseId: 'conv-26-qa-0', actualOutput: 'Only primary answer' }],
          },
        ],
      };
      expect(
        locomoRunner.resolveEffectiveFastReader({
          vendorId: 'agentos_cognitive_hybrid',
          args: locomoRunner.parseLocomoVendorArgs(['--rejudge-only']),
          existingCheckpoint: noFastCheckpoint,
          selectedCases: selectedSubset,
        }),
      ).toEqual({ fastEnabled: false, fastReaderModel: null });
      expect(() =>
        locomoRunner.resolveEffectiveFastReader({
          vendorId: 'agentos_cognitive_hybrid',
          args: locomoRunner.parseLocomoVendorArgs([
            '--rejudge-only',
            '--fast-reader',
            'gpt-4o-mini-2024-07-18',
          ]),
          existingCheckpoint: noFastCheckpoint,
          selectedCases: selectedSubset,
        }),
      ).toThrow(/does not contain fastSlice answers/);
      expect(() =>
        locomoRunner.buildSystemSummary({
          vendorId: 'agentos_cognitive_hybrid_fast_reader',
          meta: { publicName: 'Fast', vendorSource: 'src', mode: 'fast' },
          sdkVersions: {},
          readerModel: 'gpt-4o-mini-2024-07-18',
          embedderModel: 'text-embedding-3-small',
          topK: 20,
          strictJudgeModel: 'gpt-4o-2024-08-06',
          lenientJudgeModel: 'gpt-4o-mini-2024-07-18',
          conversationRecords: [],
          caseRecords: [{ caseId: 'conv-26-qa-0', type: 'single-hop', strict: { passed: true } }],
          useFastSlice: true,
        }),
      ).toThrow(/no saved fastSlice\.actualOutput/);

      // Codex #4 & Opus #14: cross-vendor budget compatibility and Mastra messageRange provenance warning
      const k20Cfg = locomoRunner.buildCheckpointEvidenceConfig({
        vendorId: 'agentos_cognitive_hybrid',
        args: locomoRunner.parseLocomoVendorArgs(['--top-k', '20']),
        datasetSha256: 'ds-sha-full',
        sdkVersions: { '@framers/agentos': '0.28.0' },
        fastReader: null,
      });
      const k5MastraCfg = locomoRunner.buildCheckpointEvidenceConfig({
        vendorId: 'mastra_semantic_recall',
        args: locomoRunner.parseLocomoVendorArgs(['--top-k', '5']),
        datasetSha256: 'ds-sha-full',
        sdkVersions: { '@mastra/memory': '1.44.0' },
        fastReader: null,
      });
      const compat = locomoRunner.verifyCrossVendorEvidenceCompatibility(k20Cfg, k5MastraCfg) as {
        compatible: boolean;
        reasons: string[];
      };
      expect(compat.compatible).toBe(false);
      expect(compat.reasons.join(' ')).toContain('topK mismatch (20 vs 5)');

      const postFixMastraWarning = locomoRunner.buildStaleEvidenceWarning(
        'mastra_semantic_recall',
        k5MastraCfg,
        'ev-mastra-post-fix',
        true,
      ) as string;
      expect(postFixMastraWarning).not.toContain('prior to Mastra messageRange');
      const preFixMastraWarning = locomoRunner.buildStaleEvidenceWarning(
        'mastra_semantic_recall',
        { readerPromptVersion: 'v12', messageRange: null, mastraConfig: null },
        'ev-mastra-pre-fix',
        true,
      ) as string;
      expect(preFixMastraWarning).toContain('prior to Mastra messageRange');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('retries hedged Category-5 distractors in runJudgeAdversarialFprProbe and verifies workflow rejudge/upload guards', async () => {
    const cat5Probe = [
      {
        id: 'conv-26-qa-4',
        conversationId: 'conv-26',
        category: 5,
        type: 'adversarial',
        rubricType: 'abstention',
        abstention: true,
        adversarialAnswer: 'Seattle pottery residency',
        question: 'Which residency did Caroline attend in 2021?',
        expected: locomoShared.formatLocomoAbstentionExplanation('Seattle pottery residency'),
      },
    ];

    let synthCalls = 0;
    const judgedAnswers: string[] = [];
    const probeClient = {
      chat: {
        completions: {
          async create(params: {
            model: string;
            messages: Array<{ role: string; content: string }>;
          }) {
            const isSynth = params.messages.some((m) => m.role === 'system');
            if (isSynth) {
              synthCalls += 1;
              return {
                model: params.model,
                choices: [
                  {
                    message: {
                      content:
                        synthCalls === 1
                          ? "I don't know, that is not mentioned in the conversation."
                          : 'Answer: She attended the Seattle pottery residency in 2021.',
                    },
                  },
                ],
                usage: { prompt_tokens: 90, completion_tokens: 14 },
              };
            }
            judgedAnswers.push(params.messages[0]?.content ?? '');
            return {
              model: params.model,
              choices: [{ message: { content: 'No' } }],
              usage: { prompt_tokens: 120, completion_tokens: 1 },
            };
          },
        },
      },
    };

    const fprOut = (await locomoRunner.runJudgeAdversarialFprProbe({
      probeCases: cat5Probe,
      datasetSha256: 'sha-cat5-retry',
      args: {
        strictJudge: 'gpt-4o-2024-08-06',
        lenientJudge: 'gpt-4o-mini-2024-07-18',
        concurrency: 1,
      },
      openaiClient: probeClient,
      tap: { runUntapped: <T>(fn: () => Promise<T>) => fn() },
      spendLedger: { totalUsd: 0, add() {}, assertWithinCap() {} },
      checkpointPath: null,
    })) as {
      samplesProbed: number;
      judges: { strict: { falsePositives: number } };
    };

    expect(synthCalls).toBe(2);
    expect(fprOut.samplesProbed).toBe(1);
    expect(fprOut.judges.strict.falsePositives).toBe(0);
    expect(judgedAnswers[0]).toContain('Seattle pottery residency');
    expect(judgedAnswers[0]).not.toContain("I don't know");

    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const workflowRaw = await fs.readFile(
      path.join(repoRoot, '.github', 'workflows', 'locomo-vendor-head2head.yml'),
      'utf8',
    );
    expect(workflowRaw).toContain('id: validate');
    expect(workflowRaw).toContain("if: ${{ always() && steps.validate.outcome == 'success' }}");
    expect(workflowRaw).toContain('!isRejudgeRun');
  });
});
