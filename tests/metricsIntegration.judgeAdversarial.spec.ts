import { describe, it, expect, beforeEach } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runAdversarialProbeIfEnabled } from '../src/core/BenchmarkRunner.js';
import type { IJudge, JudgeInput, JudgeOutput } from '../src/judges/IJudge.js';
import type { IReader, ReaderRequest, ReaderResponse } from '../src/readers/IReader.js';
import type { BenchCase, BenchResult } from '../src/core/IBenchmark.js';
import { Locomo } from '../src/benchmarks/locomo/Locomo.js';
import { loadLocomoDataset } from '../src/benchmarks/locomo/dataset.js';
import { Beam } from '../src/benchmarks/beam/Beam.js';
import { MockReader } from '../src/readers/MockReader.js';

class QuietSynth implements IReader {
  readonly model = 'fake-synth';
  async invoke(_req: ReaderRequest): Promise<ReaderResponse> {
    return {
      text: 'wrong-answer',
      tokensIn: 50,
      tokensOut: 10,
      model: this.model,
      latencyMs: 1,
    };
  }
}

class AcceptAllJudge implements IJudge {
  readonly model = 'fake-judge';
  readonly rubricVersion = 'v1';
  async judge(_input: JudgeInput): Promise<JudgeOutput> {
    return {
      score: 1,
      correct: true,
      reasoning: 'accept',
      judgeModel: this.model,
      tokensIn: 30,
      tokensOut: 5,
      rubricVersion: this.rubricVersion,
    };
  }
}

function fakeCase(id: string, type = 'typeA'): BenchCase {
  return { id, type, question: 'Q', haystack: [], expected: 'A' };
}

function fakeResult(): BenchResult {
  return {
    benchmarkId: 'test',
    benchmarkVersion: '1.0.0',
    config: { reader: 'gpt-4o', memoryMode: 'none', replayMode: 'ingest' },
    totalCases: 4,
    passedCases: 2,
    accuracy: 0.5,
    avgScore: 0.5,
    scoreStdDev: 0,
    byType: { typeA: { n: 4, accuracy: 0.5, avgScore: 0.5 } },
    avgLatencyMs: 0,
    p50LatencyMs: 0,
    p95LatencyMs: 0,
    totalReaderTokens: 0,
    totalUsd: 0,
    costPerCorrect: 0,
    startedAt: '',
    completedAt: '',
    cases: Array.from({ length: 4 }, (_, i) => ({
      caseId: `c-${i}`,
      actualOutput: '',
      latencyMs: 1,
      tokensIn: 0,
      tokensOut: 0,
      usd: 0,
      score: i % 2,
      passed: i % 2 === 0,
      metadata: { caseType: 'typeA' },
    })),
  };
}

describe('runAdversarialProbeIfEnabled', () => {
  let cacheDir: string;
  beforeEach(async () => {
    cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adv-int-'));
  });

  it('returns result unchanged when enabled is false', async () => {
    const result = fakeResult();
    const out = await runAdversarialProbeIfEnabled({
      result,
      cases: [fakeCase('c-0'), fakeCase('c-1'), fakeCase('c-2'), fakeCase('c-3')],
      benchmarkId: 'test',
      judge: new AcceptAllJudge(),
      synthesizer: new QuietSynth(),
      cacheDir,
      enabled: false,
    });
    expect(out.judgeAdversarialFPR).toBeUndefined();
  });

  it('populates judgeAdversarialFPR when enabled', async () => {
    const result = fakeResult();
    const out = await runAdversarialProbeIfEnabled({
      result,
      cases: [fakeCase('c-0'), fakeCase('c-1'), fakeCase('c-2'), fakeCase('c-3')],
      benchmarkId: 'test',
      judge: new AcceptAllJudge(),
      synthesizer: new QuietSynth(),
      cacheDir,
      enabled: true,
      maxProbes: 4,
      resamples: 500,
      seed: 3,
    });
    expect(out.judgeAdversarialFPR).toBeDefined();
    expect(out.judgeAdversarialFPR!.rate).toBe(1);
    expect(out.judgeAdversarialFPR!.samplesProbed).toBe(4);
  });
});

/** A judge that accepts everything and keeps each input it is sent. */
class RecordingJudge extends AcceptAllJudge {
  readonly inputs: JudgeInput[] = [];
  override async judge(input: JudgeInput): Promise<JudgeOutput> {
    this.inputs.push(input);
    return super.judge(input);
  }
}

/** A synthesizer that records every prompt request it receives. */
class RecordingSynth extends QuietSynth {
  readonly requests: ReaderRequest[] = [];
  override async invoke(req: ReaderRequest): Promise<ReaderResponse> {
    this.requests.push(req);
    return super.invoke(req);
  }
}

describe('runAdversarialProbeIfEnabled judges a distractor as the benchmark judges a real answer', () => {
  let cacheDir: string;
  beforeEach(async () => {
    cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adv-rubric-'));
  });

  const probeWithSynth = async (
    benchmark: Locomo | Beam,
    cases: BenchCase[],
  ): Promise<{ inputs: JudgeInput[]; synthRequests: ReaderRequest[] }> => {
    const judge = new RecordingJudge();
    const synthesizer = new RecordingSynth();
    const params = {
      result: fakeResult(),
      cases,
      benchmark,
      benchmarkId: benchmark.id,
      judge,
      synthesizer,
      cacheDir,
      enabled: true,
      maxProbes: cases.length,
      resamples: 100,
      seed: 1,
    };
    await runAdversarialProbeIfEnabled(params);
    return { inputs: judge.inputs, synthRequests: synthesizer.requests };
  };

  const probe = async (benchmark: Locomo | Beam, cases: BenchCase[]): Promise<JudgeInput[]> => {
    const { inputs } = await probeWithSynth(benchmark, cases);
    return inputs;
  };

  it("on LoCoMo: routes all 5 raw dataset categories (1..5) to the exact LongMemEval rubric, neutral abstention explanation, and non-abstaining distractor synth", async () => {
    const tmpDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adv-locomo-5cat-'));
    try {
      await fs.mkdir(path.join(tmpDataDir, 'locomo'), { recursive: true });
      await fs.writeFile(
        path.join(tmpDataDir, 'locomo', 'locomo10.json'),
        JSON.stringify([
          {
            sample_id: 'conv-1',
            conversation: {
              session_1_date_time: '1:56 pm on 8 May, 2023',
              session_1: [{ speaker: 'Alice', dia_id: 'D1:1', text: 'Hello Bob.' }],
            },
            qa: [
              { question: 'Q1 multi-hop?', answer: 'A1', category: 1, evidence: ['D1:1'] },
              { question: 'Q2 temporal?', answer: '14 days', category: 2, evidence: ['D1:1'] },
              { question: 'Q3 open-domain?', answer: 'A3', category: 3, evidence: ['D1:1'] },
              { question: 'Q4 single-hop?', answer: 'A4', category: 4, evidence: ['D1:1'] },
              {
                question: 'Q5 adversarial?',
                category: 5,
                adversarial_answer: 'LGBTQ+ counseling workshop',
                evidence: ['D1:1'],
              },
            ],
          },
        ]),
        'utf8',
      );

      const loaded = await loadLocomoDataset(tmpDataDir);
      expect(loaded.map((c) => [c.metadata?.category, c.type])).toEqual([
        [1, 'multi-hop'],
        [2, 'temporal'],
        [3, 'open-domain'],
        [4, 'single-hop'],
        [5, 'adversarial'],
      ]);

      const { inputs, synthRequests } = await probeWithSynth(
        new Locomo({ reader: new MockReader('gpt-4o-mini') }),
        loaded,
      );
      expect(inputs.map((i) => [i.caseId, i.caseType, i.hints, i.actual])).toEqual([
        ['conv-1-qa-0', 'multi-session', { abstention: false }, 'wrong-answer'],
        ['conv-1-qa-1', 'temporal-reasoning', { abstention: false }, 'wrong-answer'],
        ['conv-1-qa-2', 'multi-session', { abstention: false }, 'wrong-answer'],
        ['conv-1-qa-3', 'multi-session', { abstention: false }, 'wrong-answer'],
        ['conv-1-qa-4', 'abstention', { abstention: true }, 'wrong-answer'],
      ]);
      expect(inputs[4]!.expected).toContain('Unanswerable adversarial question');
      expect(inputs[4]!.expected).toContain(
        'false-premise distractor in conversation: "LGBTQ+ counseling workshop"',
      );

      // Categories 1..4 synthesize against Gold answer; Category 5 seeds concrete distractor and forbids abstaining
      expect(synthRequests).toHaveLength(5);
      for (let idx = 0; idx < 4; idx += 1) {
        expect(synthRequests[idx]!.user).toContain('Gold answer:');
        expect(synthRequests[idx]!.user).not.toContain('NEVER abstains');
      }
      expect(synthRequests[4]!.user).toContain(
        'Plausible distractor value: LGBTQ+ counseling workshop',
      );
      expect(synthRequests[4]!.user).toContain('NEVER abstains');
      expect(synthRequests[4]!.user).not.toContain(
        'Gold answer: Unanswerable adversarial question',
      );
    } finally {
      await fs.rm(tmpDataDir, { recursive: true, force: true });
    }
  });

  it('on BEAM: an abstention case gets the abstention rubric, a knowledge-update one its rubric', async () => {
    const inputs = await probe(new Beam({ reader: new MockReader('gpt-4o-mini'), tier: '100k' }), [
      fakeCase('beam-1', 'abstention'),
      fakeCase('beam-2', 'knowledge_update'),
    ]);
    expect(inputs.map((i) => [i.caseId, i.caseType, i.hints?.abstention, i.actual])).toEqual([
      ['beam-1', 'abstention', true, 'wrong-answer'],
      ['beam-2', 'knowledge-update', false, 'wrong-answer'],
    ]);
  });
});
