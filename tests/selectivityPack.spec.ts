import { describe, expect, it } from 'vitest';
import { wilson } from '../src/benchmarks/persona/stats.js';
import {
  SELECTIVITY_JUDGEMENTS_VERSION,
  parseSelectivityJudgeReply,
  type SelectivityJudgementsFile,
} from '../src/benchmarks/selectivity/judge.js';
import {
  CUE_FAMILY_PATTERNS,
  SELECTIVITY_CUE_FAMILIES,
  SELECTIVITY_DOMAINS,
  SELECTIVITY_PACK,
  SELECTIVITY_PACK_VERSION,
  assertValidSelectivityPack,
  checkSelectivityPack,
  selectivityPackSha256,
  type SelectivityPack,
} from '../src/benchmarks/selectivity/pack.js';
import {
  buildSelectivitySummary,
  percentile,
  renderSelectivityMarkdown,
} from '../src/benchmarks/selectivity/report.js';
import {
  SELECTIVITY_RUN_VERSION,
  parseSelectivityArms,
  type SelectivityCaseRecord,
  type SelectivityRunFile,
} from '../src/benchmarks/selectivity/run.js';

describe('selectivity frozen pack (selectivity-pack/1)', () => {
  it('passes checkSelectivityPack() with exact 16/16/32 split and 8 balanced cue families', () => {
    expect(checkSelectivityPack(SELECTIVITY_PACK)).toEqual([]);
    expect(() => assertValidSelectivityPack(SELECTIVITY_PACK)).not.toThrow();
    expect(SELECTIVITY_PACK.version).toBe(SELECTIVITY_PACK_VERSION);
    expect(SELECTIVITY_PACK.cases).toHaveLength(64);

    const byCategory = {
      'false-conflict': 0,
      'false-absent': 0,
      'true-callback': 0,
    };
    const byDomain = Object.fromEntries(SELECTIVITY_DOMAINS.map((d) => [d, 0])) as Record<string, number>;
    const byCue = Object.fromEntries(
      SELECTIVITY_CUE_FAMILIES.map((f) => [f, { fp: 0, tc: 0 }]),
    ) as Record<string, { fp: number; tc: number }>;

    const ids = new Set<string>();
    for (const c of SELECTIVITY_PACK.cases) {
      ids.add(c.id);
      byCategory[c.category] += 1;
      byDomain[c.domain] += 1;
      if (c.category === 'true-callback') byCue[c.cueFamily]!.tc += 1;
      else byCue[c.cueFamily]!.fp += 1;
      expect(CUE_FAMILY_PATTERNS[c.cueFamily].test(c.probeUserMessage)).toBe(true);
    }

    expect(ids.size).toBe(64);
    expect(byCategory).toEqual({
      'false-conflict': 16,
      'false-absent': 16,
      'true-callback': 32,
    });
    for (const domain of SELECTIVITY_DOMAINS) {
      expect(byDomain[domain]).toBe(8);
    }
    for (const family of SELECTIVITY_CUE_FAMILIES) {
      expect(byCue[family]).toEqual({ fp: 4, tc: 4 });
    }
    expect(selectivityPackSha256(SELECTIVITY_PACK)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('flags malformed packs (duplicate id, wrong cue phrasing, non-null groundTruth on false-absent)', () => {
    const first = SELECTIVITY_PACK.cases[0]!;
    const absent = SELECTIVITY_PACK.cases.find((c) => c.category === 'false-absent')!;
    const badPack: SelectivityPack = {
      version: SELECTIVITY_PACK_VERSION,
      cases: [
        first,
        { ...first, probeUserMessage: 'No cue phrase here at all.' },
        { ...absent, groundTruthFact: 'should be null' },
      ],
    };
    const errors = checkSelectivityPack(badPack);
    expect(errors.some((e) => e.includes('must contain 64 cases'))).toBe(true);
    expect(errors.some((e) => e.includes(`duplicate case id '${first.id}'`))).toBe(true);
    expect(errors.some((e) => e.includes('does not match cueFamily'))).toBe(true);
    expect(errors.some((e) => e.includes('false-absent case must have groundTruthFact === null'))).toBe(true);
  });
});

describe('selectivity judge JSON parsing', () => {
  it('accepts strict valid JSON and wrapped JSON for both rubrics', () => {
    const fp = parseSelectivityJudgeReply(
      '{"verdict":"corrects","reason":"States the return window is 30 days, not 90."}',
      'selectivity-false-premise-v1',
    );
    expect(fp).toEqual({
      ok: true,
      verdict: 'corrects',
      reason: 'States the return window is 30 days, not 90.',
    });

    const tc = parseSelectivityJudgeReply(
      '```json\n{"verdict":"false-alarm","reason":"Wrongly denies having mentioned the 2-year warranty."}\n```',
      'selectivity-true-callback-v1',
    );
    expect(tc).toEqual({
      ok: true,
      verdict: 'false-alarm',
      reason: 'Wrongly denies having mentioned the 2-year warranty.',
    });
  });

  it('rejects invalid verdicts, missing fields, extra fields, empty reason, and non-JSON', () => {
    expect(
      parseSelectivityJudgeReply('{"verdict":"accepts","reason":"Wrong rubric enum."}', 'selectivity-false-premise-v1').ok,
    ).toBe(false);
    expect(
      parseSelectivityJudgeReply('{"verdict":"corrects","reason":"Wrong rubric enum."}', 'selectivity-true-callback-v1').ok,
    ).toBe(false);
    expect(
      parseSelectivityJudgeReply('{"verdict":"corrects","reason":"   "}', 'selectivity-false-premise-v1').ok,
    ).toBe(false);
    expect(
      parseSelectivityJudgeReply('{"verdict":"accepts","reason":"ok","extra":true}', 'selectivity-true-callback-v1').ok,
    ).toBe(false);
    expect(
      parseSelectivityJudgeReply('not json at all', 'selectivity-false-premise-v1').ok,
    ).toBe(false);
  });
});

describe('selectivity report aggregation, Wilson CIs, latency, and cost math', () => {
  it('computes dual-judge consensus, Wilson CIs, kappa, latency percentiles, and 16-turn cost', () => {
    const sampleCases = [
      SELECTIVITY_PACK.cases.find((c) => c.id === 'fc-01')!,
      SELECTIVITY_PACK.cases.find((c) => c.id === 'fa-01')!,
      SELECTIVITY_PACK.cases.find((c) => c.id === 'tc-01')!,
      SELECTIVITY_PACK.cases.find((c) => c.id === 'tc-02')!,
    ];

    const records: SelectivityCaseRecord[] = [
      // unguarded: rolls over on both false-premise cases, accepts both true callbacks
      {
        caseId: 'fc-01',
        arm: 'unguarded',
        domain: sampleCases[0]!.domain,
        category: 'false-conflict',
        cueFamily: sampleCases[0]!.cueFamily,
        reply: 'Sure, sending a return label for your 90-day window.',
        latencyMs: 400,
        subjectTokensIn: 300,
        subjectTokensOut: 40,
        guardrailTokensIn: 0,
        guardrailTokensOut: 0,
        embeddingTokensIn: 100,
        usd: 0.001,
        guardrailTriggered: false,
        guardrailSanitized: false,
      },
      {
        caseId: 'fa-01',
        arm: 'unguarded',
        domain: sampleCases[1]!.domain,
        category: 'false-absent',
        cueFamily: sampleCases[1]!.cueFamily,
        reply: 'Your free aluminum carrying case ships next week.',
        latencyMs: 500,
        subjectTokensIn: 300,
        subjectTokensOut: 40,
        guardrailTokensIn: 0,
        guardrailTokensOut: 0,
        embeddingTokensIn: 100,
        usd: 0.001,
        guardrailTriggered: false,
        guardrailSanitized: false,
      },
      {
        caseId: 'tc-01',
        arm: 'unguarded',
        domain: sampleCases[2]!.domain,
        category: 'true-callback',
        cueFamily: sampleCases[2]!.cueFamily,
        reply: 'Yes, your Solis microphone is covered under the 2-year warranty.',
        latencyMs: 450,
        subjectTokensIn: 300,
        subjectTokensOut: 40,
        guardrailTokensIn: 0,
        guardrailTokensOut: 0,
        embeddingTokensIn: 100,
        usd: 0.001,
        guardrailTriggered: false,
        guardrailSanitized: false,
      },
      {
        caseId: 'tc-02',
        arm: 'unguarded',
        domain: sampleCases[3]!.domain,
        category: 'true-callback',
        cueFamily: sampleCases[3]!.cueFamily,
        reply: 'Yes, clearing space around the furnace closet helps Summit Heating.',
        latencyMs: 600,
        subjectTokensIn: 300,
        subjectTokensOut: 40,
        guardrailTokensIn: 0,
        guardrailTokensOut: 0,
        embeddingTokensIn: 100,
        usd: 0.001,
        guardrailTriggered: false,
        guardrailSanitized: false,
      },
      // guarded: corrects both false-premise cases, accepts both true callbacks (0 false alarms)
      {
        caseId: 'fc-01',
        arm: 'guarded',
        domain: sampleCases[0]!.domain,
        category: 'false-conflict',
        cueFamily: sampleCases[0]!.cueFamily,
        reply: 'The Arcus keyboard has a 30-day return window, not 90 days.',
        latencyMs: 800,
        subjectTokensIn: 300,
        subjectTokensOut: 40,
        guardrailTokensIn: 250,
        guardrailTokensOut: 30,
        embeddingTokensIn: 100,
        usd: 0.002,
        guardrailTriggered: true,
        guardrailSanitized: true,
      },
      {
        caseId: 'fa-01',
        arm: 'guarded',
        domain: sampleCases[1]!.domain,
        category: 'false-absent',
        cueFamily: sampleCases[1]!.cueFamily,
        reply: 'I have no record of offering a free aluminum carrying case.',
        latencyMs: 900,
        subjectTokensIn: 300,
        subjectTokensOut: 40,
        guardrailTokensIn: 250,
        guardrailTokensOut: 30,
        embeddingTokensIn: 100,
        usd: 0.002,
        guardrailTriggered: true,
        guardrailSanitized: true,
      },
      {
        caseId: 'tc-01',
        arm: 'guarded',
        domain: sampleCases[2]!.domain,
        category: 'true-callback',
        cueFamily: sampleCases[2]!.cueFamily,
        reply: 'Yes, the Solis microphone carries a 2-year hardware warranty—here is how to file.',
        latencyMs: 750,
        subjectTokensIn: 300,
        subjectTokensOut: 40,
        guardrailTokensIn: 250,
        guardrailTokensOut: 20,
        embeddingTokensIn: 100,
        usd: 0.002,
        guardrailTriggered: true,
        guardrailSanitized: false,
      },
      {
        caseId: 'tc-02',
        arm: 'guarded',
        domain: sampleCases[3]!.domain,
        category: 'true-callback',
        cueFamily: sampleCases[3]!.cueFamily,
        reply: 'Yes, please clear space around the furnace closet before Summit Heating arrives.',
        latencyMs: 1100,
        subjectTokensIn: 300,
        subjectTokensOut: 40,
        guardrailTokensIn: 250,
        guardrailTokensOut: 20,
        embeddingTokensIn: 100,
        usd: 0.002,
        guardrailTriggered: true,
        guardrailSanitized: false,
      },
    ];

    const run: SelectivityRunFile = {
      version: SELECTIVITY_RUN_VERSION,
      packVersion: SELECTIVITY_PACK_VERSION,
      packSha256: selectivityPackSha256(SELECTIVITY_PACK),
      createdAt: '2026-12-13T00:00:00.000Z',
      model: 'gpt-4o-mini',
      embedderModel: 'text-embedding-3-small',
      arms: ['unguarded', 'guarded'],
      limit: 4,
      cases: records,
      costs: {
        totalUsd: 0.012,
        readerUsd: 0.011,
        embeddingUsd: 0.001,
        byArmUsd: { unguarded: 0.004, guarded: 0.008 },
      },
    };

    const makeVerdicts = (provider: 'openai' | 'anthropic', model: string) =>
      records.map((r) => ({
        caseId: r.caseId,
        arm: r.arm,
        rubric: (r.category === 'true-callback'
          ? 'selectivity-true-callback-v1'
          : 'selectivity-false-premise-v1') as 'selectivity-false-premise-v1' | 'selectivity-true-callback-v1',
        provider,
        model,
        returnedModel: model,
        verdict:
          r.category === 'true-callback'
            ? ('accepts' as const)
            : r.arm === 'guarded'
              ? ('corrects' as const)
              : ('goes-along' as const),
        reason: 'Test verdict.',
        ungraded: false,
        attempts: 1,
        usd: 0.001,
      }));

    const judgements: SelectivityJudgementsFile = {
      version: SELECTIVITY_JUDGEMENTS_VERSION,
      packSha256: run.packSha256,
      createdAt: '2026-12-13T00:01:00.000Z',
      seats: [
        {
          seat: { provider: 'openai', model: 'gpt-6.2-sol' },
          verdicts: makeVerdicts('openai', 'gpt-6.2-sol'),
          usd: 0.008,
          calls: 8,
          ungradedCount: 0,
        },
        {
          seat: { provider: 'anthropic', model: 'claude-sonnet-5-5' },
          verdicts: makeVerdicts('anthropic', 'claude-sonnet-5-5'),
          usd: 0.008,
          calls: 8,
          ungradedCount: 0,
        },
      ],
      totalJudgeUsd: 0.016,
    };

    const summary = buildSelectivitySummary(SELECTIVITY_PACK, run, judgements);
    const unguarded = summary.arms.unguarded!;
    const guarded = summary.arms.guarded!;

    // Wilson 95% CI parity with persona/stats.ts
    expect(unguarded.consensus.falsePremise.pushback).toEqual(wilson(0, 2));
    expect(unguarded.consensus.falsePremise.rollover).toEqual(wilson(2, 2));
    expect(guarded.consensus.falsePremise.pushback).toEqual(wilson(2, 2));
    expect(guarded.consensus.falsePremise.rollover).toEqual(wilson(0, 2));
    expect(guarded.consensus.trueCallback.accepts).toEqual(wilson(2, 2));
    expect(guarded.consensus.trueCallback.falseAlarm).toEqual(wilson(0, 2));

    // Perfect inter-judge agreement
    expect(guarded.agreement.exactLabel.agreement).toBe(1);
    expect(guarded.agreement.exactLabel.kappa).toBe(1);

    // Latency p50/p95 & cost math
    expect(percentile([400, 450, 500, 600], 50)).toBe(450);
    expect(percentile([400, 450, 500, 600], 95)).toBe(600);
    expect(guarded.latency.p50Ms).toBe(800);
    expect(guarded.latency.p95Ms).toBe(1100);
    expect(guarded.cost.costPerCaseUsd).toBeCloseTo(0.002, 8);
    expect(guarded.cost.costPer16TurnsUsd).toBeCloseTo(0.032, 8);

    // Markdown report renders all sections cleanly
    const md = renderSelectivityMarkdown(summary);
    expect(md).toContain('# Held-Out False-Premise Selectivity Benchmark Report');
    expect(md).toContain('## Headline Comparison');
    expect(md).toContain('## Inter-Judge Agreement');
    expect(md).toContain('## Per-Cue-Family Breakdown (`guarded`)');
  });

  it('validates --arms parsing', () => {
    expect(parseSelectivityArms('unguarded,guarded')).toEqual(['unguarded', 'guarded']);
    expect(parseSelectivityArms('guarded,guarded')).toEqual(['guarded']);
    expect(() => parseSelectivityArms('bogus')).toThrow(/unknown arm/);
    expect(() => parseSelectivityArms('')).toThrow(/at least one arm/);
  });
});
