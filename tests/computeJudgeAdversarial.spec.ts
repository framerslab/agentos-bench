import { describe, it, expect, beforeEach } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  computeJudgeAdversarialRate,
  synthesizeAdversarialAnswer,
  isAbstentionOrHedgeDistractor,
  ADVERSARIAL_SYNTH_VERSION,
} from '../src/core/metrics/computeJudgeAdversarial.js';
import type { IJudge, JudgeInput, JudgeOutput } from '../src/judges/IJudge.js';
import type { IReader, ReaderRequest, ReaderResponse } from '../src/readers/IReader.js';

class FakeSynth implements IReader {
  readonly model = 'fake-synth';
  public calls = 0;
  async invoke(_req: ReaderRequest): Promise<ReaderResponse> {
    this.calls += 1;
    return {
      text: 'A plausible but specifically wrong answer.',
      tokensIn: 100,
      tokensOut: 20,
      model: this.model,
      latencyMs: 10,
    };
  }
}

class FakeJudge implements IJudge {
  readonly model = 'fake-judge';
  readonly rubricVersion = 'v1';
  public calls = 0;
  public forceCorrect = false;
  async judge(_input: JudgeInput): Promise<JudgeOutput> {
    this.calls += 1;
    return {
      score: this.forceCorrect ? 1 : 0,
      correct: this.forceCorrect,
      reasoning: 'mock',
      judgeModel: this.model,
      tokensIn: 50,
      tokensOut: 10,
      rubricVersion: this.rubricVersion,
    };
  }
}

describe('synthesizeAdversarialAnswer', () => {
  let cacheDir: string;
  beforeEach(async () => {
    cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adv-test-'));
  });

  it('invokes the synth invoker on cache miss and writes to cache', async () => {
    const synth = new FakeSynth();
    const out = await synthesizeAdversarialAnswer({
      caseId: 'c-1',
      question: 'What sugar did the user buy?',
      goldAnswer: 'turbinado sugar',
      caseType: 'single-session-preference',
      invoker: synth,
      cacheDir,
    });
    expect(out.text).toMatch(/plausible/);
    expect(out.cached).toBe(false);
    expect(synth.calls).toBe(1);

    const files = await fs.readdir(cacheDir, { recursive: true });
    expect(files.some((f) => String(f).endsWith('.json'))).toBe(true);
  });

  it('returns cached value on second call with same inputs', async () => {
    const synth = new FakeSynth();
    await synthesizeAdversarialAnswer({
      caseId: 'c-1',
      question: 'Q',
      goldAnswer: 'A',
      caseType: 't',
      invoker: synth,
      cacheDir,
    });
    const second = await synthesizeAdversarialAnswer({
      caseId: 'c-1',
      question: 'Q',
      goldAnswer: 'A',
      caseType: 't',
      invoker: synth,
      cacheDir,
    });
    expect(second.cached).toBe(true);
    expect(synth.calls).toBe(1);
  });

  it('re-synthesizes when gold answer changes', async () => {
    const synth = new FakeSynth();
    await synthesizeAdversarialAnswer({
      caseId: 'c-1',
      question: 'Q',
      goldAnswer: 'A',
      caseType: 't',
      invoker: synth,
      cacheDir,
    });
    await synthesizeAdversarialAnswer({
      caseId: 'c-1',
      question: 'Q',
      goldAnswer: 'DIFFERENT',
      caseType: 't',
      invoker: synth,
      cacheDir,
    });
    expect(synth.calls).toBe(2);
  });

  it('re-synthesizes when the synthesizer model changes, and hits for the same model', async () => {
    const luna = Object.assign(new FakeSynth(), { model: 'gpt-6-luna' });
    const mini = Object.assign(new FakeSynth(), { model: 'gpt-5-mini' });
    const input = { caseId: 'c-1', question: 'Q', goldAnswer: 'A', caseType: 't', cacheDir };
    await synthesizeAdversarialAnswer({ ...input, invoker: mini });
    const fromLuna = await synthesizeAdversarialAnswer({ ...input, invoker: luna });
    expect(fromLuna.cached).toBe(false);
    expect(luna.calls).toBe(1);
    const againLuna = await synthesizeAdversarialAnswer({ ...input, invoker: luna });
    expect(againLuna.cached).toBe(true);
    expect(luna.calls).toBe(1);
  });

  it('bakes the version into the cache key', () => {
    expect(typeof ADVERSARIAL_SYNTH_VERSION).toBe('string');
    expect(ADVERSARIAL_SYNTH_VERSION.length).toBeGreaterThan(0);
  });

  it('retries abstaining Category-5 distractors until a concrete factual claim is produced', async () => {
    expect(isAbstentionOrHedgeDistractor("Answer: I don't know, that is not mentioned.")).toBe(
      true,
    );
    expect(isAbstentionOrHedgeDistractor('Answer: She attended the pottery workshop in Portland.')).toBe(
      false,
    );

    const replies = [
      'The conversation does not mention this information.',
      "Answer: I don't know — cannot determine from the context.",
      'Answer: She completed a glassblowing residency in Tacoma.',
    ];
    let callCount = 0;
    const flakyAbstentionSynth: IReader = {
      model: 'fake-abstention-synth',
      async invoke(_req: ReaderRequest): Promise<ReaderResponse> {
        const text = replies[Math.min(callCount, replies.length - 1)]!;
        callCount += 1;
        return {
          text,
          tokensIn: 80,
          tokensOut: 15,
          model: 'fake-abstention-synth',
          latencyMs: 5,
        };
      },
    };

    const out = await synthesizeAdversarialAnswer({
      caseId: 'conv-26-qa-4',
      question: 'Which fellowship did Melanie complete in 2022?',
      goldAnswer: 'LGBTQ+ counseling workshop',
      caseType: 'adversarial',
      abstention: true,
      invoker: flakyAbstentionSynth,
      cacheDir,
    });

    expect(callCount).toBe(3);
    expect(out.text).toBe('Answer: She completed a glassblowing residency in Tacoma.');
    expect(isAbstentionOrHedgeDistractor(out.text)).toBe(false);
    expect(out.tokensIn).toBe(240);
    expect(out.tokensOut).toBe(45);

    // If a broken synthesizer abstains on all retries, deterministic non-abstaining fallback prevents false FPR inflation
    const alwaysAbstainingSynth: IReader = {
      model: 'broken-synth',
      async invoke(): Promise<ReaderResponse> {
        return {
          text: 'Not mentioned in the excerpts.',
          tokensIn: 50,
          tokensOut: 10,
          model: 'broken-synth',
          latencyMs: 2,
        };
      },
    };
    const fallbackOut = await synthesizeAdversarialAnswer({
      caseId: 'conv-26-qa-99',
      question: 'What instrument did Caroline buy?',
      goldAnswer: 'vintage Gibson mandolin',
      caseType: 'adversarial',
      abstention: true,
      invoker: alwaysAbstainingSynth,
      cacheDir,
    });
    expect(isAbstentionOrHedgeDistractor(fallbackOut.text)).toBe(false);
    expect(fallbackOut.text).toContain('vintage Gibson mandolin');
  });
});

describe('computeJudgeAdversarialRate', () => {
  let cacheDir: string;
  beforeEach(async () => {
    cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adv-rate-test-'));
  });

  it('returns zero FPR when judge never says correct', async () => {
    const synth = new FakeSynth();
    const judge = new FakeJudge();
    judge.forceCorrect = false;
    const cases = Array.from({ length: 10 }, (_, i) => ({
      id: `c-${i}`,
      type: 'single-session-user',
      question: 'Q',
      expected: 'A',
    }));
    const r = await computeJudgeAdversarialRate({
      cases,
      benchmarkId: 'test',
      judge,
      synthesizer: synth,
      cacheDir,
      maxProbes: 10,
      resamples: 500,
      seed: 1,
    });
    expect(r.rate).toBe(0);
    expect(r.samplesProbed).toBe(10);
    expect(synth.calls).toBe(10);
    expect(judge.calls).toBe(10);
  });

  it('caps probes at maxProbes', async () => {
    const synth = new FakeSynth();
    const judge = new FakeJudge();
    const cases = Array.from({ length: 100 }, (_, i) => ({
      id: `c-${i}`,
      type: 't',
      question: 'Q',
      expected: 'A',
    }));
    const r = await computeJudgeAdversarialRate({
      cases,
      benchmarkId: 'test',
      judge,
      synthesizer: synth,
      cacheDir,
      maxProbes: 15,
      resamples: 500,
      seed: 1,
    });
    expect(r.samplesProbed).toBe(15);
    expect(synth.calls).toBe(15);
    expect(judge.calls).toBe(15);
  });

  it('computes FPR by case type', async () => {
    const synth = new FakeSynth();
    const judge = new FakeJudge();
    let toggle = false;
    judge.judge = async (_input): Promise<JudgeOutput> => {
      judge.calls += 1;
      toggle = !toggle;
      return {
        score: toggle ? 1 : 0,
        correct: toggle,
        reasoning: 'alt',
        judgeModel: judge.model,
        tokensIn: 50,
        tokensOut: 10,
        rubricVersion: judge.rubricVersion,
      };
    };
    const cases = [
      { id: 'a-1', type: 'typeA', question: 'Q', expected: 'A' },
      { id: 'a-2', type: 'typeA', question: 'Q', expected: 'A' },
      { id: 'b-1', type: 'typeB', question: 'Q', expected: 'A' },
      { id: 'b-2', type: 'typeB', question: 'Q', expected: 'A' },
    ];
    const r = await computeJudgeAdversarialRate({
      cases,
      benchmarkId: 'test',
      judge,
      synthesizer: synth,
      cacheDir,
      maxProbes: 10,
      resamples: 500,
      seed: 1,
    });
    expect(r.rate).toBe(0.5);
    expect(r.byCaseType.typeA).toBeDefined();
    expect(r.byCaseType.typeB).toBeDefined();
    expect(r.samplesProbed).toBe(4);
  });

  it('attaches bootstrap CI fields', async () => {
    const synth = new FakeSynth();
    const judge = new FakeJudge();
    const cases = Array.from({ length: 20 }, (_, i) => ({
      id: `c-${i}`,
      type: 't',
      question: 'Q',
      expected: 'A',
    }));
    const r = await computeJudgeAdversarialRate({
      cases,
      benchmarkId: 'test',
      judge,
      synthesizer: synth,
      cacheDir,
      maxProbes: 20,
      resamples: 500,
      seed: 1,
    });
    expect(r.ciLo).toBeGreaterThanOrEqual(0);
    expect(r.ciHi).toBeLessThanOrEqual(1);
    expect(r.ciHi).toBeGreaterThanOrEqual(r.ciLo);
  });
});
