/**
 * @file evidenceDelivery.integration.spec.ts
 * @description The delivered-evidence record on the real paths: the loader keeps LongMemEval's `has_answer` turn
 * flags; a full-cognitive run carries each retrieved chunk's dataset turns into its record, at selection and at the
 * reader's prompt, and its run sums the records per question type with abstention questions on their own line; the
 * reader's prompt names the session date the way its excerpts write it; a scored case keeps the rank slot of a stage
 * id with no session, reports a stage that did not run as not run and one that ran and found nothing as 0, and
 * credits no trace for an abstention that repeats the question; the run's stage means count the cases each stage ran
 * in; a full-cognitive case reads its ranked candidates before fact supersession drops any, so a dropped annotated
 * trace counts as a cut; and each driver records what its answering request carried, through the agent driver's
 * datamarked framing and the GMI runtime's application note, with the gold sessions and the GMI runtime's shown
 * memories named by source.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildCli } from '../src/cli.js';
import { resolveRunConfig } from '../src/core/BenchmarkRunner.js';
import { Cache } from '../src/core/Cache.js';
import { CostTracker } from '../src/core/CostTracker.js';
import type { BenchCase, BenchContext, CaseRun } from '../src/core/IBenchmark.js';
import { loadLongMemEvalDataset } from '../src/benchmarks/longmemeval/dataset.js';
import { resetGmiDriver } from '../src/drivers/gmiDriver.js';
import { BenchmarkRunner, LongMemEvalJudge, LongMemEvalS, MockReader } from '../src/index.js';
import { startOpenAiStub, type OpenAiStub } from './helpers/openaiStub.js';

const TIMEOUT = 180_000;
const ANSWER_TURN = 'I just unboxed my new Instant Pot and made rice in it tonight.';

/** A LongMemEval-S file: one annotated question and one abstention question over the same haystack. */
const GADGET = [
  {
    question_id: 'gadget-1',
    question_type: 'single-session-user',
    question: 'Which kitchen gadget did I just unbox?',
    answer: 'an Instant Pot',
    question_date: '2023/05/30 (Tue) 10:00',
    answer_session_ids: ['s_gold'],
    haystack_session_ids: ['s_gold'],
    haystack_dates: ['2023/05/21 (Sun) 22:54'],
    haystack_sessions: [
      [
        { role: 'user', content: ANSWER_TURN, has_answer: true },
        { role: 'assistant', content: 'Rice in a pressure cooker is quick: one cup of rice to one cup of water.' },
      ],
    ],
  },
  {
    question_id: 'gadget-2_abs',
    question_type: 'single-session-user',
    question: 'Which blender did I just unbox?',
    answer: 'The user did not mention a blender.',
    question_date: '2023/05/30 (Tue) 10:00',
    answer_session_ids: ['s_gold'],
    haystack_session_ids: ['s_gold'],
    haystack_dates: ['2023/05/21 (Sun) 22:54'],
    haystack_sessions: [
      [
        { role: 'user', content: ANSWER_TURN },
        { role: 'assistant', content: 'Rice in a pressure cooker is quick: one cup of rice to one cup of water.', has_answer: false },
      ],
    ],
  },
];

describe('delivered evidence on the bench path', () => {
  let tmp: string;
  let dataDir: string;

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-bench-delivery-'));
    dataDir = path.join(tmp, 'data');
    await fs.mkdir(path.join(dataDir, 'longmemeval'), { recursive: true });
    await fs.writeFile(path.join(dataDir, 'longmemeval', 'longmemeval_s.json'), JSON.stringify(GADGET));
  });
  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it("keeps LongMemEval's has_answer turn flags", async () => {
    const cases = await loadLongMemEvalDataset(dataDir, 's');
    const turns = cases[0]!.haystack[0]!.turns;
    expect(turns[0]).toEqual({ role: 'user', content: ANSWER_TURN, hasAnswer: true });
    expect(turns[1]!.hasAnswer).toBeUndefined();
    expect(cases[1]!.haystack[0]!.turns.some((t) => t.hasAnswer)).toBe(false);
    // An explicit false is the dataset's label too, and is kept as given.
    expect(cases[1]!.haystack[0]!.turns[1]).toEqual({
      role: 'assistant',
      content: 'Rice in a pressure cooker is quick: one cup of rice to one cup of water.',
      hasAnswer: false,
    });
  });

  it("records a full-cognitive case's delivered evidence, sums it per type, and names the excerpts' date as written", async () => {
    const prompts: string[] = [];
    const reader = new MockReader('claude-sonnet-4-6').on(
      (req) => {
        prompts.push(req.system ?? '');
        return true;
      },
      () => ({ text: 'Answer: an Instant Pot', tokensIn: 100, tokensOut: 5, model: 'claude-sonnet-4-6', latencyMs: 0 }),
    );
    const judge = new MockReader('gpt-4o').on(
      () => true,
      () => ({ text: 'yes', tokensIn: 10, tokensOut: 1, model: 'gpt-4o', latencyMs: 0 }),
    );
    const runner = new BenchmarkRunner({ dataDir, resultsDir: path.join(tmp, 'results'), judge: new LongMemEvalJudge({ reader: judge }) });
    const result = await runner.run(new LongMemEvalS({ reader, variant: 's', allowCharHashFallback: true }), {
      reader: 'claude-sonnet-4-6',
      memoryMode: 'full-cognitive',
      replayMode: 'ingest',
    });
    expect(result.cases.map((c) => c.error)).toEqual([undefined, undefined]);

    // The prompt names the date as its excerpts write it, never a form they do not use.
    expect(prompts).toHaveLength(2);
    for (const prompt of prompts) {
      expect(prompt).not.toContain('YYYY-MM-DD');
      expect(prompt).toContain(`[2023/05/21 (Sun) 22:54] user: ${ANSWER_TURN}`);
    }

    const gadget = result.cases.find((c) => c.caseId === 'gadget-1')!;
    const md = gadget.metadata as Record<string, any>;
    // The retrieved chunk names the dataset turns it holds.
    expect(md.retrievedEvidence[0].turns).toEqual([0, 1]);
    expect(md.evidenceDelivery.version).toBe('evidence-delivery/1');
    expect(md.evidenceDelivery.annotated).toEqual([{ sessionId: 's_gold', turnIndex: 0 }]);
    expect(md.evidenceDelivery.selection.status).toBe('direct');
    expect(md.evidenceDelivery.request.status).toBe('direct');
    expect(md.evidenceDelivery.request.direct).toEqual([{ sessionId: 's_gold', turnIndex: 0, by: 'source' }]);

    const abs = result.cases.find((c) => c.caseId === 'gadget-2_abs')!;
    expect((abs.metadata as Record<string, any>).evidenceDelivery.abstention).toBe(true);

    // The run's summary: the annotated question on the overall and per-type lines, the abstention question apart.
    expect(result.evidenceDelivery!.overall.request).toMatchObject({ cases: 1, direct: 1 });
    expect(result.evidenceDelivery!.overall.selection).toMatchObject({ cases: 1, direct: 1 });
    expect(result.evidenceDelivery!.byType['single-session-user']!.request).toMatchObject({ cases: 1, direct: 1 });
    expect(result.evidenceDelivery!.abstention.request).toMatchObject({ cases: 1, unannotated: 1 });
    expect(result.evidenceDelivery!.notRecorded).toBe(0);
  }, TIMEOUT);

  it('reads the ranked candidates before fact supersession, so a superseded annotated trace is a cut, not a miss', async () => {
    const OLD_HOME = 'Before the move I lived in a walk-up near Prospect Park in Brooklyn for six years.';
    const NEW_HOME = 'I live in Lisbon now, in a flat near the river with a view of the bridge.';
    await fs.writeFile(
      path.join(dataDir, 'longmemeval', 'longmemeval_s.json'),
      JSON.stringify([
        {
          question_id: 'home-1',
          question_type: 'knowledge-update',
          question: 'Where did I live before I moved?',
          answer: 'Brooklyn, near Prospect Park',
          question_date: '2023/06/01 (Thu) 10:00',
          answer_session_ids: ['s_before'],
          haystack_session_ids: ['s_before', 's_after'],
          haystack_dates: ['2023/04/02 (Sun) 09:00', '2023/05/20 (Sat) 09:00'],
          haystack_sessions: [
            [{ role: 'user', content: OLD_HOME, has_answer: true }],
            [{ role: 'user', content: NEW_HOME }],
          ],
        },
      ]),
    );
    // The supersession pass drops the trace that holds the annotated turn; the reader answers from what is left.
    const dropped: string[] = [];
    const reader = new MockReader('claude-sonnet-4-6')
      .on(
        (req) => (req.system ?? '').startsWith('You are a fact-supersession analyzer'),
        (req) => {
          const line = req.user.split('\n').find((l) => l.startsWith('[id=') && l.includes('Prospect Park'));
          const id = line ? line.slice('[id='.length, line.indexOf(' |')) : '';
          if (id) dropped.push(id);
          return { text: JSON.stringify({ dropIds: id ? [id] : [] }), tokensIn: 50, tokensOut: 10, model: 'claude-sonnet-4-6', latencyMs: 0 };
        },
      )
      .on(
        () => true,
        () => ({ text: 'Answer: Lisbon', tokensIn: 100, tokensOut: 5, model: 'claude-sonnet-4-6', latencyMs: 0 }),
      );
    const judge = new MockReader('gpt-4o').on(
      () => true,
      () => ({ text: 'no', tokensIn: 10, tokensOut: 1, model: 'gpt-4o', latencyMs: 0 }),
    );
    const runner = new BenchmarkRunner({ dataDir, resultsDir: path.join(tmp, 'results'), judge: new LongMemEvalJudge({ reader: judge }) });
    const result = await runner.run(new LongMemEvalS({ reader, variant: 's', factSupersessionEnabled: true, allowCharHashFallback: true }), {
      reader: 'claude-sonnet-4-6',
      memoryMode: 'full-cognitive',
      replayMode: 'ingest',
      factSupersession: true,
    });
    expect(result.cases.map((c) => c.error)).toEqual([undefined]);
    const md = result.cases[0]!.metadata as Record<string, any>;
    // The pass ran and dropped the annotated trace.
    expect(dropped).toHaveLength(1);
    expect(md.retrieveDiagnostics.factSupersession.droppedIds).toEqual(dropped);
    // The memory ranked the annotated turn; the reader's request did not carry it.
    expect(md.evidenceDelivery.selection.status).toBe('direct');
    expect(md.evidenceDelivery.selection.direct).toEqual([{ sessionId: 's_before', turnIndex: 0, by: 'source' }]);
    expect(md.evidenceDelivery.request.status).toBe('none');
    expect(result.evidenceDelivery!.overall.cutAfterSelection).toBe(1);
  }, TIMEOUT);

  it('keeps an unmapped stage slot, tells a stage that did not run from one that found nothing, and credits no trace for an echoing abstention', async () => {
    const judge = new LongMemEvalJudge({
      reader: new MockReader('gpt-4o').on(
        () => true,
        () => ({ text: 'no', tokensIn: 10, tokensOut: 1, model: 'gpt-4o', latencyMs: 0 }),
      ),
    });
    const ctx = {
      config: resolveRunConfig({ reader: 'gpt-4o-mini', memoryMode: 'full-cognitive', replayMode: 'ingest' }),
      judge,
      costTracker: new CostTracker(),
      cache: new Cache(path.join(tmp, 'cache')),
      dataDir,
      scratchDir: tmp,
    } as unknown as BenchContext;
    const c: BenchCase = {
      id: 'fryer-1',
      type: 'multi-session',
      question: 'What kitchen gadget did I buy before the Air Fryer?',
      expected: 'Instant Pot',
      haystack: [],
      metadata: { answerSessionIds: ['s_gold'] },
    };
    const run: CaseRun = {
      caseId: c.id,
      actualOutput: "Answer: I don't know — the excerpts do not mention the kitchen gadget bought before the Air Fryer",
      latencyMs: 0,
      tokensIn: 0,
      tokensOut: 0,
      usd: 0,
      metadata: {
        retrievedEvidence: [
          { id: 't-loose', content: 'a reflection with no session', sourceType: 'reflection' },
          { id: 't-gold', sessionId: 's_gold', content: 'user: Can you suggest a crispy chicken wing recipe for the Air Fryer?', sourceType: 'raw_chunk' },
        ],
        traceIdToSessionId: { 't-gold': 's_gold' },
        retrieveDiagnostics: {
          totalTimeMs: 1,
          vectorSearchTimeMs: 1,
          scoringTimeMs: 1,
          stageIds: { dense: ['t-loose', 't-gold'], sparse: ['t-gold'], merged: ['t-loose', 't-gold'], reranked: [], final: ['t-loose', 't-gold'] },
        },
      },
    };
    const scored = await new LongMemEvalS({ reader: new MockReader('gpt-4o-mini'), variant: 's' }).scoreCase(c, run, ctx);
    const stages = scored.retrievalStageMetrics!;
    expect(stages.reranked).toBeNull();
    // The gold hit stays at rank 2 behind the id with no session.
    expect(stages.final!.mrr).toBeCloseTo(0.5, 10);
    expect(stages.final!.unmapped).toBe(1);
    expect(stages.final!.precisionAtK).toBe(scored.retrievalMetrics!.precisionAtK);
    // The abstention shares only the question's words with the recipe.
    expect(scored.answerOverlap).toBeNull();

    // A case whose final list came back empty: its retrieval ran and found nothing, which scores 0. The merge and the
    // rerank it skipped (and a stage its diagnostics leave out) did not run.
    const emptyRun: CaseRun = {
      ...run,
      caseId: 'fryer-2',
      metadata: {
        ...run.metadata,
        retrievedEvidence: [],
        retrieveDiagnostics: {
          totalTimeMs: 1,
          vectorSearchTimeMs: 1,
          scoringTimeMs: 1,
          stageIds: { dense: [], sparse: [], merged: [], reranked: [], final: [] },
        },
      },
    };
    const empty = await new LongMemEvalS({ reader: new MockReader('gpt-4o-mini'), variant: 's' }).scoreCase(
      { ...c, id: 'fryer-2' },
      emptyRun,
      ctx,
    );
    expect(empty.retrievalStageMetrics!.final).toMatchObject({ recallAtK: 0, ndcgAtK: 0, mrr: 0, precisionAtK: 0 });
    expect(empty.retrievalStageMetrics!.dense).toMatchObject({ recallAtK: 0 });
    expect(empty.retrievalStageMetrics!.merged).toBeNull();
    expect(empty.retrievalStageMetrics!.reranked).toBeNull();

    // The run's means: the final stage over both cases (one hit, one empty), the rerank over none. A mean names the
    // cases it counts, and no gold count, which a mean over cases does not have.
    const bench = new LongMemEvalS({ reader: new MockReader('gpt-4o-mini'), variant: 's' });
    const aggregated = bench.aggregate([scored, empty], ctx);
    const means = aggregated.retrievalStageMetrics!;
    expect(means.final!.recallAtK).toBeCloseTo(0.5, 10);
    expect(means.final!.cases).toBe(2);
    expect(means.final).not.toHaveProperty('goldCount');
    expect(means.reranked).toBeNull();
  });
});

/** The driver rows' file: the coffee turn and the ferry reply carry `has_answer`. */
const KINDS = [
  {
    question_id: 'kind-1',
    question_type: 'single-session-user',
    question: 'What is my coffee order?',
    answer: 'oat flat white',
    question_date: '2026-04-18',
    answer_session_ids: ['s0'],
    haystack_sessions: [
      [
        { role: 'user', content: 'My coffee order is an oat flat white.', has_answer: true },
        { role: 'assistant', content: 'Noted, an oat flat white.' },
      ],
      [
        { role: 'user', content: 'The garden hose needs a new washer.' },
        { role: 'assistant', content: 'A 19 mm washer fits most hoses.' },
      ],
    ],
    haystack_dates: ['2026-04-01', '2026-04-02'],
    haystack_session_ids: ['s0', 's1'],
  },
  {
    question_id: 'kind-2',
    question_type: 'single-session-assistant',
    question: 'Which ferry did you tell me to take to the island?',
    answer: 'the 7:15 ferry',
    question_date: '2026-04-18',
    answer_session_ids: ['s2'],
    haystack_sessions: [
      [
        { role: 'user', content: 'Which ferry should I take to the island on Friday?' },
        { role: 'assistant', content: 'Take the 7:15 ferry to the island; the later one is full.', has_answer: true },
      ],
    ],
    haystack_dates: ['2026-04-03'],
    haystack_session_ids: ['s2'],
  },
  {
    // Turns too short to be found by their text: the gold sessions and the GMI runtime's shown memories name them.
    question_id: 'kind-3',
    question_type: 'single-session-assistant',
    question: 'Which sailing did you suggest?',
    answer: '7:15',
    question_date: '2026-04-18',
    answer_session_ids: ['s3'],
    haystack_sessions: [
      [
        { role: 'user', content: 'Which sailing?' },
        { role: 'assistant', content: '7:15', has_answer: true },
      ],
    ],
    haystack_dates: ['2026-04-05'],
    haystack_session_ids: ['s3'],
  },
];

describe('delivered evidence under the drivers', () => {
  let tmp: string;
  let dataDir: string;
  let resultsDir: string;
  let stub: OpenAiStub;
  const saved: Record<string, string | undefined> = {};

  /** A row's run on the stub: its own results folder, its one run file. */
  const row = async (name: string, ...args: string[]) => {
    const dir = path.join(resultsDir, name);
    const errors: string[] = [];
    const original = console.error;
    console.error = (...a: unknown[]) => {
      errors.push(a.join(' '));
    };
    try {
      await buildCli().parseAsync([
        'node', 'agentos-bench', 'run', 'longmemeval-s', '--reader', 'gpt-4o-mini', '--embedder-model', 'text-embedding-3-small',
        '--concurrency', '1', '--data-dir', dataDir, '--dry-run', '--results-dir', dir, ...args,
      ]);
    } finally {
      console.error = original;
    }
    expect(process.exitCode ?? 0, errors.join('\n')).toBe(0);
    const files = await fs.readdir(path.join(dir, 'runs'));
    expect(files).toHaveLength(1);
    return JSON.parse(await fs.readFile(path.join(dir, 'runs', files[0]!), 'utf8'));
  };

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-bench-delivery-drivers-'));
    dataDir = path.join(tmp, 'data');
    resultsDir = path.join(tmp, 'results');
    await fs.mkdir(path.join(dataDir, 'longmemeval'), { recursive: true });
    await fs.writeFile(path.join(dataDir, 'longmemeval', 'longmemeval_s.json'), JSON.stringify(KINDS));
    stub = await startOpenAiStub((chat) => (JSON.stringify(chat.body.messages).includes('ferry') ? 'The 7:15 ferry.' : 'An oat flat white.'));
    for (const name of ['OPENAI_API_KEY', 'OPENAI_BASE_URL']) saved[name] = process.env[name];
    process.env.OPENAI_API_KEY = 'stub-upstream-key';
    process.env.OPENAI_BASE_URL = stub.url;
    process.exitCode = 0;
  });
  afterEach(async () => {
    await resetGmiDriver();
    await stub.close();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await fs.rm(tmp, { recursive: true, force: true });
    process.exitCode = 0;
  });

  it('gold: the request carries every annotated turn, named by the gold sessions it carried, short turns too', async () => {
    const run = await row('G', '--driver', 'agent', '--agent-memory', 'gold');
    for (const c of run.cases) {
      expect(c.error).toBeUndefined();
      expect(c.metadata.evidenceDelivery.selection).toBeUndefined();
      expect(c.metadata.evidenceDelivery.request.status).toBe('direct');
      expect(c.metadata.evidenceDelivery.request.direct[0].by).toBe('source');
    }
    expect(run.evidenceDelivery.overall.request).toMatchObject({ cases: 3, direct: 3 });
  }, TIMEOUT);

  it("on: the store's ranked candidates name the annotated turn by its filed trace", async () => {
    const run = await row('K1m', '--driver', 'agent', '--agent-memory', 'on');
    const coffee = run.cases.find((c: { caseId: string }) => c.caseId === 'kind-1');
    expect(coffee.error).toBeUndefined();
    expect(coffee.metadata.evidenceDelivery.selection.direct).toEqual(
      expect.arrayContaining([{ sessionId: 's0', turnIndex: 0, by: 'source' }]),
    );
    expect(coffee.metadata.evidenceDelivery.selection.status).toBe('direct');
    expect(coffee.metadata.evidenceDelivery.request.status).toBe('direct');
  }, TIMEOUT);

  it("gmi: a shown memory names the side it was filed as; the request's application note is read by its text", async () => {
    const run = await row('K2m', '--driver', 'gmi', '--agent-memory', 'on');
    const coffee = run.cases.find((c: { caseId: string }) => c.caseId === 'kind-1');
    expect(coffee.error).toBeUndefined();
    expect(coffee.metadata.evidenceDelivery.request.status).toBe('direct');
    // The short annotated reply: shown to the model, and named by the side it was filed as, never left to its text.
    const sailing = run.cases.find((c: { caseId: string }) => c.caseId === 'kind-3');
    expect(sailing.error).toBeUndefined();
    expect(sailing.metadata.evidenceDelivery.request.status).toBe('direct');
    expect(sailing.metadata.evidenceDelivery.request.direct).toEqual([{ sessionId: 's3', turnIndex: 1, by: 'source' }]);
    expect(sailing.metadata.evidenceDelivery.selection.direct).toEqual([{ sessionId: 's3', turnIndex: 1, by: 'source' }]);
  }, TIMEOUT);
});
