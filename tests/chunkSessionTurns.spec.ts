/**
 * @file chunkSessionTurns.spec.ts
 * @description Pins the chunking shape that drives ingest-mode replay.
 * This is the change that was supposed to fix the pilot's retrieval
 * failures, so assertions here are explicit enough that a future
 * refactor that flattens the grouping shows up as a test break. Also pins
 * the dataset turns each chunk, and each embedding-safe piece of a chunk,
 * holds: the provenance the delivered-evidence record reads.
 */

import { describe, it, expect } from 'vitest';

import {
  chunkSessionTurns,
  chunkSessionTurnsWithRefs,
  splitChunkWithTurns,
} from '../src/benchmarks/longmemeval/LongMemEvalS.js';

describe('chunkSessionTurns', () => {
  it('groups each user→assistant exchange into its own chunk', () => {
    const chunks = chunkSessionTurns([
      { role: 'user', content: 'what is 2 + 2' },
      { role: 'assistant', content: '4' },
      { role: 'user', content: 'and 3 + 3' },
      { role: 'assistant', content: '6' },
    ]);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toBe('user: what is 2 + 2\nassistant: 4');
    expect(chunks[1]).toBe('user: and 3 + 3\nassistant: 6');
  });

  it('emits a lone user turn at the end as its own chunk', () => {
    const chunks = chunkSessionTurns([
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi' },
      { role: 'user', content: 'one more question' },
    ]);
    expect(chunks).toHaveLength(2);
    expect(chunks[1]).toBe('user: one more question');
  });

  it('starts a new chunk when two user turns are adjacent', () => {
    const chunks = chunkSessionTurns([
      { role: 'user', content: 'first' },
      { role: 'user', content: 'second without assistant in between' },
      { role: 'assistant', content: 'response' },
    ]);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toBe('user: first');
    expect(chunks[1]).toBe('user: second without assistant in between\nassistant: response');
  });

  it('attaches system / tool turns to the in-flight exchange', () => {
    const chunks = chunkSessionTurns([
      { role: 'system', content: 'you are helpful' },
      { role: 'user', content: 'what is it' },
      { role: 'tool', content: 'lookup: it is a cat' },
      { role: 'assistant', content: 'it is a cat' },
    ]);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toContain('system: you are helpful');
    expect(chunks[0]).toContain('user: what is it');
    expect(chunks[0]).toContain('tool: lookup: it is a cat');
    expect(chunks[0]).toContain('assistant: it is a cat');
  });

  it('returns an empty list for an empty session', () => {
    expect(chunkSessionTurns([])).toEqual([]);
  });

  it('produces meaningfully shorter chunks than the old per-session bundle', () => {
    // Synthetic session with 6 turn-pairs, each ~200 chars.
    const turns = Array.from({ length: 12 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `turn ${i} content with extra bytes ${'.'.repeat(170)}`,
    }));
    const chunks = chunkSessionTurns(turns);
    expect(chunks).toHaveLength(6);
    const wholeSession = turns.map((t) => `${t.role}: ${t.content}`).join('\n');
    // Each chunk should be clearly smaller than the whole session — if
    // a refactor collapses back to session-sized chunks retrieval
    // quality regresses.
    for (const c of chunks) {
      expect(c.length).toBeLessThan(wholeSession.length / 3);
    }
  });
  it('names the dataset turns each chunk holds, with the same text', () => {
    const turns = [
      { role: 'user' as const, content: 'first' },
      { role: 'user' as const, content: 'second without assistant in between' },
      { role: 'assistant' as const, content: 'response' },
      { role: 'user' as const, content: 'a lone question' },
    ];
    const chunks = chunkSessionTurnsWithRefs(turns);
    expect(chunks.map((c) => c.text)).toEqual(chunkSessionTurns(turns));
    expect(chunks.map((c) => c.turns.map((t) => t.index))).toEqual([[0], [1, 2], [3]]);
    // Each turn's span is its line in the chunk's text.
    const [, pair] = chunks;
    expect(pair!.text.slice(pair!.turns[1]!.start, pair!.turns[1]!.end)).toBe('assistant: response');
  });

  it("keeps each embedding-safe piece's turns when a dated chunk is split", () => {
    const long = 'word '.repeat(1500).trim();
    const [chunk] = chunkSessionTurnsWithRefs([
      { role: 'user', content: 'Short question about a recipe?' },
      { role: 'assistant', content: long },
    ]);
    const dated = `[2023/05/21 (Sun) 22:54] ${chunk!.text}`;
    const pieces = splitChunkWithTurns(dated, chunk!);
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.map((p) => p.piece).join('')).toBe(dated);
    expect(pieces[0]!.turns).toEqual([0, 1]);
    expect(pieces[pieces.length - 1]!.turns).toEqual([1]);
  });

  it('gives an unsplit chunk all its turns', () => {
    const [chunk] = chunkSessionTurnsWithRefs([
      { role: 'user', content: 'what is 2 + 2' },
      { role: 'assistant', content: '4' },
    ]);
    expect(splitChunkWithTurns(`[2023-05-21] ${chunk!.text}`, chunk!)).toEqual([
      { piece: `[2023-05-21] ${chunk!.text}`, turns: [0, 1] },
    ]);
  });
});
