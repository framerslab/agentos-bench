/**
 * @file computeEvidenceDelivery.spec.ts
 * @description The delivered-evidence record: whether a stage (the ranked candidates, or the answering request) held
 * the turns LongMemEval marks `has_answer`, told apart from a turn of the right session that does not answer, a
 * session the question does not use, and an item whose source is lost. A turn is held by its text when the stage
 * holds it whole or shares a run of 127 characters with it, never on a shorter shared opening; the text is matched as
 * it was written, so a literal caret or backslash is never read as framing; and the question is not cut out of the
 * evidence. The driver's framing is read in tests/driverEvidence.spec.ts.
 */
import { describe, expect, it } from 'vitest';
import type { BenchCase, CaseResult } from '../src/core/IBenchmark.js';
import {
  EVIDENCE_DELIVERY_VERSION,
  classifyEvidenceDelivery,
  normaliseEvidenceText,
  recordEvidenceDelivery,
  summariseEvidenceDelivery,
} from '../src/core/metrics/computeEvidenceDelivery.js';

const ANSWER_TURN = 'I just unboxed my new Instant Pot and made rice in it tonight.';

/** A question whose one annotated turn sits in a gold session beside turns that do not answer it. */
const gadget: BenchCase = {
  id: 'gadget-1',
  type: 'multi-session',
  question: 'What kitchen gadget did I buy before the Air Fryer?',
  expected: 'Instant Pot',
  questionDate: '2023/05/30 (Tue) 10:00',
  haystack: [
    {
      sessionId: 's_gold',
      date: '2023/05/21 (Sun) 22:54',
      turns: [
        { role: 'user', content: ANSWER_TURN, hasAnswer: true },
        { role: 'assistant', content: 'Rice in a pressure cooker is quick: one cup of rice to one cup of water, twelve minutes on high.' },
        { role: 'user', content: 'Can you suggest a crispy chicken wing recipe for an air fryer?' },
        { role: 'assistant', content: 'Toss the wings in baking powder and salt, then air fry them at 200 C for about 25 minutes, turning once.' },
      ],
    },
    {
      sessionId: 's_other',
      date: '2023/05/22 (Mon) 09:10',
      turns: [
        { role: 'user', content: 'My sister is visiting next weekend and staying for three nights with us.' },
        { role: 'assistant', content: 'That sounds lovely; a spare set of towels and a reading lamp go a long way for a guest room.' },
      ],
    },
  ],
  metadata: { answerSessionIds: ['s_gold'], abstention: false },
};

/** The same haystack with a second annotated turn, in a second gold session: a question that needs both. */
const twoTurn: BenchCase = {
  ...gadget,
  id: 'gadget-2',
  haystack: [
    gadget.haystack[0]!,
    {
      ...gadget.haystack[1]!,
      turns: [
        { role: 'user', content: 'I finally bought the Air Fryer everyone keeps talking about, the large basket one.', hasAnswer: true },
        gadget.haystack[1]!.turns[1]!,
      ],
    },
  ],
  metadata: { answerSessionIds: ['s_gold', 's_other'], abstention: false },
};

describe('classifyEvidenceDelivery', () => {
  it('right session, wrong turn: the stage holds no annotated turn, only an indirect one', () => {
    const stage = classifyEvidenceDelivery(gadget, {
      items: [
        {
          sessionId: 's_gold',
          turns: [2, 3],
          text: `user: ${gadget.haystack[0]!.turns[2]!.content}\nassistant: ${gadget.haystack[0]!.turns[3]!.content}`,
        },
      ],
    });
    expect(stage.status).toBe('indirect');
    expect(stage.annotated).toBe(1);
    expect(stage.direct).toEqual([]);
    expect(stage.indirect).toEqual(
      expect.arrayContaining([
        { sessionId: 's_gold', turnIndex: 2, by: 'source' },
        { sessionId: 's_gold', turnIndex: 3, by: 'source' },
      ]),
    );
  });

  it('the annotated turn by its source is direct', () => {
    const stage = classifyEvidenceDelivery(gadget, { items: [{ sessionId: 's_gold', turns: [0, 1] }] });
    expect(stage.status).toBe('direct');
    expect(stage.direct).toEqual([{ sessionId: 's_gold', turnIndex: 0, by: 'source' }]);
  });

  it('the annotated turn by its text, under a date and a speaker, is direct', () => {
    const stage = classifyEvidenceDelivery(gadget, { items: [{ text: `[2023/05/21 (Sun) 22:54] user: ${ANSWER_TURN}` }] });
    expect(stage.status).toBe('direct');
    expect(stage.direct).toEqual([{ sessionId: 's_gold', turnIndex: 0, by: 'text' }]);
  });

  it('a long turn split across pieces is direct from a span of it', () => {
    const long = `${'The pressure cooker manual says to release steam slowly and never to fill past the line. '.repeat(6)}${ANSWER_TURN}`;
    const c: BenchCase = {
      ...gadget,
      haystack: [{ ...gadget.haystack[0]!, turns: [{ role: 'user', content: long, hasAnswer: true }] }],
    };
    const stage = classifyEvidenceDelivery(c, { items: [{ text: long.slice(200, 420) }] });
    expect(stage.status).toBe('direct');
  });

  it('some of the annotated turns of a multi-turn question is partial', () => {
    const stage = classifyEvidenceDelivery(twoTurn, { items: [{ sessionId: 's_gold', turns: [0] }] });
    expect(stage.status).toBe('partial');
    expect(stage.annotated).toBe(2);
    expect(stage.direct).toEqual([{ sessionId: 's_gold', turnIndex: 0, by: 'source' }]);
  });

  it('turns of a session the question does not use are none', () => {
    const stage = classifyEvidenceDelivery(gadget, {
      items: [{ sessionId: 's_other', turns: [0, 1], text: gadget.haystack[1]!.turns[0]!.content }],
    });
    expect(stage.status).toBe('none');
    expect(stage.indirect).toEqual([]);
  });

  it('items with no source and no text are unknown', () => {
    const stage = classifyEvidenceDelivery(gadget, { items: [{}, {}] });
    expect(stage.status).toBe('unknown');
    expect(stage.unknownItems).toBe(2);
  });

  it('a case with no annotated turn is unannotated', () => {
    const plain: BenchCase = {
      ...gadget,
      haystack: gadget.haystack.map((s) => ({ ...s, turns: s.turns.map(({ role, content }) => ({ role, content })) })),
    };
    const stage = classifyEvidenceDelivery(plain, { items: [{ sessionId: 's_gold', turns: [0] }] });
    expect(stage.status).toBe('unannotated');
    expect(stage.annotated).toBe(0);
  });

  it('a turn that quotes the question is still held whole', () => {
    const ferry: BenchCase = {
      ...gadget,
      question: 'What time is the ferry?',
      haystack: [
        {
          ...gadget.haystack[0]!,
          turns: [{ role: 'user', content: 'I wrote "What time is the ferry?" and got a 7:15 reply.', hasAnswer: true }],
        },
      ],
    };
    const stage = classifyEvidenceDelivery(ferry, {
      items: [{ text: 'user: I wrote "What time is the ferry?" and got a 7:15 reply.' }],
    });
    expect(stage.status).toBe('direct');
    expect(stage.direct).toEqual([{ sessionId: 's_gold', turnIndex: 0, by: 'text' }]);
  });

  it('a shared opening shorter than 127 characters is not the turn', () => {
    const opening = 'For your records, here is the update we discussed at our meeting.';
    const c: BenchCase = {
      ...gadget,
      haystack: [{ ...gadget.haystack[0]!, turns: [{ role: 'user', content: `${opening} Your locker code is 4471.`, hasAnswer: true }] }],
    };
    expect(opening.length).toBeGreaterThanOrEqual(64);
    const decoy = classifyEvidenceDelivery(c, { items: [{ text: `${opening} Your locker code is 9902.` }] });
    expect(decoy.status).toBe('none');
    expect(decoy.direct).toEqual([]);
    const whole = classifyEvidenceDelivery(c, { items: [{ text: `user: ${opening} Your locker code is 4471.` }] });
    expect(whole.status).toBe('direct');
  });

  it('a long turn sharing a run of 127 characters is held, and one of 126 is not', () => {
    const long = `${'The pressure cooker manual says to release steam slowly and never to fill past the line. '.repeat(3)}${ANSWER_TURN}`;
    const c: BenchCase = {
      ...gadget,
      haystack: [{ ...gadget.haystack[0]!, turns: [{ role: 'user', content: long, hasAnswer: true }] }],
    };
    const norm = normaliseEvidenceText(long);
    expect(classifyEvidenceDelivery(c, { items: [{ text: `x ${norm.slice(30, 157)} y` }] }).status).toBe('direct');
    expect(classifyEvidenceDelivery(c, { items: [{ text: `x ${norm.slice(30, 156)} y` }] }).status).toBe('none');
  });

  it('a gold-session item that names no turn is not indirect by itself', () => {
    const stage = classifyEvidenceDelivery(gadget, {
      items: [{ sessionId: 's_gold', text: '[2023/05/21 (Sun) 22:54] [Session context] A chat about kitchen gadgets.' }],
    });
    expect(stage.status).toBe('none');
    expect(stage.indirect).toEqual([]);
    expect(stage.goldItemsWithoutTurns).toBe(1);
  });

  it('an item known to hold no dataset turn is neither unknown nor a gold item without turns', () => {
    const stage = classifyEvidenceDelivery(gadget, { items: [{ sessionId: 's_gold', turns: [] }] });
    expect(stage.status).toBe('none');
    expect(stage.goldItemsWithoutTurns).toBe(0);
    expect(stage.unknownItems).toBe(0);
  });

  it('a gold-session item with no turns and no text is unknown', () => {
    const stage = classifyEvidenceDelivery(gadget, { items: [{ sessionId: 's_gold' }] });
    expect(stage.status).toBe('unknown');
    expect(stage.unknownItems).toBe(1);
    expect(stage.goldItemsWithoutTurns).toBe(1);
  });

  it('a literal caret or backslash is matched as written', () => {
    const c: BenchCase = {
      ...gadget,
      haystack: [
        {
          ...gadget.haystack[0]!,
          turns: [
            { role: 'user', content: 'My Wi-Fi password is oak^leaf, it is written on the router.', hasAnswer: true },
            { role: 'assistant', content: 'Save the report to C:\\notes\\tab before Friday, then email it.' },
            { role: 'user', content: 'Thanks, I will keep both of those somewhere safe.', hasAnswer: true },
          ],
        },
      ],
    };
    const caret = classifyEvidenceDelivery(c, { items: [{ text: 'My Wi-Fi password is oak leaf, it is written on the router.' }] });
    expect(caret.direct).toEqual([]);
    const literal = classifyEvidenceDelivery(c, { items: [{ text: 'My Wi-Fi password is oak^leaf, it is written on the router.' }] });
    expect(literal.direct).toEqual([{ sessionId: 's_gold', turnIndex: 0, by: 'text' }]);
    // The turn's backslashes are its own: a text that holds a newline and a tab there does not hold it.
    const decoded = classifyEvidenceDelivery(
      { ...c, haystack: [{ ...c.haystack[0]!, turns: [{ ...c.haystack[0]!.turns[1]!, hasAnswer: true }] }] },
      { items: [{ text: 'Save the report to C:\notes\tab before Friday, then email it.' }] },
    );
    expect(decoded.status).toBe('none');
  });
});

describe('normaliseEvidenceText', () => {
  it('folds case, whitespace and Unicode compatibility forms, and nothing else', () => {
    expect(normaliseEvidenceText('A  B\n\tC')).toBe('a b c');
    expect(normaliseEvidenceText('The \ufb01rst')).toBe('the first');
    // Escapes and carets are text: reading framing is the driver's step (drivers/evidence.ts).
    expect(normaliseEvidenceText('A\\u0020B^^C')).toBe('a\\u0020b^^c');
  });
});

describe('recordEvidenceDelivery and summariseEvidenceDelivery', () => {
  const result = (c: BenchCase, metadata: Record<string, unknown> | undefined): CaseResult => ({
    caseId: c.id,
    actualOutput: '',
    latencyMs: 0,
    tokensIn: 0,
    tokensOut: 0,
    usd: 0,
    score: 0,
    passed: false,
    ...(metadata ? { metadata } : {}),
  });

  it('records the case, its annotated turns and both stages', () => {
    const record = recordEvidenceDelivery(gadget, {
      selection: { items: [{ sessionId: 's_gold', turns: [0, 1] }, { sessionId: 's_gold', turns: [2, 3] }] },
      request: { items: [{ sessionId: 's_gold', turns: [2, 3] }] },
    });
    expect(record.version).toBe(EVIDENCE_DELIVERY_VERSION);
    expect(record.caseType).toBe('multi-session');
    expect(record.abstention).toBe(false);
    expect(record.annotated).toEqual([{ sessionId: 's_gold', turnIndex: 0 }]);
    expect(record.selection!.status).toBe('direct');
    expect(record.request!.status).toBe('indirect');
  });

  it('sums each stage per run and per question type, tells a cut from a miss, and keeps abstention apart', () => {
    // Ranked, then cut before the reader: a cut after selection.
    const cut = recordEvidenceDelivery(gadget, {
      selection: { items: [{ sessionId: 's_gold', turns: [0, 1] }] },
      request: { items: [{ sessionId: 's_gold', turns: [2, 3] }] },
    });
    // Never ranked: a retrieval miss, no cut.
    const miss = recordEvidenceDelivery({ ...gadget, id: 'gadget-3' }, {
      selection: { items: [{ sessionId: 's_other', turns: [0] }] },
      request: { items: [{ sessionId: 's_other', turns: [0] }] },
    });
    const single: BenchCase = { ...gadget, id: 'gadget-4', type: 'single-session-user' };
    const delivered = recordEvidenceDelivery(single, { request: { items: [{ sessionId: 's_gold', turns: [0] }] } });
    const abstention: BenchCase = { ...gadget, id: 'gadget-5_abs', metadata: { answerSessionIds: ['s_gold'], abstention: true } };
    const abs = recordEvidenceDelivery(abstention, { request: { items: [{ sessionId: 's_gold', turns: [0] }] } });

    const summary = summariseEvidenceDelivery([
      result(gadget, { evidenceDelivery: cut }),
      result({ ...gadget, id: 'gadget-3' }, { evidenceDelivery: miss }),
      result(single, { evidenceDelivery: delivered }),
      result(abstention, { evidenceDelivery: abs }),
      result({ ...gadget, id: 'gadget-6' }, undefined),
    ])!;

    expect(summary.notRecorded).toBe(1);
    expect(summary.overall.request).toMatchObject({ cases: 3, direct: 1, indirect: 1, none: 1 });
    expect(summary.overall.selection).toMatchObject({ cases: 2, direct: 1, none: 1 });
    expect(summary.overall.cutAfterSelection).toBe(1);
    expect(summary.byType['multi-session']!.request).toMatchObject({ cases: 2, indirect: 1, none: 1 });
    expect(summary.byType['single-session-user']!.request).toMatchObject({ cases: 1, direct: 1 });
    // Abstention questions get their own line, and no other line counts them.
    expect(summary.abstention.request).toMatchObject({ cases: 1, direct: 1 });
    expect(Object.values(summary.byType).reduce((n, line) => n + line.request.cases, 0)).toBe(3);
  });

  it('counts a cut when an annotated turn the selection held is missing from the request, whatever the counts', () => {
    // Selection holds the first annotated turn; the request lost it and gained the second (a session expansion).
    const swapped = recordEvidenceDelivery(twoTurn, {
      selection: { items: [{ sessionId: 's_gold', turns: [0] }] },
      request: { items: [{ sessionId: 's_other', turns: [0] }] },
    });
    expect(swapped.selection!.direct).toHaveLength(1);
    expect(swapped.request!.direct).toHaveLength(1);
    const summary = summariseEvidenceDelivery([result(twoTurn, { evidenceDelivery: swapped })])!;
    expect(summary.overall.cutAfterSelection).toBe(1);
  });

  it('is undefined for a run with no record', () => {
    expect(summariseEvidenceDelivery([result(gadget, undefined)])).toBeUndefined();
  });
});
