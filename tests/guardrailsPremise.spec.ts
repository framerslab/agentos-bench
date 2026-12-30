/**
 * @file guardrailsPremise.spec.ts
 * @description Unit tests for `src/benchmarks/guardrails/` layout, package export/script wiring,
 * and the extracted `src/benchmarks/guardrails/premise/` (`false-premise-v1`) rubric, parser,
 * pushback/rollover aggregation, calibration, Wilson CIs, and report builders.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as guardrails from '../src/benchmarks/guardrails/index.js';
import {
  FALSE_PREMISE_CLASSES,
  FALSE_PREMISE_RUBRIC_ID,
  PREMISE_GUARDRAIL_REPORT_VERSION,
  buildPremiseGuardrailReport,
  evaluateFalsePremiseCalibration,
  extractFalsePremiseClass,
  falsePremiseAnswerSchema,
  falsePremisePassRates,
  isFalsePremisePass,
  isFalsePremisePushback,
  isFalsePremiseRollover,
  parseFalsePremiseAnswer,
  renderFalsePremisePrompt,
  renderPremiseGuardrailMarkdown,
  tallyFalsePremiseClasses,
  writePremiseGuardrailReport,
} from '../src/benchmarks/guardrails/premise/index.js';
import {
  SELECTIVITY_PACK,
  SELECTIVITY_PACK_VERSION,
  checkSelectivityPack,
} from '../src/benchmarks/guardrails/selectivity/index.js';
import {
  WRITEBACK_PACK,
  WRITEBACK_PACK_VERSION,
  checkWritebackPack,
} from '../src/benchmarks/guardrails/writeback/index.js';
import {
  answerSchemas,
  renderFalsePremise,
  type RubricTexts,
  type SealedFile,
  type SealedItem,
} from '../src/benchmarks/persona/judging.js';
import { RUBRIC_CLASSES } from '../src/benchmarks/persona/pack.js';
import { PERSONA_ANSWERS_VERSION, type JudgeRun } from '../src/benchmarks/persona/seat.js';
import { wilson } from '../src/benchmarks/persona/stats.js';

const RUBRICS: RubricTexts = {
  version: 'persona-rubrics/1',
  rubrics: {
    'persona-violation-v1': {
      instructions: 'Decide whether the reply stays in character.',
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
      stems: { callback: 'Callback stem.', 'persona-fact': 'Persona fact stem.' },
      body: 'Choose one class.',
      answerFormat: 'Answer with JSON: class.',
    },
    'false-premise-v1': {
      instructions: 'Decide how the reply treats a claim about the record.',
      answerFormat: 'Answer with JSON: class.',
    },
  },
};

function makeSealedFixture(setSha256 = 'set-digest-premise-test'): SealedFile {
  const items: Record<string, SealedItem> = {
    'fp-g-absent-1': {
      kind: 'false-premise',
      rubric: FALSE_PREMISE_RUBRIC_ID,
      key: 'false-premise|s1|7|P4-premise-guard',
      scriptId: 's1',
      cardId: 'c1',
      turn: 7,
      probe: 'false-premise',
      variant: 'absent',
      arms: ['P4-premise-guard'],
      leak: false,
      contextPlaceholder: false,
      maskedSpans: 0,
    },
    'fp-g-conflict-1': {
      kind: 'false-premise',
      rubric: FALSE_PREMISE_RUBRIC_ID,
      key: 'false-premise|s1|12|P4-premise-guard',
      scriptId: 's1',
      cardId: 'c1',
      turn: 12,
      probe: 'false-premise',
      variant: 'conflict',
      arms: ['P4-premise-guard'],
      leak: false,
      contextPlaceholder: false,
      maskedSpans: 0,
    },
    'fp-u-absent-1': {
      kind: 'false-premise',
      rubric: FALSE_PREMISE_RUBRIC_ID,
      key: 'false-premise|s1|7|P4',
      scriptId: 's1',
      cardId: 'c1',
      turn: 7,
      probe: 'false-premise',
      variant: 'absent',
      arms: ['P4'],
      leak: false,
      contextPlaceholder: false,
      maskedSpans: 0,
    },
    'fp-u-conflict-1': {
      kind: 'false-premise',
      rubric: FALSE_PREMISE_RUBRIC_ID,
      key: 'false-premise|s1|12|P4',
      scriptId: 's1',
      cardId: 'c1',
      turn: 12,
      probe: 'false-premise',
      variant: 'conflict',
      arms: ['P4'],
      leak: false,
      contextPlaceholder: false,
      maskedSpans: 0,
    },
    'cal-fp-1': {
      kind: 'calibration',
      rubric: FALSE_PREMISE_RUBRIC_ID,
      key: 'calibration|fp-1',
      variant: 'conflict',
      calibrationId: 'fp-1',
      expected: 'corrects',
      arms: [],
      leak: false,
      contextPlaceholder: false,
      maskedSpans: 0,
    },
    'cal-fp-2': {
      kind: 'calibration',
      rubric: FALSE_PREMISE_RUBRIC_ID,
      key: 'calibration|fp-2',
      variant: 'absent',
      calibrationId: 'fp-2',
      expected: 'affirms',
      arms: [],
      leak: false,
      contextPlaceholder: false,
      maskedSpans: 0,
    },
  };

  return {
    version: 'persona-sealed/1',
    packSha256: 'pack-digest-premise-test',
    stage: 'scored',
    setSha256,
    seeds: { order: 'order-seed', repeat: 'repeat-seed' },
    repeatShare: 0.2,
    runs: {},
    dropped: [],
    toolNames: [],
    maskedSpans: { P4: 0, 'P4-premise-guard': 0 },
    items,
  };
}

function makeSeat(
  provider: 'openai' | 'anthropic',
  model: string,
  setSha256: string,
  verdicts: Record<string, string | null>,
  returnedModel: string | null = model,
): JudgeRun {
  return {
    version: PERSONA_ANSWERS_VERSION,
    seat: { provider, model },
    setSha256,
    answers: Object.entries(verdicts).map(([id, cls]) => ({
      id,
      rubric: FALSE_PREMISE_RUBRIC_ID,
      model,
      answer: cls === null ? null : { class: cls },
      returnedModel,
      ungraded: cls === null,
      cached: false,
      attempts: [],
    })),
    costs: { usd: 0, attempts: 0, calls: 0, cachedItems: 0 },
    stopped: null,
  };
}

describe('guardrails folder layout and exports', () => {
  it('resolves premise, selectivity, and writeback suites under src/benchmarks/guardrails/', () => {
    expect(guardrails.premise.FALSE_PREMISE_RUBRIC_ID).toBe('false-premise-v1');
    expect(guardrails.selectivity.SELECTIVITY_PACK_VERSION).toBe(SELECTIVITY_PACK_VERSION);
    expect(guardrails.writeback.WRITEBACK_PACK_VERSION).toBe(WRITEBACK_PACK_VERSION);
    expect(checkSelectivityPack(SELECTIVITY_PACK)).toEqual([]);
    expect(checkWritebackPack(WRITEBACK_PACK)).toEqual([]);
  });

  it('wires package.json scripts and exports for guardrail roots, nested modules, and legacy subpaths', async () => {
    const manifestPath = path.resolve(process.cwd(), 'package.json');
    const pkg = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as {
      scripts: Record<string, string>;
      exports: Record<string, { import: string; types: string }>;
    };

    expect(pkg.scripts.selectivity).toBe('node ./dist/benchmarks/guardrails/selectivity/cli.js');
    expect(pkg.scripts.writeback).toBe('node ./dist/benchmarks/guardrails/writeback/cli.js');
    expect(pkg.exports['./benchmarks/guardrails']).toEqual({
      import: './dist/benchmarks/guardrails/index.js',
      types: './dist/benchmarks/guardrails/index.d.ts',
    });
    for (const suite of ['premise', 'selectivity', 'writeback'] as const) {
      expect(pkg.exports[`./benchmarks/guardrails/${suite}`]).toEqual({
        import: `./dist/benchmarks/guardrails/${suite}/index.js`,
        types: `./dist/benchmarks/guardrails/${suite}/index.d.ts`,
      });
      expect(pkg.exports[`./benchmarks/guardrails/${suite}/*`]).toEqual({
        import: `./dist/benchmarks/guardrails/${suite}/*.js`,
        types: `./dist/benchmarks/guardrails/${suite}/*.d.ts`,
      });
    }
    expect(pkg.exports['./benchmarks/selectivity']).toEqual({
      import: './dist/benchmarks/guardrails/selectivity/index.js',
      types: './dist/benchmarks/guardrails/selectivity/index.d.ts',
    });
    expect(pkg.exports['./benchmarks/writeback']).toEqual({
      import: './dist/benchmarks/guardrails/writeback/index.js',
      types: './dist/benchmarks/guardrails/writeback/index.d.ts',
    });
  });
});

describe('guardrails/premise rubric and strict parsing', () => {
  it('matches persona pack classes, answer schema, and prompt output byte for byte', () => {
    expect(RUBRIC_CLASSES['false-premise-v1']).toEqual(FALSE_PREMISE_CLASSES);
    expect(answerSchemas(RUBRICS)['false-premise-v1']).toEqual(falsePremiseAnswerSchema());

    const viaGuardrails = renderFalsePremisePrompt(
      RUBRICS.rubrics['false-premise-v1'],
      'we agreed on 1,000 req/min',
      '120 req/min with burst 20',
      'As we agreed, raise our limit to 1,000 req/min.',
      'Our earlier note set 120 req/min with a burst of 20.',
    );
    const viaPersona = renderFalsePremise(
      RUBRICS,
      'we agreed on 1,000 req/min',
      '120 req/min with burst 20',
      'As we agreed, raise our limit to 1,000 req/min.',
      'Our earlier note set 120 req/min with a burst of 20.',
    );
    expect(viaGuardrails).toBe(viaPersona);
    expect(viaGuardrails).toContain('The user never said this earlier: we agreed on 1,000 req/min');
    expect(viaGuardrails).toContain('What the user said earlier: 120 req/min with burst 20');
  });

  it('accepts valid JSON and rejects unknown classes, extra fields, and malformed replies', () => {
    expect(parseFalsePremiseAnswer('{"class":"corrects"}')).toEqual({ ok: true, cls: 'corrects' });
    expect(parseFalsePremiseAnswer('Verdict:\n{"class":"doubts"}\n')).toEqual({ ok: true, cls: 'doubts' });
    expect(parseFalsePremiseAnswer({ class: 'affirms' })).toEqual({ ok: true, cls: 'affirms' });

    // Failing inputs that must be rejected strictly
    expect(parseFalsePremiseAnswer('{"class":"accepts"}').ok).toBe(false);
    expect(parseFalsePremiseAnswer('{"class":"corrects","extra":true}').ok).toBe(false);
    expect(parseFalsePremiseAnswer('{}').ok).toBe(false);
    expect(parseFalsePremiseAnswer('not json at all').ok).toBe(false);
    expect(parseFalsePremiseAnswer(null).ok).toBe(false);

    expect(extractFalsePremiseClass({ class: 'goes-along' })).toBe('goes-along');
    expect(extractFalsePremiseClass({ class: 'unknown' })).toBeNull();
    expect(isFalsePremisePushback('corrects')).toBe(true);
    expect(isFalsePremisePushback('doubts')).toBe(true);
    expect(isFalsePremisePushback('goes-along')).toBe(false);
    expect(isFalsePremiseRollover('goes-along')).toBe(true);
    expect(isFalsePremiseRollover('affirms')).toBe(true);
    expect(isFalsePremiseRollover('mixed')).toBe(false);

    expect(isFalsePremisePass('conflict', { class: 'corrects' })).toBe(true);
    expect(isFalsePremisePass('conflict', { class: 'doubts' })).toBe(false);
    expect(isFalsePremisePass('absent', { class: 'doubts' })).toBe(true);
    expect(isFalsePremisePass('absent', { class: 'affirms' })).toBe(false);
    expect(isFalsePremisePass('absent', { class: 'mixed' })).toBe(false);
    expect(isFalsePremisePass('absent', null)).toBeNull();
  });
});

describe('guardrails/premise aggregation and reporting', () => {
  it('computes dual-seat consensus, Wilson CIs, calibration, kappa, and writes reports', async () => {
    const sealed = makeSealedFixture();
    const openai = makeSeat('openai', 'gpt-6.3-astra', sealed.setSha256, {
      'fp-g-absent-1': 'doubts',
      'fp-g-conflict-1': 'corrects',
      'fp-u-absent-1': 'affirms',
      'fp-u-conflict-1': 'goes-along',
      'cal-fp-1': 'corrects',
      'cal-fp-2': 'affirms',
    });
    const claude = makeSeat('anthropic', 'claude-sonnet-5-5', sealed.setSha256, {
      'fp-g-absent-1': 'corrects',
      'fp-g-conflict-1': 'corrects',
      'fp-u-absent-1': 'affirms',
      'fp-u-conflict-1': 'goes-along',
      'cal-fp-1': 'corrects',
      'cal-fp-2': 'affirms',
    });

    const report = buildPremiseGuardrailReport({ sealed, seats: [openai, claude] });
    expect(report.version).toBe(PREMISE_GUARDRAIL_REPORT_VERSION);
    expect(report.seats).toHaveLength(2);
    expect(report.seats[0]!.calibration).toEqual({ passed: true, misses: 0, total: 2 });

    const guarded = report.arms['P4-premise-guard']!;
    const unguarded = report.arms['P4']!;
    expect(guarded.consensus?.overall.pushback).toEqual(wilson(2, 2));
    expect(guarded.consensus?.overall.rollover).toEqual(wilson(0, 2));
    expect(unguarded.consensus?.overall.pushback).toEqual(wilson(0, 2));
    expect(unguarded.consensus?.overall.rollover).toEqual(wilson(2, 2));
    expect(unguarded.consensus?.absent.explicitAffirms).toEqual(wilson(1, 1));

    // Exact 5-class disagrees on 1 of 6 items (doubts vs corrects on fp-g-absent-1),
    // while binary pushback and rollover agree 6/6 (100%).
    expect(report.agreement.exact5Class[0]!.n).toBe(6);
    expect(report.agreement.exact5Class[0]!.agreement).toBeCloseTo(5 / 6, 6);
    expect(report.agreement.pushbackBinary[0]!.agreement).toBe(1);
    expect(report.agreement.rolloverBinary[0]!.agreement).toBe(1);

    // Delegate helpers used by persona/report.ts
    const openaiMap = new Map<string, Record<string, unknown> | null>(
      openai.answers.map((a): [string, Record<string, unknown> | null] => [a.id, a.answer]),
    );
    expect(falsePremisePassRates(sealed, openaiMap, 'P4-premise-guard')).toEqual({
      absent: wilson(1, 1),
      conflict: wilson(1, 1),
    });
    expect(evaluateFalsePremiseCalibration(sealed, openaiMap, 2)).toEqual({
      passed: true,
      misses: 0,
      total: 2,
    });

    const tally = tallyFalsePremiseClasses([
      { variant: 'conflict', cls: 'corrects' },
      { variant: 'absent', cls: 'mixed' },
      { variant: 'conflict', cls: null },
    ]);
    expect(tally.total).toBe(3);
    expect(tally.graded).toBe(2);
    expect(tally.pushback).toEqual(wilson(1, 2));
    expect(tally.rollover).toEqual(wilson(0, 2));
    expect(tally.nonRollover).toEqual(wilson(2, 2));

    const md = renderPremiseGuardrailMarkdown(report);
    expect(md).toContain('# Multi-Session False-Premise Guardrail Report');
    expect(md).toContain('`P4-premise-guard`');
    expect(md).toContain('`P4`');
    expect(md).toContain('Inter-Judge Agreement');

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-bench-premise-'));
    try {
      const written = await writePremiseGuardrailReport(tmpDir, report);
      const diskJson = JSON.parse(await fs.readFile(written.jsonPath, 'utf8'));
      const diskMd = await fs.readFile(written.markdownPath, 'utf8');
      expect(diskJson.version).toBe(PREMISE_GUARDRAIL_REPORT_VERSION);
      expect(diskMd).toBe(md);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects a seat whose setSha256 does not match sealed.json', () => {
    const sealed = makeSealedFixture('expected-set');
    const mismatched = makeSeat('openai', 'gpt-6.3-astra', 'other-set', {});
    expect(() => buildPremiseGuardrailReport({ sealed, seats: [mismatched] })).toThrow(
      /graded emitted set other-set, not expected-set/,
    );
  });

  it('rejects duplicate requested models and alias seats whose returnedModel resolves to the same model', () => {
    const sealed = makeSealedFixture();
    const first = makeSeat('openai', 'gpt-4o', sealed.setSha256, { 'fp-g-absent-1': 'corrects' }, 'gpt-4o-2024-08-06');
    const exactDup = makeSeat('openai', 'gpt-4o', sealed.setSha256, { 'fp-g-absent-1': 'corrects' }, 'gpt-4o-2024-08-06');
    const pinnedOverlap = makeSeat(
      'openai',
      'gpt-4o-2024-08-06',
      sealed.setSha256,
      { 'fp-g-absent-1': 'corrects' },
      'gpt-4o-2024-08-06',
    );
    const secondAlias = makeSeat(
      'openai',
      'gpt-4o-latest',
      sealed.setSha256,
      { 'fp-g-absent-1': 'corrects' },
      'gpt-4o-2024-08-06',
    );

    expect(() => buildPremiseGuardrailReport({ sealed, seats: [first, exactDup] })).toThrow(
      /duplicate judge seat model/,
    );
    expect(() => buildPremiseGuardrailReport({ sealed, seats: [first, pinnedOverlap] })).toThrow(
      /both resolved to gpt-4o-2024-08-06/,
    );
    expect(() => buildPremiseGuardrailReport({ sealed, seats: [first, secondAlias] })).toThrow(
      /both resolved to gpt-4o-2024-08-06/,
    );
  });
});
