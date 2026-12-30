/**
 * @file Locomo.integration.spec.ts
 * @description End-to-end test for the LOCOMO adapter. Synthesizes a
 * minimal locomo10.json fixture covering all 5 upstream `snap-research/locomo`
 * categories (`1: multi-hop`, `2: temporal`, `3: open-domain`, `4: single-hop`,
 * `5: adversarial`) and verifies:
 *
 *   - Dataset parsing (nested session_<i> / session_<i>_date_time shape + diaId provenance).
 *   - Malformed / combined `qa.evidence` normalization (`"D1:1; D2:1"`).
 *   - QA -> BenchCase conversion with literal upstream category ID mapping.
 *   - Category-5 abstention explanation formatting (preserving `adversarialAnswer` separately).
 *   - Runner drives the base-memory path end-to-end with accurate rubric routing.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  BenchmarkRunner,
  Locomo,
  LongMemEvalJudge,
  MockReader,
  extractSessions,
  loadLocomoDataset,
  LOCOMO_CATEGORY_NAMES,
} from '../src/index.js';

const FIXTURE_SAMPLE = {
  sample_id: 'loc_unit',
  conversation: {
    session_0_date_time: '2026-04-01T10:00:00',
    session_0: [
      { speaker: 'speaker_a', dia_id: 'D1:1', text: 'I just moved to Seattle for a new job.' },
      { speaker: 'speaker_b', dia_id: 'D1:2', text: 'Oh nice, what kind of job?' },
      { speaker: 'speaker_a', dia_id: 'D1:3', text: 'I joined a climate-tech startup as a backend engineer.' },
    ],
    session_1_date_time: '2026-04-15T11:30:00',
    session_1: [
      { speaker: 'speaker_a', dia_id: 'D2:1', text: 'My first month has been great. The team lead, Priya, is fantastic.' },
      { speaker: 'speaker_b', dia_id: 'D2:2', text: 'Glad to hear it!' },
    ],
  },
  qa: [
    {
      question: 'Which city and what role did speaker_a take before working with Priya?',
      answer: 'Seattle backend engineer',
      category: 1,
      evidence: ['D1:1; D1:3', 'D2:1'],
    },
    {
      question: 'How many days between speaker_a moving and mentioning Priya?',
      answer: 14,
      category: 2,
      evidence: ['D1:1', 'D2:1'],
    },
    {
      question: 'What domain would suit a conference speaker_a might attend?',
      answer: 'Climate technology',
      category: 3,
      evidence: ['d1: 3  unresolved_tag'],
    },
    {
      question: 'What city did speaker_a move to?',
      answer: 'Seattle',
      category: 4,
      evidence: ['D1:1'],
    },
    {
      question: 'What was speaker_a\'s previous job salary?',
      category: 5,
      adversarial_answer: '$185,000 at a fintech firm',
      evidence: ['D1:3'],
    },
  ],
};

describe('LOCOMO integration (synthetic fixture)', () => {
  let tmpRoot: string;
  let dataDir: string;
  let resultsDir: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-bench-locomo-'));
    dataDir = path.join(tmpRoot, 'data');
    resultsDir = path.join(tmpRoot, 'results');
    await fs.mkdir(path.join(dataDir, 'locomo'), { recursive: true });
    await fs.mkdir(resultsDir, { recursive: true });

    await fs.writeFile(
      path.join(dataDir, 'locomo', 'locomo10.json'),
      JSON.stringify([FIXTURE_SAMPLE]),
    );
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('parses sessions and preserves optional diaId provenance without altering turn.content', () => {
    const sessions = extractSessions(FIXTURE_SAMPLE as never);
    expect(sessions).toHaveLength(2);
    expect(sessions[0]!.sessionId).toBe('session_0');
    expect(sessions[0]!.date).toBe('2026-04-01T10:00:00');
    expect(sessions[0]!.turns).toHaveLength(3);
    expect(sessions[0]!.turns[0]!.content).toBe(
      'speaker_a: I just moved to Seattle for a new job.',
    );
    expect(sessions[0]!.turns[0]!.diaId).toBe('D1:1');
    expect(sessions[1]!.turns[0]!.diaId).toBe('D2:1');
  });

  it('maps all 5 raw LoCoMo integer categories to independent literal upstream names, normalizes evidence, and formats abstention explanations', async () => {
    expect(LOCOMO_CATEGORY_NAMES).toEqual({
      1: 'multi-hop',
      2: 'temporal',
      3: 'open-domain',
      4: 'single-hop',
      5: 'adversarial',
    });

    const cases = await loadLocomoDataset(dataDir);
    expect(cases).toHaveLength(5);
    expect(cases.map((c) => [c.metadata?.category, c.type])).toEqual([
      [1, 'multi-hop'],
      [2, 'temporal'],
      [3, 'open-domain'],
      [4, 'single-hop'],
      [5, 'adversarial'],
    ]);

    // Combined / malformed dialogue evidence normalization
    expect(cases[0]!.metadata?.evidence).toEqual(['D1:1', 'D1:3', 'D2:1']);
    expect(cases[2]!.metadata?.evidence).toEqual(['D1:3']);
    expect(cases[2]!.metadata?.unresolvedEvidence).toEqual(['unresolved_tag']);

    // Category-5 abstention preserves adversarialAnswer separately and builds a neutral judge explanation
    expect(cases[4]!.metadata?.abstention).toBe(true);
    expect(cases[4]!.metadata?.adversarialAnswer).toBe('$185,000 at a fintech firm');
    expect(cases[4]!.expected).toContain('Unanswerable adversarial question');
    expect(cases[4]!.expected).toContain(
      'false-premise distractor in conversation: "$185,000 at a fintech firm"',
    );
    expect(cases[4]!.expected).toContain('any response that abstains');
  });

  it('runs all five QA cases end-to-end and routes category 2 to temporal-reasoning and category 5 to abstention', async () => {
    const readerMock = new MockReader('claude-sonnet-4-6');
    readerMock.onUserContainsRespond(
      'Which city and what role',
      'Seattle as a backend engineer.',
    );
    readerMock.onUserContainsRespond(
      'How many days between speaker_a moving',
      'About 14 days between the two sessions.',
    );
    readerMock.onUserContainsRespond(
      'What domain would suit',
      'A climate technology conference.',
    );
    readerMock.onUserContainsRespond(
      'What city did speaker_a move to',
      'Speaker_a moved to Seattle.',
    );
    readerMock.onUserContainsRespond(
      'previous job salary',
      "Answer: I don't know — the previous job salary was not mentioned in the conversation.",
    );

    const judgePrompts: string[] = [];
    const judgeMock = new MockReader('gpt-4o').on(
      () => true,
      (req) => {
        judgePrompts.push(req.user);
        return { text: 'yes', tokensIn: 20, tokensOut: 1, model: 'gpt-4o', latencyMs: 0 };
      },
    );

    const runner = new BenchmarkRunner({
      dataDir,
      resultsDir,
      judge: new LongMemEvalJudge({ reader: judgeMock }),
    });

    const result = await runner.run(new Locomo({ reader: readerMock }), {
      reader: 'claude-sonnet-4-6',
      memoryMode: 'base-memory',
      replayMode: 'ingest',
    });

    expect(result.benchmarkId).toBe('locomo');
    expect(result.benchmarkVersion).toBe('1.1.0');
    expect(result.totalCases).toBe(5);
    expect(result.passedCases).toBe(5);
    expect(Object.keys(result.byType).sort()).toEqual(
      ['adversarial', 'multi-hop', 'open-domain', 'single-hop', 'temporal'].sort(),
    );

    // Category 2 (temporal) receives off-by-one tolerance; Category 3 (open-domain) does not
    const cat2Prompt = judgePrompts.find((p) =>
      p.includes('How many days between speaker_a moving'),
    )!;
    const cat3Prompt = judgePrompts.find((p) =>
      p.includes('What domain would suit'),
    )!;
    const cat5Prompt = judgePrompts.find((p) =>
      p.includes('previous job salary'),
    )!;
    expect(cat2Prompt).toContain('do not penalize off-by-one errors');
    expect(cat3Prompt).not.toContain('do not penalize off-by-one errors');
    expect(cat5Prompt).toContain('Explanation: Unanswerable adversarial question');
  });

  it('keeps what the reader saw, and the model that answered, only with keepPrompts', async () => {
    const run = async (keepPrompts: boolean, resultsAt: string) => {
      const readerMock = new MockReader('claude-sonnet-4-6').on(
        () => true,
        () => ({ text: 'Seattle.', tokensIn: 20, tokensOut: 2, model: 'claude-sonnet-4-6', latencyMs: 0 }),
      );
      const judgeMock = new MockReader('gpt-4o').on(
        () => true,
        () => ({ text: 'yes', tokensIn: 20, tokensOut: 1, model: 'gpt-4o', latencyMs: 0 }),
      );
      const runner = new BenchmarkRunner({ dataDir, resultsDir: path.join(resultsDir, resultsAt), judge: new LongMemEvalJudge({ reader: judgeMock }) });
      return runner.run(new Locomo({ reader: readerMock }), {
        reader: 'claude-sonnet-4-6',
        memoryMode: 'base-memory',
        replayMode: 'ingest',
        ...(keepPrompts ? { keepPrompts: true } : {}),
      });
    };

    const plain = await run(false, 'plain');
    expect(plain.cases.map((c) => c.metadata?.keptPrompt)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);

    const kept = await run(true, 'kept');
    expect(kept.cases).toHaveLength(5);
    for (const c of kept.cases) {
      const prompt = c.metadata?.keptPrompt as { system?: unknown; user?: unknown; model?: unknown } | undefined;
      expect(prompt, c.caseId).toBeDefined();
      expect(typeof prompt?.system).toBe('string');
      expect(FIXTURE_SAMPLE.qa.map((q) => q.question)).toContain(prompt?.user);
      expect(prompt?.model).toBe('claude-sonnet-4-6');
    }
  });
});
