import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { READER_PROMPT_VERSION } from '../src/benchmarks/longmemeval/readerPrompt.js';

const BANNED_DATASET_LEAK_PHRASES = [
  'turbinado sugar',
  'Instagram art accounts',
  'portable power bank',
  'mid-century dresser',
  'the charity race',
  'the adoption agency',
  'the necklace',
  'preference questions are specifically evaluated on',
];

describe('LongMemEval reader prompt hygiene (v11+)', () => {
  it('uses dataset-agnostic reader prompt version v11 or newer', () => {
    const match = /^v(\d+)$/.exec(READER_PROMPT_VERSION);
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBeGreaterThanOrEqual(11);
  });

  it('contains zero benchmark-derived example phrases or rubric coaching in LongMemEvalS.ts', () => {
    const source = readFileSync(
      path.resolve(process.cwd(), 'src/benchmarks/longmemeval/LongMemEvalS.ts'),
      'utf8',
    );
    const lower = source.toLowerCase();
    for (const phrase of BANNED_DATASET_LEAK_PHRASES) {
      expect(lower, `found leaked dataset phrase: ${phrase}`).not.toContain(phrase.toLowerCase());
    }
  });
});
