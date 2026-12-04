import { describe, expect, it } from 'vitest';
import { cognitiveWirePieces, questionMemoryReplay } from '../src/drivers/cognitiveSeat.js';
import { APPLICATION_NOTE_FRAME } from '../src/drivers/constants.js';

const question = 'Where is the spare bell?';
const block = APPLICATION_NOTE_FRAME + '\n## Relevant Memories\n- The spare bell is in the green shed.';
const user = (content: unknown) => ({ role: 'user', content });
const msg = (role: string, content: string) => ({ role, content });
const words = (text: string) => ({ type: 'text', text });
const bare = user(question);
const framed = user([words(block), words(question)]);
const system = msg('system', 'Use earlier conversations.');
const exchange = [msg('assistant', 'Looking up the bell.'), msg('tool', block)];
const body = (messages: unknown[]) => JSON.stringify({ messages });

describe('the cognitive block at the original question', () => {
  it('ignores matching text in system, question, provider, tool, reply and trailing host messages', () => {
    const echoes = [msg('system', block), user('<memory_recall>' + block + '</memory_recall>'), user(block)];
    const next = [...echoes, msg('assistant', block), msg('tool', block), user(block)];
    expect(cognitiveWirePieces(body(echoes), body(next), block)).toEqual([]);
  });

  it.each([block, '<memory>\n## Relevant Memories\n- Spare bell in shed.\n</memory>'])('restores the separate message before provider recall', (piece) => {
    const replay = questionMemoryReplay<ReturnType<typeof user>>();
    const provider = user('<memory_recall>{"items":[]}</memory_recall>');
    const first = [system, user(piece), provider, bare];
    const next = [system, provider, bare, ...exchange, user('Try again.')];
    replay.arm(question);
    expect(replay.apply(first, 0)).toBeUndefined();
    const restored = replay.apply(next, 1);
    expect(restored).toEqual([system, user(piece), ...next.slice(1)]);
    expect(cognitiveWirePieces(body(first), body(restored!), question)).toEqual([piece]);
    expect(replay.verify(2)).toBe('captured');
  });

  it('accepts empty recall, skips filing and verifies that the question hook ran', () => {
    const replay = questionMemoryReplay<ReturnType<typeof user>>();
    replay.apply([user('Filed a fact.')], 0);
    replay.arm(question);
    expect(() => replay.verify(1)).toThrow(/hook/);
    replay.apply([system, bare], 0);
    expect(replay.apply([system, bare, ...exchange], 1)).toBeUndefined();
    expect(replay.verify(2)).toBe('empty');
  });

  it('keeps an occupied seat or changed prefix a fault after a later valid step', () => {
    for (const changed of [[system, framed], [msg('system', 'Different'), bare], [system, user('Missing')]]) {
      const replay = questionMemoryReplay<ReturnType<typeof user>>();
      replay.arm(question);
      replay.apply([system, framed], 0);
      replay.apply([...changed, ...exchange], 1);
      expect(replay.apply([system, bare, ...exchange], 2)).toBeUndefined();
      expect(() => replay.verify(3)).toThrow(/memory replay/);
    }
  });
});

it('preserves separators and source-like text inside a recalled fact, byte for byte', () => {
  const multiline = block + '\n\n---\n\nSource: label on the shed door.\n\n## Reminders\n- Bring the key.';
  const original = user([words(multiline), words(question)]);
  const replay = questionMemoryReplay<ReturnType<typeof user>>();
  replay.arm(question);
  replay.apply([system, original], 0);
  expect(replay.apply([system, bare, ...exchange], 1)).toEqual([system, original, ...exchange]);
  expect(cognitiveWirePieces(body([system, original]), body([system, original, ...exchange]), question)).toEqual([multiline]);
});
