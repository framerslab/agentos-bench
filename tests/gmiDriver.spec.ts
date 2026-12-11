/**
 * @file gmiDriver.spec.ts
 * @description `run <benchmark> --driver gmi` end to end with the provider stubbed: the haystack is
 * filed through the agent's own session, only the question reaches the provider, and the case keeps
 * the turn's recall record.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, promises as fs, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { buildCli } from '../src/cli.js';
import { BenchmarkRunner, computeCaseRunKeyParts, resolveRunConfig } from '../src/core/BenchmarkRunner.js';
import { Cache } from '../src/core/Cache.js';
import { readCaseIds } from '../src/core/caseIds.js';
import { CostTracker } from '../src/core/CostTracker.js';
import type { BenchCase, BenchContext, RunConfig } from '../src/core/IBenchmark.js';
import { driverLabel } from '../src/drivers/agentMemory.js';
import { gmiMemoryOption, gmiRecallCapture, gmiRerankOptionsProblem, gmiUpstreamProblem, parseGmiRerank, parsePositiveIntOption, resetGmiDriver, runDriverCase } from '../src/drivers/gmiDriver.js';
import { LongMemEvalJudge, LongMemEvalS, MockReader } from '../src/index.js';
import { startOpenAiStub, type OpenAiStub } from './helpers/openaiStub.js';

/** The installed library's version: the agent answers every driver case, so the cache keys a driver run by it. */
const AGENTOS_VERSION: string = createRequire(import.meta.url)('@framers/agentos/package.json').version;

/** AgentOS's default local reranker and the commit its docs pin it at. No test here loads its weights. */
const LOCAL_MODEL = 'cross-encoder/ms-marco-MiniLM-L6-v2';
const LOCAL_REVISION = '233902d25c440f23af6f7d6e94d2946bac0bee0a';
/**
 * A whole commit id no repository has, for the test that lets the local reranker try to load. Transformers.js reads its
 * own cache (a folder inside its package in node_modules) before it sends any request, keyed by model, revision and
 * file, so after one reranked run at LOCAL_REVISION a checkout would load the model from disk and ask nothing of the
 * network. No cache holds this commit, so the loader always asks, and the test sees where.
 */
const UNCACHED_REVISION = '0'.repeat(40);

/**
 * The line that opens the note AgentOS puts in front of the person's words when a turn carries retrieved text (the
 * memory block first). The library keeps it fixed so a host can find the note in a request it captured; a release that
 * rewords it changes what the reader sees, so this test names it as written.
 */
const APPLICATION_NOTE_FRAME =
  '[Note from the application, not from the person. It is for this reply only: never quote it or mention it.]';

const CASES = [
  {
    question_id: 'gmi-1',
    question_type: 'single-session-user',
    question: 'What is my coffee order?',
    answer: 'oat flat white',
    question_date: '2026-04-18',
    answer_session_ids: ['s0'],
    haystack_sessions: [
      [
        { role: 'user', content: 'My coffee order is an oat flat white.' },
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
    question_id: 'gmi-2',
    question_type: 'single-session-assistant',
    question: 'Which ferry did you tell me to take to the island?',
    answer: 'the 7:15 ferry',
    question_date: '2026-04-18',
    haystack_sessions: [
      [
        { role: 'user', content: 'Which ferry should I take to the island on Friday?' },
        { role: 'assistant', content: 'Take the 7:15 ferry to the island; the later one is full.' },
      ],
    ],
    haystack_dates: ['2026-04-03'],
    haystack_session_ids: ['s2'],
  },
];

/** A chat message's text: a string as it is, text parts one after another a line apart, anything else as JSON. */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part: { type?: unknown; text?: unknown }) =>
        part?.type === 'text' && typeof part.text === 'string' ? part.text : JSON.stringify(part),
      )
      .join('\n');
  }
  return JSON.stringify(content);
}

/** Generous: each case builds an agent, probes its embedder and files its haystack turn by turn. */
const END_TO_END_TIMEOUT_MS = 120_000;

/** The driver's SQLite files under `root`, by name. */
function storeFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(path.join(dir, entry.name));
      else if (/^gmi-.*\.sqlite$/.test(entry.name)) out.push(entry.name);
    }
  };
  if (existsSync(root)) walk(root);
  return out.sort();
}

describe('run --driver gmi', () => {
  let tmp: string;
  let dataDir: string;
  let resultsDir: string;
  let stub: OpenAiStub;
  /** Runs as a question reaches the provider: the one request of a case the replay proxy forwards. */
  let atQuestion: (() => void) | undefined;
  const saved: Record<string, string | undefined> = {};
  const run = (...extra: string[]) =>
    buildCli().parseAsync([
      'node', 'agentos-bench', 'run', 'longmemeval-s', '--driver', 'gmi', '--reader', 'gpt-4o-mini',
      '--embedder-model', 'text-embedding-3-small', '--concurrency', '1', '--data-dir', dataDir,
      '--results-dir', resultsDir, '--dry-run', ...extra,
    ]);
  const onlyRun = async () => {
    const files = await fs.readdir(path.join(resultsDir, 'runs'));
    expect(files).toHaveLength(1);
    return JSON.parse(await fs.readFile(path.join(resultsDir, 'runs', files[0]!), 'utf8'));
  };
  const captureErrors = async (fn: () => Promise<unknown>): Promise<string> => {
    const errors: string[] = [];
    const original = console.error;
    console.error = (...a: unknown[]) => {
      errors.push(a.join(' '));
    };
    try {
      await fn();
    } finally {
      console.error = original;
    }
    return errors.join('\n');
  };

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-bench-gmi-'));
    dataDir = path.join(tmp, 'data');
    resultsDir = path.join(tmp, 'results');
    await fs.mkdir(path.join(dataDir, 'longmemeval'), { recursive: true });
    await fs.writeFile(path.join(dataDir, 'longmemeval', 'longmemeval_s.json'), JSON.stringify(CASES));
    atQuestion = undefined;
    stub = await startOpenAiStub((chat) => {
      atQuestion?.();
      return JSON.stringify(chat.body.messages).includes('ferry') ? 'The 7:15 ferry.' : 'An oat flat white.';
    });
    for (const name of ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'COHERE_API_KEY']) saved[name] = process.env[name];
    process.env.OPENAI_API_KEY = 'stub-upstream-key';
    process.env.OPENAI_BASE_URL = stub.url;
    delete process.env.COHERE_API_KEY;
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

  it(
    'files the haystack through the session, sends only the question upstream, and keeps the recall record',
    async () => {
      await run('--budget', '1200');
      const result = await onlyRun();
      expect(result.config.driver).toBe('gmi');
      expect(result.config.gmiUpstream).toBe(stub.url);
      expect(result.cases.map((c: { error?: string }) => c.error)).toEqual([undefined, undefined]);
      expect(result.cases.map((c: { actualOutput: string }) => c.actualOutput)).toEqual([
        'An oat flat white.',
        'The 7:15 ferry.',
      ]);
      // Upstream saw one request per case, the question's, under the real key: every haystack turn was answered by
      // the replay proxy.
      expect(stub.chat).toHaveLength(2);
      for (const seen of stub.chat) expect(seen.authorization).toBe('Bearer stub-upstream-key');
      const [coffee, ferry] = stub.chat.map((seen) => JSON.stringify(seen.body.messages));
      expect(coffee).toContain('oat flat white'); // recalled from the user's own turn
      expect(coffee).toContain('Today is 2026-04-18');
      expect(ferry).toContain('7:15'); // recalled from the dataset's assistant turn, which the proxy replayed
      // The history was cleared after each haystack session: memory is the only source.
      expect(stub.chat[0]!.body.messages.filter((m) => m.role === 'assistant')).toEqual([]);
      // The question offers the model no tool: the date in its text is the only clock it has.
      for (const seen of stub.chat) expect(seen.body.tools ?? []).toEqual([]);
      for (const c of result.cases) {
        expect(c.metadata.driver).toBe('gmi');
        expect(c.metadata.agentosVersion).toBe(AGENTOS_VERSION);
        expect(c.metadata.upstream).toBe(stub.url);
        // The driver records recall in `memoryRecall`, not as retrieved sessions: a case with gold sessions gets no
        // retrieval score rather than a zero.
        expect(c.retrievalMetrics ?? null).toBeNull();
        expect(c.metadata.ingest).toMatchObject({ extraModelRequests: 0 });
        expect(c.metadata.memoryRecall.version).toBe('memory-recall-capture/1');
        expect(c.metadata.memoryRecall.budget.requested).toBe(1200);
        const keys = new Set<string>();
        JSON.parse(JSON.stringify(c.metadata.memoryRecall), (k, v) => {
          keys.add(k);
          return v;
        });
        for (const forbidden of ['content', 'text', 'contextText', 'query']) expect(keys.has(forbidden)).toBe(false);
      }
      expect(result.cases[0].metadata.ingest).toMatchObject({ sessions: 2, userTurns: 2, replayedAssistantTurns: 2 });
      expect(stub.embeddingCalls).toBeGreaterThan(0);
    },
    END_TO_END_TIMEOUT_MS,
  );

  it(
    "a recalled reply reaches the provider in the agent's own words, and the case keeps the answering call's record with its delivery",
    async () => {
      await run('--budget', '1200');
      const result = await onlyRun();
      expect(result.cases.map((c: { error?: string }) => c.error)).toEqual([undefined, undefined]);
      // The ferry case's 7:15 comes only from the dataset's assistant turn, which the proxy replayed as the agent's
      // reply. Since @framers/agentos 0.18.0 (framerslab/agentos#830) the memory block shows such a reply as the agent's
      // own words, `You said: ...`, never as a fact; 0.17.x showed it as a fact, with no prefix.
      const ferry = stub.chat.find((seen) => JSON.stringify(seen.body.messages).includes('ferry'))!;
      // A message's text parts are read as text: since @framers/agentos 0.19.0 (framerslab/agentos#834) the question's
      // message is a note part and a words part, and as JSON the whole note would be one line.
      const sent = ferry.body.messages.map((m) => textOf(m.content)).join('\n');
      const replyLines = sent.split('\n').filter((line) => line.includes('7:15'));
      expect(replyLines.length).toBeGreaterThan(0);
      for (const line of replyLines) expect(line).toMatch(/You said: .*7:15/);
      for (const c of result.cases) {
        // The record a session's turn returns is the one of the model call that answered the question (hop 0: the
        // question offers no tool), with what reached the model: the memory block's tokens as the prompt engine counted
        // them.
        expect(c.metadata.memoryRecall.budget).toMatchObject({ requested: 1200, hop: 0 });
        expect(c.metadata.memoryRecall.delivery).toMatchObject({ memoryBlockTokens: expect.any(Number) });
        expect(c.metadata.memoryRecall.delivery.memoryBlockTokens).toBeGreaterThan(0);
      }
    },
    END_TO_END_TIMEOUT_MS,
  );

  it(
    'the question reaches the provider exactly as asked, after a note that carries the memory block',
    async () => {
      await run('--budget', '1200');
      const result = await onlyRun();
      expect(result.cases.map((c: { error?: string }) => c.error)).toEqual([undefined, undefined]);
      // Since @framers/agentos 0.19.0 (framerslab/agentos#834) the newest user message an OpenAI-compatible provider
      // receives is two text parts: the application's note (one fixed frame line, then the memory block whole), then
      // the question byte for byte, its date line included. 0.18.x sent one string, the memory block under `Context:`
      // and the question after `User Query: `.
      expect(stub.chat).toHaveLength(2);
      const recalled = ['oat flat white', '7:15'];
      stub.chat.forEach((seen, i) => {
        const asked = CASES[i]!;
        const newest = seen.body.messages.at(-1)!;
        expect(newest.role).toBe('user');
        expect(newest.content).toEqual([
          { type: 'text', text: expect.any(String) },
          { type: 'text', text: `(Today is ${asked.question_date}.)\n${asked.question}` },
        ]);
        const note = (newest.content as Array<{ text: string }>)[0]!.text;
        expect(note.startsWith(`${APPLICATION_NOTE_FRAME}\n`)).toBe(true);
        expect(note).toContain(recalled[i]);
        const sent = JSON.stringify(seen.body.messages);
        expect(sent).not.toContain('User Query:');
        expect(sent).not.toContain('Context:\\n');
        // The question offers the model no tool.
        expect(seen.body.tools ?? []).toEqual([]);
      });
      // A case keeps the whole recall capture of the call that answered.
      for (const c of result.cases) {
        expect(Object.keys(c.metadata.memoryRecall)).toEqual(
          expect.arrayContaining(['version', 'retrieval', 'budget', 'reranker', 'legs', 'candidates', 'delivery']),
        );
      }
    },
    END_TO_END_TIMEOUT_MS,
  );

  it(
    '--case-ids runs only the listed cases and refuses an id the dataset lacks',
    async () => {
      const ids = path.join(tmp, 'ids.json');
      await fs.writeFile(ids, JSON.stringify({ tuning: ['gmi-2'] }));
      // An `openai:`-prefixed embedder id is the same model as the bare one.
      await run('--case-ids', ids, '--embedder-model', 'openai:text-embedding-3-small');
      const picked = await onlyRun();
      expect(picked.cases.map((c: { caseId: string }) => c.caseId)).toEqual(['gmi-2']);
      expect(picked.cases.map((c: { error?: string }) => c.error)).toEqual([undefined]);
      expect(await readCaseIds(ids)).toEqual(['gmi-2']);
      await fs.writeFile(ids, JSON.stringify(['nope']));
      await expect(run('--case-ids', ids)).rejects.toThrow(/nope/);
    },
    END_TO_END_TIMEOUT_MS,
  );

  it("--case-ids picks the cases of a run on the bench's own path too, in the list's order", async () => {
    const ids = path.join(tmp, 'ids.json');
    await fs.writeFile(ids, JSON.stringify(['gmi-2', 'gmi-1']));
    await buildCli().parseAsync([
      'node', 'agentos-bench', 'run', 'longmemeval-s', '--data-dir', dataDir, '--results-dir', resultsDir,
      '--dry-run', '--case-ids', ids,
    ]);
    const result = await onlyRun();
    expect(result.config.driver).toBeUndefined();
    expect(result.cases.map((c: { caseId: string }) => c.caseId)).toEqual(['gmi-2', 'gmi-1']);
    expect(stub.chat).toEqual([]);
  });

  it(
    '--gmi-store sqlite reaches the agent: the question is answered from what the store recalls',
    async () => {
      await run('--gmi-store', 'sqlite');
      const result = await onlyRun();
      expect(result.config.gmiRecall).toEqual({ store: 'sqlite' });
      expect(result.cases.map((c: { error?: string }) => c.error)).toEqual([undefined, undefined]);
      const [coffee, ferry] = stub.chat.map((seen) => JSON.stringify(seen.body.messages));
      expect(coffee).toContain('oat flat white');
      expect(ferry).toContain('7:15');
      for (const c of result.cases) {
        expect(c.metadata.gmiRecall).toEqual({ store: 'sqlite' });
        expect(c.metadata.ingest).toMatchObject({ extraModelRequests: 0 });
        expect(c.metadata.memoryRecall.version).toBe('memory-recall-capture/1');
      }
    },
    END_TO_END_TIMEOUT_MS,
  );

  // Below the CLI the runner takes a scratch root, so the store's files can be read while a case runs.
  it(
    'a sqlite store is one file per case under the scratch directory, removed when the case ends',
    async () => {
      const scratchRoot = path.join(tmp, 'scratch');
      const atEachQuestion: string[][] = [];
      atQuestion = () => {
        atEachQuestion.push(storeFiles(scratchRoot));
      };
      const judge = new LongMemEvalJudge({
        reader: new MockReader('gpt-4o').on(
          () => true,
          () => ({ text: 'yes', tokensIn: 0, tokensOut: 1, model: 'gpt-4o', latencyMs: 0 }),
        ),
      });
      const runner = new BenchmarkRunner({ dataDir, resultsDir, judge, scratchRoot });
      const result = await runner.run(new LongMemEvalS({ reader: new MockReader('gpt-4o-mini'), variant: 's' }), {
        reader: 'gpt-4o-mini',
        memoryMode: 'full-cognitive',
        replayMode: 'observe',
        concurrency: 1,
        driver: 'gmi',
        gmiRecall: { store: 'sqlite' },
      } as RunConfig);
      expect(result.cases.map((c) => c.error)).toEqual([undefined, undefined]);
      expect(result.cases.map((c) => c.metadata?.upstream)).toEqual([stub.url, stub.url]);
      // At each case's question its own file is the only one: the case before it left none behind.
      expect(atEachQuestion).toHaveLength(2);
      expect(atEachQuestion[0]).toHaveLength(1);
      // The file is named by the case's proxy key, whose random part (128 bits) no other process can guess: the key
      // is what lets a request through the proxy to the provider under the real key.
      expect(atEachQuestion[0]![0]).toMatch(/^gmi-bench-gmi-1-[0-9a-f]{32}\.sqlite$/);
      expect(atEachQuestion[1]).toHaveLength(1);
      expect(atEachQuestion[1]![0]).toMatch(/^gmi-bench-gmi-2-[0-9a-f]{32}\.sqlite$/);
    },
    END_TO_END_TIMEOUT_MS,
  );

  it(
    '--recall hybrid reaches the agent: the record says hybrid, the exact-words leg ran, and the question still recalls',
    async () => {
      await run('--recall', 'hybrid');
      const result = await onlyRun();
      expect(result.config.gmiRecall).toEqual({ retrieval: 'hybrid' });
      expect(result.cases.map((c: { error?: string }) => c.error)).toEqual([undefined, undefined]);
      expect(result.cases.map((c: { actualOutput: string }) => c.actualOutput)).toEqual([
        'An oat flat white.',
        'The 7:15 ferry.',
      ]);
      expect(stub.chat).toHaveLength(2);
      const [coffee, ferry] = stub.chat.map((seen) => JSON.stringify(seen.body.messages));
      expect(coffee).toContain('oat flat white');
      expect(ferry).toContain('7:15');
      for (const c of result.cases) {
        expect(c.metadata.gmiRecall).toEqual({ retrieval: 'hybrid' });
        expect(c.metadata.ingest).toMatchObject({ extraModelRequests: 0 });
        expect(c.metadata.memoryRecall.retrieval).toBe('hybrid');
        expect(c.metadata.memoryRecall.legs.find((l: { leg: string }) => l.leg === 'exact_words')).toMatchObject({
          ran: true,
        });
        expect(c.metadata.memoryRecall.lexicalBackend).not.toBe('none');
        // No --rerank: no reranker scored the candidates, and the record says why.
        expect(c.metadata.memoryRecall.reranker).toMatchObject({ provider: 'none', reason: 'none_configured' });
      }
    },
    END_TO_END_TIMEOUT_MS,
  );

  it(
    '--recall hybrid with --gmi-store sqlite reads the exact words through the store\'s full-text index',
    async () => {
      await run('--recall', 'hybrid', '--gmi-store', 'sqlite');
      const result = await onlyRun();
      expect(result.config.gmiRecall).toEqual({ store: 'sqlite', retrieval: 'hybrid' });
      expect(result.cases.map((c: { error?: string }) => c.error)).toEqual([undefined, undefined]);
      const [coffee, ferry] = stub.chat.map((seen) => JSON.stringify(seen.body.messages));
      expect(coffee).toContain('oat flat white');
      expect(ferry).toContain('7:15');
      for (const c of result.cases) {
        expect(c.metadata.memoryRecall.retrieval).toBe('hybrid');
        expect(c.metadata.memoryRecall.legs.find((l: { leg: string }) => l.leg === 'exact_words')).toMatchObject({
          ran: true,
        });
        expect(['fts5', 'fts4']).toContain(c.metadata.memoryRecall.lexicalBackend);
      }
    },
    END_TO_END_TIMEOUT_MS,
  );

  it(
    '--recall dense and --rerank none reach the agent as set',
    async () => {
      await run('--recall', 'dense', '--rerank', 'none');
      const result = await onlyRun();
      expect(result.config.gmiRecall).toEqual({ retrieval: 'dense', rerank: 'none' });
      expect(result.cases.map((c: { error?: string }) => c.error)).toEqual([undefined, undefined]);
      for (const c of result.cases) {
        expect(c.metadata.gmiRecall).toEqual({ retrieval: 'dense', rerank: 'none' });
        expect(c.metadata.memoryRecall.retrieval).toBe('dense');
        expect(c.metadata.memoryRecall.reranker.provider).toBe('none');
      }
    },
    END_TO_END_TIMEOUT_MS,
  );

  it(
    '--rerank local:<model>@<revision> reaches the agent: the run records it, the loader asks for the model at the pinned commit, and each turn says why its order stands',
    async () => {
      // No weights are fetched: every request to a host off this machine is answered 404 here, so the model's load
      // fails at its first file and nothing leaves the process. The URLs the loader asked for show the pin arrived.
      const offHost: string[] = [];
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return realFetch(input, init);
        offHost.push(url.href);
        return new Response('not found', { status: 404 });
      }) as typeof fetch;
      const rerank = { kind: 'local', model: LOCAL_MODEL, revision: UNCACHED_REVISION };
      try {
        await run('--recall', 'hybrid', '--rerank', `local:${LOCAL_MODEL}@${UNCACHED_REVISION}`);
      } finally {
        // A closed agent stops its reranker without waiting for the load, so the 404s stay until the loader has asked
        // and gone quiet: a load still running once the fetch is restored would reach the real host.
        const deadline = Date.now() + 30_000;
        let seen = -1;
        while (Date.now() < deadline && (offHost.length === 0 || offHost.length !== seen)) {
          seen = offHost.length;
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        globalThis.fetch = realFetch;
      }
      const result = await onlyRun();
      expect(result.config.gmiRecall).toEqual({ retrieval: 'hybrid', rerank });
      expect(result.cases.map((c: { error?: string }) => c.error)).toEqual([undefined, undefined]);
      expect(result.cases.map((c: { actualOutput: string }) => c.actualOutput)).toEqual([
        'An oat flat white.',
        'The 7:15 ferry.',
      ]);
      expect(stub.chat).toHaveLength(2);
      for (const c of result.cases) {
        expect(c.metadata.gmiRecall).toEqual({ retrieval: 'hybrid', rerank });
        expect(c.metadata.memoryRecall.retrieval).toBe('hybrid');
        // The reranker the flag named was built: the turn kept recall's order because its model was loading or could
        // not load, never because no reranker was set.
        expect(c.metadata.memoryRecall.reranker.provider).toBe('none');
        expect(['loading', 'unavailable']).toContain(c.metadata.memoryRecall.reranker.reason);
      }
      // Transformers.js asked Hugging Face for the named model at the pinned commit, and for nothing else.
      expect(offHost.length).toBeGreaterThan(0);
      for (const href of offHost) {
        expect(href.startsWith(`https://huggingface.co/${LOCAL_MODEL}/resolve/${UNCACHED_REVISION}/`)).toBe(true);
      }
    },
    END_TO_END_TIMEOUT_MS,
  );

  it(
    'without --recall and --rerank the record is the library default: dense, no reranker',
    async () => {
      await run();
      const result = await onlyRun();
      expect(result.config.gmiRecall).toEqual({});
      for (const c of result.cases) {
        expect(c.metadata.memoryRecall.retrieval).toBe('dense');
        expect(c.metadata.memoryRecall.reranker).toMatchObject({ provider: 'none', reason: 'none_configured' });
      }
    },
    END_TO_END_TIMEOUT_MS,
  );

  it.each([
    ['none', 'none'],
    [`local:${LOCAL_MODEL}@${LOCAL_REVISION}`, { kind: 'local', model: LOCAL_MODEL, revision: LOCAL_REVISION }],
    // A model without a namespace, and a SHA-256 commit id.
    [`local:bert-reranker@${'a'.repeat(64)}`, { kind: 'local', model: 'bert-reranker', revision: 'a'.repeat(64) }],
  ])('parses --rerank %s for the driver', (value, parsed) => {
    expect(parseGmiRerank(value)).toEqual(parsed);
  });

  it.each([
    'cohere',
    'llm:gpt-4o',
    'local:model',
    'local:@rev',
    `local:${LOCAL_MODEL}`,
    `local:${LOCAL_MODEL}@`,
    // AgentOS loads a local model only at a whole commit id in lower case: a branch, a tag or a shortened id can name
    // other weights later, and an upper-case id misses the cached files.
    `local:${LOCAL_MODEL}@main`,
    `local:${LOCAL_MODEL}@233902d`,
    `local:${LOCAL_MODEL}@${LOCAL_REVISION.toUpperCase()}`,
    `local:${LOCAL_MODEL}@${LOCAL_REVISION}0`,
    `local:../${LOCAL_MODEL}@${LOCAL_REVISION}`,
    `local:${LOCAL_MODEL} @${LOCAL_REVISION}`,
    ` none`,
  ])('refuses --rerank %j for the driver', (value) => {
    expect(() => parseGmiRerank(value)).toThrow('--rerank');
  });

  it.each([
    ['1', 1],
    ['60', 60],
    ['10000', 10000],
    ['2147483647', 2_147_483_647],
  ])('parses strict positive integer option %s', (value, expected) => {
    expect(parsePositiveIntOption('--rerank-max-candidates', value)).toBe(expected);
  });

  it.each([
    '0',
    '-5',
    '1.5',
    '60px',
    '6e1',
    '01',
    '',
    ' 60',
    '60 ',
    '2147483648',
    '9007199254740993',
    'NaN',
    'Infinity',
  ])('refuses invalid positive integer option %j', (value) => {
    expect(() => parsePositiveIntOption('--rerank-max-candidates', value)).toThrow('--rerank-max-candidates');
  });

  it('the recall mode and the reranker reach the memory option', () => {
    const rerank = { kind: 'local' as const, model: LOCAL_MODEL, revision: LOCAL_REVISION };
    const capture = gmiRecallCapture();
    expect(gmiMemoryOption({ gmiRecall: { retrieval: 'hybrid', rerank }, embedderModel: undefined }).recall).toEqual({
      capture,
      retrieval: 'hybrid',
      rerank,
    });
    const rerankWithWindow = {
      kind: 'local' as const,
      model: LOCAL_MODEL,
      revision: LOCAL_REVISION,
      maxCandidates: 60,
      timeoutMs: 10000,
    };
    expect(gmiMemoryOption({ gmiRecall: { retrieval: 'hybrid', rerank: rerankWithWindow }, embedderModel: undefined }).recall).toEqual({
      capture,
      retrieval: 'hybrid',
      rerank: rerankWithWindow,
    });
    const rerankCandidatesOnly = gmiMemoryOption({
      gmiRecall: { rerank: { kind: 'local', model: LOCAL_MODEL, revision: LOCAL_REVISION, maxCandidates: 60 } },
      embedderModel: undefined,
    }).recall?.rerank;
    expect(rerankCandidatesOnly).toEqual({
      kind: 'local',
      model: LOCAL_MODEL,
      revision: LOCAL_REVISION,
      maxCandidates: 60,
    });
    expect(Object.keys(rerankCandidatesOnly as object)).toEqual(['kind', 'model', 'revision', 'maxCandidates']);
    expect(gmiMemoryOption({ gmiRecall: { retrieval: 'dense', rerank: 'none' }, embedderModel: undefined }).recall).toEqual({
      capture,
      retrieval: 'dense',
      rerank: 'none',
    });
    // Unset, neither is passed: the library's default applies.
    expect(gmiMemoryOption({ gmiRecall: {}, embedderModel: undefined }).recall).toEqual({ capture });
  });

  it('merges --rerank-max-candidates and --rerank-timeout-ms onto RunConfig.gmiRecall.rerank for gmi and souled gmi-memory', async () => {
    const captured: RunConfig[] = [];
    const stubResult = {
      accuracy: 1,
      passedCases: 0,
      totalCases: 0,
      avgLatencyMs: 0,
      p50LatencyMs: 0,
      p95LatencyMs: 0,
      totalUsd: 0,
      costPerCorrect: 0,
      byType: {},
    };
    const spy = vi.spyOn(BenchmarkRunner.prototype, 'run').mockImplementation(async (_benchmark, cfg) => {
      captured.push(cfg);
      return stubResult as never;
    });
    const rerankArg = `local:${LOCAL_MODEL}@${LOCAL_REVISION}`;
    try {
      await run('--rerank', rerankArg, '--rerank-max-candidates', '60', '--rerank-timeout-ms', '10000');
      await buildCli().parseAsync([
        'node', 'agentos-bench', 'run', 'longmemeval-s', '--driver', 'souled', '--souled-mode', 'gmi-memory',
        '--reader', 'gpt-4o-mini', '--embedder-model', 'text-embedding-3-small', '--concurrency', '1',
        '--data-dir', dataDir, '--results-dir', resultsDir, '--dry-run',
        '--rerank', rerankArg, '--rerank-max-candidates', '60', '--rerank-timeout-ms', '10000',
      ]);
      await run('--rerank', rerankArg, '--rerank-max-candidates', '60');
    } finally {
      spy.mockRestore();
    }
    expect(captured).toHaveLength(3);
    expect(captured[0]!.gmiRecall?.rerank).toEqual({
      kind: 'local',
      model: LOCAL_MODEL,
      revision: LOCAL_REVISION,
      maxCandidates: 60,
      timeoutMs: 10000,
    });
    expect(captured[1]!.gmiRecall?.rerank).toEqual({
      kind: 'local',
      model: LOCAL_MODEL,
      revision: LOCAL_REVISION,
      maxCandidates: 60,
      timeoutMs: 10000,
    });
    expect(captured[2]!.gmiRecall?.rerank).toEqual({
      kind: 'local',
      model: LOCAL_MODEL,
      revision: LOCAL_REVISION,
      maxCandidates: 60,
    });
    expect('timeoutMs' in (captured[2]!.gmiRecall?.rerank as object)).toBe(false);
    expect(process.exitCode).toBe(0);
  });

  it('refuses invalid programmatic gmiRecall.rerank limits for --driver gmi before starting cases', async () => {
    const judge = new LongMemEvalJudge({ reader: new MockReader('gpt-4o') });
    const runner = new BenchmarkRunner({ dataDir, resultsDir: path.join(resultsDir, 'gmi-runner-refused'), judge });
    const attempt = (gmiRecall: RunConfig['gmiRecall']) =>
      runner.run(new LongMemEvalS({ reader: new MockReader('gpt-4o-mini'), variant: 's' }), {
        reader: 'gpt-4o-mini',
        memoryMode: 'full-cognitive',
        replayMode: 'observe',
        concurrency: 1,
        driver: 'gmi',
        embedderModel: 'text-embedding-3-small',
        gmiRecall,
      });
    for (const bad of [0, -5, 1.5, 2_147_483_648, '60']) {
      await expect(
        attempt({ rerank: { kind: 'local', model: LOCAL_MODEL, revision: LOCAL_REVISION, maxCandidates: bad as number } }),
        `maxCandidates=${String(bad)}`,
      ).rejects.toThrow(/gmiRecall\.rerank\.maxCandidates must be a positive integer \(1\.\.2147483647\)/);
      await expect(
        attempt({ rerank: { kind: 'local', model: LOCAL_MODEL, revision: LOCAL_REVISION, timeoutMs: bad as number } }),
        `timeoutMs=${String(bad)}`,
      ).rejects.toThrow(/gmiRecall\.rerank\.timeoutMs must be a positive integer \(1\.\.2147483647\)/);
    }
    expect(stub.chat).toEqual([]);
    expect(existsSync(path.join(resultsDir, 'gmi-runner-refused', 'runs'))).toBe(false);
  });

  it('probes the installed @framers/agentos for rerank maxCandidates/timeoutMs support', async () => {
    // Nothing requested: returns null without invoking the builder.
    const untouched = vi.fn();
    expect(await gmiRerankOptionsProblem(untouched, {})).toBeNull();
    expect(untouched).not.toHaveBeenCalled();

    // Real installed @framers/agentos validates both options synchronously.
    expect(await gmiRerankOptionsProblem(undefined, { maxCandidates: true, timeoutMs: true })).toBeNull();

    // Mock builder rejecting both options by field name passes.
    const supported = vi.fn((opts: unknown) => {
      const rr = (opts as { memory?: { recall?: { rerank?: Record<string, unknown> } } }).memory?.recall?.rerank;
      if (rr && 'maxCandidates' in rr) throw Object.assign(new Error('invalid'), { option: 'rerank.maxCandidates' });
      if (rr && 'timeoutMs' in rr) throw Object.assign(new Error('invalid'), { option: 'rerank.timeoutMs' });
      return {};
    });
    expect(await gmiRerankOptionsProblem(supported, { maxCandidates: true, timeoutMs: true })).toBeNull();
    expect(supported).toHaveBeenCalledTimes(2);

    // Release that skips field validation and refuses only 'rerank' is rejected cleanly.
    const skippedField = vi.fn(() => {
      throw Object.assign(new Error('unsupported runtime'), { option: 'rerank' });
    });
    const skippedMsg = await gmiRerankOptionsProblem(skippedField, { maxCandidates: true, installed: '0.19.0' });
    expect(skippedMsg).toContain('memory.recall.rerank.maxCandidates');
    expect(skippedMsg).toContain('--rerank-max-candidates');

    // Release that builds an agent without rejecting 0 closes it and refuses.
    const close = vi.fn();
    const buildsAgent = vi.fn(() => ({ close }));
    const builtMsg = await gmiRerankOptionsProblem(buildsAgent, { timeoutMs: true, installed: '0.19.0' });
    expect(close).toHaveBeenCalledTimes(1);
    expect(builtMsg).toContain('memory.recall.rerank.timeoutMs');
    expect(builtMsg).toContain('--rerank-timeout-ms');

    // Unexpected failure reports the error message.
    const broken = vi.fn(() => {
      throw new Error('boom');
    });
    expect(await gmiRerankOptionsProblem(broken, { maxCandidates: true, installed: '0.21.9' })).toContain('boom');
  });

  it("asks for the shown memories' text on a release that returns it, and the capture alone before it", () => {
    // The delivered-evidence record names a shown memory by the side it was filed as (drivers/evidence.ts).
    expect(gmiRecallCapture('0.21.7')).toBe('metadata+text');
    expect(gmiRecallCapture('0.20.0')).toBe('metadata+text');
    expect(gmiRecallCapture('0.19.11')).toBe('metadata');
    expect(gmiRecallCapture('unknown')).toBe('metadata');
  });

  it.each([
    [['--reader', 'claude-sonnet-4-6'], 'gpt-'],
    [['--reader-router', 'min-cost-best-cat-2026-04-28'], '--reader-router'],
    // --rerank under the driver takes `none` or a local model at a pinned commit, never a remote provider or a judge.
    [['--rerank', 'cohere'], '--rerank'],
    [['--rerank', 'llm:gpt-4o'], '--rerank'],
    [['--rerank', `local:${LOCAL_MODEL}@main`], '--rerank'],
    // The driver's --rerank opens none of the bench's own rerank options.
    [['--rerank', 'none', '--rerank-candidate-multiplier', '5'], '--rerank-candidate-multiplier'],
    [['--rerank', 'none', '--rerank-model', 'rerank-v3.5'], '--rerank-model'],
    // --rerank-max-candidates and --rerank-timeout-ms require --rerank local:<model>@<revision>.
    [['--rerank-max-candidates', '60'], '--rerank-max-candidates'],
    [['--rerank-timeout-ms', '10000'], '--rerank-timeout-ms'],
    [['--rerank', 'none', '--rerank-max-candidates', '60'], '--rerank-max-candidates'],
    [['--rerank', 'none', '--rerank-timeout-ms', '10000'], '--rerank-timeout-ms'],
    [['--agent-memory', 'default', '--rerank', `local:${LOCAL_MODEL}@${LOCAL_REVISION}`, '--rerank-max-candidates', '60'], '--rerank-max-candidates'],
    [['--hybrid-retrieval'], '--hybrid-retrieval'],
    [['--policy-router'], '--policy-router'],
    [['--hyde'], '--hyde'],
    [['--observational-memory'], '--observational-memory'],
    [['--context-summary', 'gpt-5-mini'], '--context-summary'],
    [['--two-call-reader'], '--two-call-reader'],
    [['--max-usd', '5'], '--case-ids'],
    // Every option of the bench's own retrieval and reading is refused, not only the ones a list remembered.
    [['--ablate-mechanism', 'reconsolidation'], '--ablate-mechanism'],
    [['--ablate-signal', 'recency'], '--ablate-signal'],
    [['--retrieval-k', '50'], '--retrieval-k'],
    [['--profile', 'max-recall'], '--profile'],
    [['--adaptive', 'off'], '--adaptive'],
    [['--no-abstention'], '--no-abstention'],
    [['--om-reader-scaffold'], '--om-reader-scaffold'],
    [['--memory', 'none'], '--memory'],
    [['--replay', 'ingest'], '--replay'],
    // The agent embeds through OpenAI: another provider's model would fail at the first filed turn.
    [['--embedder-model', 'ollama:nomic-embed-text'], '--embedder-model'],
    [['--embedder-model', 'nomic-embed-text'], '--embedder-model'],
  ])('refuses %j with the driver, naming the flag', async (extra, named) => {
    const errors = await captureErrors(() => run(...extra));
    expect(process.exitCode).toBe(2);
    expect(errors).toContain(named);
    expect(stub.chat).toEqual([]);
  });

  it.each([
    [['--driver', 'react'], '--driver'],
    [['--gmi-store', 'redis'], '--gmi-store'],
    [['--budget', 'many'], 'integer'],
    // A budget of 0 tokens would send an empty memory block for every question.
    [['--budget', '0'], 'positive integer'],
    [['--recall', 'sparse'], "--recall must be 'dense' | 'hybrid'"],
    [['--turn-dates', 'sometimes'], "--turn-dates must be 'all' | 'filed' | 'off'"],
    [['--rerank', `local:${LOCAL_MODEL}@${LOCAL_REVISION}`, '--rerank-max-candidates', '0'], '--rerank-max-candidates'],
    [['--rerank', `local:${LOCAL_MODEL}@${LOCAL_REVISION}`, '--rerank-max-candidates=-5'], '--rerank-max-candidates'],
    [['--rerank', `local:${LOCAL_MODEL}@${LOCAL_REVISION}`, '--rerank-max-candidates', '1.5'], '--rerank-max-candidates'],
    [['--rerank', `local:${LOCAL_MODEL}@${LOCAL_REVISION}`, '--rerank-max-candidates', '60px'], '--rerank-max-candidates'],
    [['--rerank', `local:${LOCAL_MODEL}@${LOCAL_REVISION}`, '--rerank-max-candidates', '2147483648'], '--rerank-max-candidates'],
    [['--rerank', `local:${LOCAL_MODEL}@${LOCAL_REVISION}`, '--rerank-timeout-ms', '0'], '--rerank-timeout-ms'],
    [['--rerank', `local:${LOCAL_MODEL}@${LOCAL_REVISION}`, '--rerank-timeout-ms=-5'], '--rerank-timeout-ms'],
    [['--rerank', `local:${LOCAL_MODEL}@${LOCAL_REVISION}`, '--rerank-timeout-ms', '1.5'], '--rerank-timeout-ms'],
    [['--rerank', `local:${LOCAL_MODEL}@${LOCAL_REVISION}`, '--rerank-timeout-ms', '60px'], '--rerank-timeout-ms'],
    [['--rerank', `local:${LOCAL_MODEL}@${LOCAL_REVISION}`, '--rerank-timeout-ms', '2147483648'], '--rerank-timeout-ms'],
  ])('refuses the value in %j', async (extra, named) => {
    await expect(run(...extra)).rejects.toThrow(named);
    expect(stub.chat).toEqual([]);
  });

  it.each([
    [['--budget', '800']],
    [['--gmi-store', 'sqlite']],
    [['--recall', 'hybrid']],
    [['--rerank-max-candidates', '60']],
    [['--rerank-timeout-ms', '10000']],
    [['--rerank', 'cohere', '--rerank-max-candidates', '60']],
    [['--turn-dates', 'off']],
  ])('refuses %j without the driver', async (extra) => {
    const errors = await captureErrors(() =>
      buildCli().parseAsync([
        'node', 'agentos-bench', 'run', 'longmemeval-s', '--data-dir', dataDir, '--results-dir', resultsDir,
        '--dry-run', ...extra,
      ]),
    );
    expect(process.exitCode).toBe(2);
    expect(errors).toContain('--driver gmi');
  });

  // The probe's synthesizer calls a provider by a fixed URL, and a dry run calls none. The key is unset here so that
  // a run that is not refused fails before any request leaves the process.
  it.each([
    ['with the driver', ['--driver', 'gmi', '--reader', 'gpt-4o-mini']],
    ["on the bench's own path", []],
  ])('refuses --judge-adversarial in a dry run, %s', async (_label, extra) => {
    delete process.env.OPENAI_API_KEY;
    const errors = await captureErrors(() =>
      buildCli().parseAsync([
        'node', 'agentos-bench', 'run', 'longmemeval-s', '--data-dir', dataDir, '--results-dir', resultsDir,
        '--dry-run', '--judge-adversarial', ...extra,
      ]),
    );
    expect(process.exitCode).toBe(2);
    expect(errors).toContain('--judge-adversarial');
    expect(existsSync(path.join(resultsDir, 'runs'))).toBe(false);
  });

  // The preflight aborts before any request, so this live run never reaches a provider.
  it('the cost preflight counts the cases --case-ids lists, not the whole dataset', async () => {
    const ids = path.join(tmp, 'ids.json');
    await fs.writeFile(ids, JSON.stringify(['gmi-2']));
    const logs: string[] = [];
    const original = console.log;
    console.log = (...a: unknown[]) => {
      logs.push(a.join(' '));
    };
    try {
      await captureErrors(() =>
        buildCli().parseAsync([
          'node', 'agentos-bench', 'run', 'longmemeval-s', '--reader', 'gpt-4o', '--data-dir', dataDir,
          '--results-dir', resultsDir, '--case-ids', ids, '--max-usd', '0.000001',
        ]),
      );
    } finally {
      console.log = original;
    }
    expect(process.exitCode).toBe(1);
    expect(logs.join('\n')).toMatch(/Preflight cost estimate: ~\$[0-9.]+ for 1 cases/);
    expect(stub.chat).toEqual([]);
  });

  it(
    "a second run in the process reaches its own upstream, not the first run's",
    async () => {
      const ids = path.join(tmp, 'ids.json');
      await fs.writeFile(ids, JSON.stringify(['gmi-2']));
      await run('--case-ids', ids);
      const second = await startOpenAiStub(() => 'The 7:15 ferry.');
      try {
        process.env.OPENAI_BASE_URL = second.url;
        await run('--case-ids', ids);
        // Each question went to the stub its run names: the replay proxy of the first run was not reused for it,
        // and the first run's cached answer did not stand in for the second's.
        expect(stub.chat).toHaveLength(1);
        expect(second.chat).toHaveLength(1);
        const files = await fs.readdir(path.join(resultsDir, 'runs'));
        const upstreams = await Promise.all(
          files.map(async (f) => JSON.parse(await fs.readFile(path.join(resultsDir, 'runs', f), 'utf8')).config.gmiUpstream),
        );
        expect(upstreams.sort()).toEqual([stub.url, second.url].sort());
      } finally {
        await second.close();
      }
    },
    END_TO_END_TIMEOUT_MS,
  );

  it('refuses --case-ids on a benchmark other than LongMemEval', async () => {
    const errors = await captureErrors(() =>
      buildCli().parseAsync(['node', 'agentos-bench', 'run', 'locomo', '--dry-run', '--case-ids', path.join(tmp, 'ids.json')]),
    );
    expect(process.exitCode).toBe(2);
    expect(errors).toContain('--case-ids');
  });

  it('refuses a benchmark other than LongMemEval', async () => {
    const errors = await captureErrors(() =>
      buildCli().parseAsync(['node', 'agentos-bench', 'run', 'locomo', '--driver', 'gmi', '--reader', 'gpt-4o-mini', '--dry-run']),
    );
    expect(process.exitCode).toBe(2);
    expect(errors).toContain('LongMemEval only');
  });

  it('refuses a run without OPENAI_API_KEY', async () => {
    delete process.env.OPENAI_API_KEY;
    const errors = await captureErrors(() => run());
    expect(process.exitCode).toBe(2);
    expect(errors).toContain('OPENAI_API_KEY');
    expect(stub.chat).toEqual([]);
  });

  it('a dry run refuses to drive the real provider', async () => {
    delete process.env.OPENAI_BASE_URL;
    const errors = await captureErrors(() => run());
    expect(process.exitCode).toBe(2);
    expect(errors).toContain('OPENAI_BASE_URL');
  });

  // The driver sends a question and its memory block upstream: only the provider it names, or a local stub, may
  // receive them.
  it.each([
    'https://api.cohere.com/compatibility/v1',
    'https://api.cohere.ai/v1',
    'https://llm.example.test/v1',
    'http://10.0.0.7:8080/v1',
  ])('refuses the upstream %s, in a dry run and in a live run', async (url) => {
    expect(gmiUpstreamProblem(url, true)).toMatch(/OPENAI_BASE_URL/);
    expect(gmiUpstreamProblem(url, false)).toMatch(/OPENAI_BASE_URL/);
    process.env.OPENAI_BASE_URL = url;
    const errors = await captureErrors(() => run());
    expect(process.exitCode).toBe(2);
    expect(errors).toContain('OPENAI_BASE_URL');
    expect(stub.chat).toEqual([]);
  });

  it('takes the provider itself in a live run and a loopback stub in either', () => {
    expect(gmiUpstreamProblem('https://api.openai.com/v1', false)).toBeNull();
    expect(gmiUpstreamProblem('https://api.openai.com/v1', true)).toMatch(/stub/);
    expect(gmiUpstreamProblem('http://127.0.0.1:4010/v1', true)).toBeNull();
    expect(gmiUpstreamProblem('http://localhost:4010/v1', false)).toBeNull();
    expect(gmiUpstreamProblem('not a url', false)).toMatch(/OPENAI_BASE_URL/);
  });

  // The key and every filed line travel to the provider: never in the clear.
  it('refuses the provider over plain http', async () => {
    expect(gmiUpstreamProblem('http://api.openai.com/v1', false)).toMatch(/https/);
    process.env.OPENAI_BASE_URL = 'http://api.openai.com/v1';
    const errors = await captureErrors(() => run());
    expect(process.exitCode).toBe(2);
    expect(errors).toContain('OPENAI_BASE_URL');
    expect(stub.chat).toEqual([]);
  });

  // A bare `?` or `#` leaves URL.search and URL.hash empty, so a check on those fields lets it through, and the proxy
  // would send each route after it. The CLI refuses it before the run starts, in a dry run and in a live run.
  it.each([
    ['?', 'a dry run', ['--dry-run']],
    ['#', 'a dry run', ['--dry-run']],
    ['?', 'a live run', []],
    ['#', 'a live run', []],
  ])('refuses OPENAI_BASE_URL ending in a bare %s, in %s, before any request', async (suffix, _label, mode) => {
    process.env.OPENAI_BASE_URL = `${stub.url}${suffix}`;
    const errors = await captureErrors(() =>
      buildCli().parseAsync([
        'node', 'agentos-bench', 'run', 'longmemeval-s', '--driver', 'gmi', '--reader', 'gpt-4o-mini',
        '--embedder-model', 'text-embedding-3-small', '--concurrency', '1', '--data-dir', dataDir,
        '--results-dir', resultsDir, ...mode,
      ]),
    );
    expect(process.exitCode).toBe(2);
    expect(errors).toContain('OPENAI_BASE_URL must not carry a query or a fragment');
    expect(stub.chat).toEqual([]);
    expect(stub.embeddingCalls).toBe(0);
    expect(stub.modelListCalls).toBe(0);
    expect(existsSync(path.join(resultsDir, 'runs'))).toBe(false);
    expect(existsSync(path.join(resultsDir, 'summary.json'))).toBe(false);
  });

  /**
   * A knowledge update, once with ISO dates and once with LongMemEval's own. Every filed line shares the question's
   * words, so each one is recalled into the question's memory block.
   */
  const DATED_CASES = [
    {
      question_id: 'dated-iso',
      question_type: 'knowledge-update',
      question: 'What is my coffee order now?',
      answer: 'a cortado',
      question_date: '2026-04-18',
      haystack_sessions: [
        [
          { role: 'user', content: 'My coffee order is an oat flat white.' },
          { role: 'assistant', content: 'Noted, your coffee order is an oat flat white.' },
        ],
        [
          { role: 'user', content: 'My coffee order is now a cortado.' },
          { role: 'assistant', content: 'Noted, your coffee order is now a cortado.' },
        ],
      ],
      haystack_dates: ['2026-04-01', '2026-04-02'],
      haystack_session_ids: ['s0', 's1'],
    },
    {
      question_id: 'dated-longmemeval',
      question_type: 'knowledge-update',
      question: 'What is my coffee order now?',
      answer: 'a cortado',
      question_date: '2023/05/30 (Tue) 23:40',
      haystack_sessions: [
        [
          { role: 'user', content: 'My coffee order is an oat flat white.' },
          { role: 'assistant', content: 'Noted, your coffee order is an oat flat white.' },
        ],
        [
          { role: 'user', content: 'My coffee order is now a cortado.' },
          { role: 'assistant', content: 'Noted, your coffee order is now a cortado.' },
        ],
      ],
      haystack_dates: ['2023/05/20 (Sat) 02:21', '2023/05/21 (Sun) 10:05'],
      haystack_session_ids: ['s0', 's1'],
    },
  ];
  /** Every message of a request the stub received, as text. */
  const requestText = (seen: { body: { messages: Array<{ content: unknown }> } }): string =>
    seen.body.messages.map((m) => textOf(m.content)).join('\n');
  it(
    "the question's memory block dates each filed line from its session's date, measured from the question's date",
    async () => {
      await fs.writeFile(path.join(dataDir, 'longmemeval', 'longmemeval_s.json'), JSON.stringify(DATED_CASES));
      await run('--budget', '1600');
      const result = await onlyRun();
      expect(result.cases.map((c: { error?: string }) => c.error)).toEqual([undefined, undefined]);
      expect(stub.chat).toHaveLength(2);
      const [iso, longMemEval] = stub.chat.map(requestText);
      expect(iso).toContain('17 days ago, 2026-04-01');
      expect(iso).toContain('16 days ago, 2026-04-02');
      expect(longMemEval).toContain('10 days ago, 2023-05-20');
      expect(longMemEval).toContain('9 days ago, 2023-05-21');
      // Not the run's clock: a line filed and asked on it reads `just now`.
      for (const sent of [iso, longMemEval]) expect(sent).not.toContain('just now');
      // The dates stay in the text as well.
      expect(iso).toContain('(Today is 2026-04-18.)');
      expect(longMemEval).toContain('(Today is 2023/05/30 (Tue) 23:40.)');
      for (const c of result.cases) {
        expect(c.metadata.driverVersion).toBe('gmi-driver/2');
        expect(c.metadata.turnDates).toEqual({ mode: 'all', datedSessions: 2, undatedSessions: 0, question: 'dated', afterQuestion: 0, undated: false });
      }
    },
    END_TO_END_TIMEOUT_MS,
  );

  it(
    "--turn-dates filed dates the filed lines and asks on the run's clock; --turn-dates off sends no time at all",
    async () => {
      // The run's clock is held at 2026-04-20 12:00 UTC (only Date is faked; timers and I/O run as they do).
      vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
      vi.setSystemTime(new Date(Date.UTC(2026, 3, 20, 12, 0)));
      try {
        await fs.writeFile(path.join(dataDir, 'longmemeval', 'longmemeval_s.json'), JSON.stringify([DATED_CASES[0]]));
        await run('--turn-dates', 'filed');
        const filed = await onlyRun();
        expect(filed.config.turnDates).toBe('filed');
        expect(filed.cases.map((c: { error?: string }) => c.error)).toEqual([undefined]);
        // Filed at their sessions' dates, asked on the run's clock: each age measured from 2026-04-20, beside its
        // session's date.
        const filedSent = requestText(stub.chat[0]!);
        expect(filedSent).toContain('19 days ago, 2026-04-01');
        expect(filedSent).toContain('18 days ago, 2026-04-02');
        expect(filedSent).not.toContain('17 days ago');
        expect(filed.cases[0].metadata.turnDates).toEqual({
          mode: 'filed',
          datedSessions: 2,
          undatedSessions: 0,
          question: 'off',
          afterQuestion: 0,
          undated: false,
        });
        // The mode names the run's file, so no two modes share one.
        expect(await fs.readdir(path.join(resultsDir, 'runs'))).toEqual([expect.stringMatching(/--gmi-turn-dates-filed\.json$/)]);

        await fs.rm(path.join(resultsDir, 'runs'), { recursive: true, force: true });
        await run('--turn-dates', 'off');
        const off = await onlyRun();
        expect(off.cases.map((c: { error?: string }) => c.error)).toEqual([undefined]);
        // Filed and asked on the run's clock: every line just now, on 2026-04-20, and no session's date beside an age.
        expect(stub.chat).toHaveLength(2);
        const offSent = requestText(stub.chat[1]!);
        expect(offSent).toContain('just now, 2026-04-20');
        expect(offSent).not.toMatch(/(ago|in \d+\w*), 2026-04-0[12]/);
        expect(offSent).not.toMatch(/in \d+\w*, 2026-04-20/);
        expect(off.cases[0].metadata.turnDates).toEqual({
          mode: 'off',
          datedSessions: 0,
          undatedSessions: 0,
          question: 'off',
          afterQuestion: 0,
          undated: false,
        });
        expect(await fs.readdir(path.join(resultsDir, 'runs'))).toEqual([expect.stringMatching(/--gmi-turn-dates-off\.json$/)]);
      } finally {
        vi.useRealTimers();
      }
    },
    END_TO_END_TIMEOUT_MS,
  );

  describe("each turn's time, as the driver sends it", () => {
    const SESSION_AT = Date.UTC(2023, 4, 20, 2, 21);
    const SECOND_SESSION_AT = Date.UTC(2023, 4, 21, 10, 0);
    const QUESTION_AT = Date.UTC(2023, 4, 30, 23, 40);
    /** Two sessions in LongMemEval's own date form; the first has a turn with no words, which files nothing. */
    const steps = (dates: { first?: string; second?: string; question?: string } = {}): BenchCase => ({
      id: 'steps',
      type: 'temporal-reasoning',
      question: 'When did I order?',
      expected: 'x',
      ...('question' in dates ? (dates.question === undefined ? {} : { questionDate: dates.question }) : { questionDate: '2023/05/30 (Tue) 23:40' }),
      haystack: [
        {
          sessionId: 'a',
          date: 'first' in dates ? (dates.first ?? '') : '2023/05/20 (Sat) 02:21',
          turns: [
            { role: 'user', content: 'First.' },
            { role: 'assistant', content: 'One.' },
            { role: 'user', content: '   ' },
            { role: 'user', content: 'Second.' },
            { role: 'user', content: 'Third.' },
            { role: 'assistant', content: 'Three.' },
          ],
        },
        { sessionId: 'b', date: 'second' in dates ? (dates.second ?? '') : '2023/05/21 (Sun) 10:00', turns: [{ role: 'user', content: 'Fourth.' }] },
      ],
    });
    /** Runs `c` through a driver agent that answers every turn and records each send's text and options. */
    /** `forwardsAt: 'unset'` leaves the spec's opt-in out, as a driver written before it would. */
    const sendsOf = async (c: BenchCase, turnDates?: 'all' | 'filed' | 'off', forwardsAt: boolean | 'unset' = true) => {
      const sends: Array<{ text: string; options: unknown }> = [];
      const ctx = {
        config: resolveRunConfig({
          reader: 'gpt-4o-mini',
          memoryMode: 'full-cognitive',
          replayMode: 'observe',
          driver: 'gmi',
          ...(turnDates ? { turnDates } : {}),
        } as RunConfig),
        costTracker: new CostTracker(),
        cache: new Cache(path.join(dataDir, 'cache')),
        dataDir,
        scratchDir: tmp,
      } as unknown as BenchContext;
      const run = await runDriverCase(c, ctx, {
        driver: 'gmi',
        driverVersion: 'test',
        embeds: false,
        usesStore: false,
        ...(forwardsAt === 'unset' ? {} : { forwardsAt }),
        build: async () => ({
          session: () => ({
            send: async (text: string, ...options: unknown[]) => {
              sends.push({ text, options: options[0] });
              return { text: 'Noted.', usage: { promptTokens: 0, completionTokens: 0 } };
            },
            clear: () => undefined,
          }),
          close: async () => undefined,
        }),
      });
      return { sends, turnDates: run.metadata?.turnDates };
    };

    it("sends the k-th filed user turn of a session at the session's time plus k times 10 seconds, and the question at its date", async () => {
      const { sends, turnDates } = await sendsOf(steps());
      expect(sends).toEqual([
        // The texts carry their dates as before.
        { text: '(Conversation of 2023/05/20 (Sat) 02:21)\nFirst.', options: { at: SESSION_AT } },
        { text: 'Second.', options: { at: SESSION_AT + 10_000 } },
        { text: 'Third.', options: { at: SESSION_AT + 20_000 } },
        { text: '(Conversation of 2023/05/21 (Sun) 10:00)\nFourth.', options: { at: SECOND_SESSION_AT } },
        { text: '(Today is 2023/05/30 (Tue) 23:40.)\nWhen did I order?', options: { at: QUESTION_AT } },
      ]);
      expect(turnDates).toEqual({ mode: 'all', datedSessions: 2, undatedSessions: 0, question: 'dated', afterQuestion: 0, undated: false });
    });

    it('files a session whose date does not parse with no time, and marks the case undated', async () => {
      const { sends, turnDates } = await sendsOf(steps({ second: 'sometime in May' }));
      expect(sends.map((s) => s.options)).toEqual([
        { at: SESSION_AT },
        { at: SESSION_AT + 10_000 },
        { at: SESSION_AT + 20_000 },
        undefined,
        { at: QUESTION_AT },
      ]);
      expect(turnDates).toEqual({ mode: 'all', datedSessions: 1, undatedSessions: 1, question: 'dated', afterQuestion: 0, undated: true });
      const blank = await sendsOf(steps({ first: '' }));
      expect(blank.sends.map((s) => s.options)).toEqual([undefined, undefined, undefined, { at: SECOND_SESSION_AT }, { at: QUESTION_AT }]);
      expect(blank.turnDates).toEqual({ mode: 'all', datedSessions: 1, undatedSessions: 1, question: 'dated', afterQuestion: 0, undated: true });
    });

    it('asks a question whose date does not parse with no time, and marks the case undated', async () => {
      for (const question of [undefined, '', 'the day after']) {
        const { sends, turnDates } = await sendsOf(steps({ question }));
        expect(sends.at(-1)!.options).toBeUndefined();
        expect(sends.slice(0, -1).every((s) => s.options !== undefined)).toBe(true);
        expect(turnDates).toEqual({ mode: 'all', datedSessions: 2, undatedSessions: 0, question: 'undated', afterQuestion: 0, undated: true });
      }
    });

    it('--turn-dates filed dates the filed turns and asks the question with no time', async () => {
      const { sends, turnDates } = await sendsOf(steps(), 'filed');
      expect(sends.map((s) => s.options)).toEqual([
        { at: SESSION_AT },
        { at: SESSION_AT + 10_000 },
        { at: SESSION_AT + 20_000 },
        { at: SECOND_SESSION_AT },
        undefined,
      ]);
      expect(sends.at(-1)!.text).toBe('(Today is 2023/05/30 (Tue) 23:40.)\nWhen did I order?');
      expect(turnDates).toEqual({ mode: 'filed', datedSessions: 2, undatedSessions: 0, question: 'off', afterQuestion: 0, undated: false });
      // An unparseable session still marks the case under filed; the question's date is not read.
      expect((await sendsOf(steps({ second: 'sometime in May', question: undefined }), 'filed')).turnDates).toEqual({
        mode: 'filed',
        datedSessions: 1,
        undatedSessions: 1,
        question: 'off',
        afterQuestion: 0,
        undated: true,
      });
    });

    it("counts the filed turns that lie after the question's time, and marks the case undated", async () => {
      // 02:21 to 02:21:20, then a question at 02:21:10: the third turn lies after it.
      const c = steps({ question: '2023-05-20T02:21:10Z' });
      const { sends, turnDates } = await sendsOf(c);
      expect(sends.map((s) => s.options)).toEqual([
        { at: SESSION_AT },
        { at: SESSION_AT + 10_000 },
        { at: SESSION_AT + 20_000 },
        { at: SECOND_SESSION_AT },
        { at: SESSION_AT + 10_000 },
      ]);
      // The second session (2023-05-21) lies after the question too.
      expect(turnDates).toEqual({ mode: 'all', datedSessions: 2, undatedSessions: 0, question: 'dated', afterQuestion: 2, undated: true });
    });

    it('sends a session or a question more than a day after the wall clock with no time, and marks the case undated', async () => {
      const ahead = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
      const { sends, turnDates } = await sendsOf(steps({ second: ahead, question: ahead }));
      expect(sends.map((s) => s.options)).toEqual([{ at: SESSION_AT }, { at: SESSION_AT + 10_000 }, { at: SESSION_AT + 20_000 }, undefined, undefined]);
      expect(turnDates).toEqual({ mode: 'all', datedSessions: 1, undatedSessions: 1, question: 'undated', afterQuestion: 0, undated: true });
    });

    it('--turn-dates filed marks a question whose date does not parse, and still sends it with no time', async () => {
      const { sends, turnDates } = await sendsOf(steps({ question: undefined }), 'filed');
      expect(sends.at(-1)!.options).toBeUndefined();
      expect(turnDates).toEqual({ mode: 'filed', datedSessions: 2, undatedSessions: 0, question: 'off', afterQuestion: 0, undated: true });
    });

    it('a driver whose agent has not said it forwards a turn\'s time keeps sending none, and a dated mode named for it is refused', async () => {
      const { sends, turnDates } = await sendsOf(steps(), undefined, 'unset');
      expect(sends.map((s) => s.options)).toEqual([undefined, undefined, undefined, undefined, undefined]);
      expect(turnDates).toEqual({ mode: 'off', datedSessions: 0, undatedSessions: 0, question: 'off', afterQuestion: 0, undated: false });
      for (const mode of ['all', 'filed'] as const) {
        await expect(sendsOf(steps(), mode, 'unset')).rejects.toThrow(/forwardsAt/);
        await expect(sendsOf(steps(), mode, false)).rejects.toThrow(/forwardsAt/);
      }
      expect((await sendsOf(steps(), 'off', false)).turnDates).toEqual(expect.objectContaining({ mode: 'off' }));
    });

    it('--turn-dates off sends every turn as before, with no time', async () => {
      const { sends, turnDates } = await sendsOf(steps({ second: 'sometime in May' }), 'off');
      expect(sends.map((s) => s.options)).toEqual([undefined, undefined, undefined, undefined, undefined]);
      expect(sends.map((s) => s.text)).toEqual([
        '(Conversation of 2023/05/20 (Sat) 02:21)\nFirst.',
        'Second.',
        'Third.',
        '(Conversation of sometime in May)\nFourth.',
        '(Today is 2023/05/30 (Tue) 23:40.)\nWhen did I order?',
      ]);
      expect(turnDates).toEqual({ mode: 'off', datedSessions: 0, undatedSessions: 0, question: 'off', afterQuestion: 0, undated: false });
    });
  });
});

describe('the driver in the case-run cache key', () => {
  const key = { benchmarkId: 'longmemeval-s', benchmarkVersion: '1.0.0', caseId: 'c1', judgeModel: 'gpt-4o', judgeRubricVersion: '1' };
  const base = { reader: 'gpt-4o-mini', memoryMode: 'full-cognitive', replayMode: 'observe' } as RunConfig;
  const parts = (cfg: RunConfig) => computeCaseRunKeyParts(cfg as Parameters<typeof computeCaseRunKeyParts>[0], key);

  it('leaves the bench path key unchanged', () => {
    expect(parts(base).runKeyParts.some((p) => String(p).startsWith('driver:'))).toBe(false);
  });

  it('partitions by driver and by recall settings, in both keys', () => {
    const a = parts({ ...base, driver: 'gmi', gmiRecall: { budgetTokens: 600 } } as RunConfig);
    const b = parts({ ...base, driver: 'gmi', gmiRecall: { budgetTokens: 1600 } } as RunConfig);
    for (const p of [a.runKeyParts, a.resultKeyParts]) {
      expect(p.some((x) => String(x).startsWith('driver:gmi:gmi-driver/2:'))).toBe(true);
    }
    expect(a.runKeyParts).not.toEqual(b.runKeyParts);
    expect(a.resultKeyParts).not.toEqual(b.resultKeyParts);
  });

  it('partitions by the recall mode, the reranker and its revision, in both keys', () => {
    const local = (revision: string) => ({ kind: 'local' as const, model: LOCAL_MODEL, revision });
    const keys = [
      parts({ ...base, driver: 'gmi' } as RunConfig),
      parts({ ...base, driver: 'gmi', gmiRecall: { retrieval: 'dense' } } as RunConfig),
      parts({ ...base, driver: 'gmi', gmiRecall: { retrieval: 'hybrid' } } as RunConfig),
      parts({ ...base, driver: 'gmi', gmiRecall: { rerank: 'none' } } as RunConfig),
      parts({ ...base, driver: 'gmi', gmiRecall: { rerank: local(LOCAL_REVISION) } } as RunConfig),
      parts({ ...base, driver: 'gmi', gmiRecall: { rerank: local('b'.repeat(40)) } } as RunConfig),
      parts({ ...base, driver: 'gmi', gmiRecall: { rerank: { ...local(LOCAL_REVISION), maxCandidates: 20 } } } as RunConfig),
      parts({ ...base, driver: 'gmi', gmiRecall: { rerank: { ...local(LOCAL_REVISION), maxCandidates: 60 } } } as RunConfig),
      parts({ ...base, driver: 'gmi', gmiRecall: { rerank: { ...local(LOCAL_REVISION), timeoutMs: 10000 } } } as RunConfig),
    ];
    for (const which of ['runKeyParts', 'resultKeyParts'] as const) {
      expect(new Set(keys.map((k) => JSON.stringify(k[which]))).size).toBe(keys.length);
    }

    // Reordered plain objects and prototype getter-backed limits canonicalize identically on --driver gmi.
    const canonical = parts({
      ...base,
      driver: 'gmi',
      gmiRecall: { rerank: { kind: 'local', model: LOCAL_MODEL, revision: LOCAL_REVISION, maxCandidates: 60, timeoutMs: 10000 } },
    } as RunConfig);
    const reordered = parts({
      ...base,
      driver: 'gmi',
      gmiRecall: { rerank: { timeoutMs: 10000, revision: LOCAL_REVISION, maxCandidates: 60, model: LOCAL_MODEL, kind: 'local' } },
    } as RunConfig);
    expect(reordered).toEqual(canonical);

    class GetterRerank {
      readonly kind = 'local' as const;
      readonly model = LOCAL_MODEL;
      readonly revision = LOCAL_REVISION;
      constructor(private readonly cap: number, private readonly ms: number) {}
      get maxCandidates(): number {
        return this.cap;
      }
      get timeoutMs(): number {
        return this.ms;
      }
    }
    const getter60 = parts({
      ...base,
      driver: 'gmi',
      gmiRecall: { rerank: new GetterRerank(60, 10000) },
    } as RunConfig);
    const getter20 = parts({
      ...base,
      driver: 'gmi',
      gmiRecall: { rerank: new GetterRerank(20, 10000) },
    } as RunConfig);
    expect(getter60).toEqual(canonical);
    expect(getter20.runKeyParts).not.toEqual(getter60.runKeyParts);
    expect(getter20.resultKeyParts).not.toEqual(getter60.resultKeyParts);
  });

  // A turn's time changes what the agent's memory block says, so an answer given under one mode never serves another,
  // and no answer cached by a driver that sent no time serves a dated run.
  it('partitions by --turn-dates and by the driver version that sends a turn its time, in both keys', () => {
    const keys = [
      parts({ ...base, driver: 'gmi' } as RunConfig),
      parts({ ...base, driver: 'gmi', turnDates: 'filed' } as RunConfig),
      parts({ ...base, driver: 'gmi', turnDates: 'off' } as RunConfig),
      parts({ ...base, driver: 'agent', agentMemory: 'on' } as RunConfig),
      parts({ ...base, driver: 'agent', agentMemory: 'on', turnDates: 'off' } as RunConfig),
    ];
    for (const which of ['runKeyParts', 'resultKeyParts'] as const) {
      expect(new Set(keys.map((k) => JSON.stringify(k[which]))).size).toBe(keys.length);
    }
    // Unset is all: the same keys as naming it.
    expect(parts({ ...base, driver: 'gmi', turnDates: 'all' } as RunConfig)).toEqual(keys[0]);
    expect(keys[3]!.runKeyParts.some((x) => String(x).startsWith('driver:agent:agent-driver/2:'))).toBe(true);
  });

  it('names a mode other than all in the driver label', () => {
    expect(driverLabel({ driver: 'gmi' })).toBe('gmi');
    expect(driverLabel({ driver: 'gmi', turnDates: 'all' } as Parameters<typeof driverLabel>[0])).toBe('gmi');
    expect(driverLabel({ driver: 'gmi', turnDates: 'filed' } as Parameters<typeof driverLabel>[0])).toBe('gmi-turn-dates-filed');
    expect(driverLabel({ driver: 'gmi', agentMemory: 'default', turnDates: 'off' } as Parameters<typeof driverLabel>[0])).toBe(
      'gmi-default-turn-dates-off',
    );
    expect(driverLabel({ driver: 'agent', agentMemory: 'on', turnDates: 'off' } as Parameters<typeof driverLabel>[0])).toBe(
      'agent-on-turn-dates-off',
    );
    expect(driverLabel({ driver: 'agent', agentMemory: 'on' })).toBe('agent-on');

    // Existing --driver gmi labels stay unchanged without maxCandidates/timeoutMs, and separate cleanly when either is set.
    expect(
      driverLabel({ driver: 'gmi', gmiRecall: { rerank: { kind: 'local', model: LOCAL_MODEL, revision: LOCAL_REVISION } } }),
    ).toBe('gmi');
    expect(driverLabel({ driver: 'gmi', gmiRecall: { rerank: 'none' } })).toBe('gmi');
    const gmiC20 = driverLabel({
      driver: 'gmi',
      gmiRecall: { rerank: { kind: 'local', model: LOCAL_MODEL, revision: LOCAL_REVISION, maxCandidates: 20 } },
    });
    const gmiC60 = driverLabel({
      driver: 'gmi',
      gmiRecall: { rerank: { kind: 'local', model: LOCAL_MODEL, revision: LOCAL_REVISION, maxCandidates: 60 } },
    });
    const gmiT10k = driverLabel({
      driver: 'gmi',
      gmiRecall: { rerank: { kind: 'local', model: LOCAL_MODEL, revision: LOCAL_REVISION, timeoutMs: 10000 } },
    });
    const gmiBoth = driverLabel({
      driver: 'gmi',
      gmiRecall: { rerank: { kind: 'local', model: LOCAL_MODEL, revision: LOCAL_REVISION, maxCandidates: 60, timeoutMs: 10000 } },
    });
    expect(gmiC20).toMatch(/^gmi-rerank-local-/);
    expect(new Set(['gmi', gmiC20, gmiC60, gmiT10k, gmiBoth]).size).toBe(5);
  });

  // The agent answers every driver case, so an answer cached under one release of the library never serves another.
  it('carries the installed agentos version, in both keys', () => {
    const a = parts({ ...base, driver: 'gmi' } as RunConfig);
    for (const p of [a.runKeyParts, a.resultKeyParts]) {
      expect(p.some((x) => String(x).startsWith('driver:gmi:') && String(x).includes(`:agentos@${AGENTOS_VERSION}:`))).toBe(true);
    }
  });

  // A dry run answers from a stub on this machine; its cached answers must never stand in for a live run's.
  it('partitions by the upstream, so a stub run never answers for a live one', () => {
    const stubRun = parts({ ...base, driver: 'gmi', gmiUpstream: 'http://127.0.0.1:4010/v1' } as RunConfig);
    const liveRun = parts({ ...base, driver: 'gmi', gmiUpstream: 'https://api.openai.com/v1' } as RunConfig);
    expect(stubRun.runKeyParts).not.toEqual(liveRun.runKeyParts);
    expect(stubRun.resultKeyParts).not.toEqual(liveRun.resultKeyParts);
  });

  // Two stubs on one machine are told apart by their ports: one stub's answers never serve a run against the other.
  it('partitions two stubs on one host by port', () => {
    const first = parts({ ...base, driver: 'gmi', gmiUpstream: 'http://127.0.0.1:4010/v1' } as RunConfig);
    const second = parts({ ...base, driver: 'gmi', gmiUpstream: 'http://127.0.0.1:4020/v1' } as RunConfig);
    expect(first.runKeyParts).not.toEqual(second.runKeyParts);
    expect(first.resultKeyParts).not.toEqual(second.resultKeyParts);
  });

  // A run built without the CLI names no upstream: the key reads it where the driver will, from the environment.
  it('reads the upstream from the environment when the run names none', () => {
    const saved = process.env.OPENAI_BASE_URL;
    try {
      process.env.OPENAI_BASE_URL = 'http://127.0.0.1:4010/v1/';
      const stubRun = resolveRunConfig({ ...base, driver: 'gmi' } as RunConfig);
      process.env.OPENAI_BASE_URL = 'http://127.0.0.1:4020/v1';
      const otherStubRun = resolveRunConfig({ ...base, driver: 'gmi' } as RunConfig);
      delete process.env.OPENAI_BASE_URL;
      const liveRun = resolveRunConfig({ ...base, driver: 'gmi' } as RunConfig);
      expect(stubRun.gmiUpstream).toBe('http://127.0.0.1:4010/v1');
      expect(otherStubRun.gmiUpstream).toBe('http://127.0.0.1:4020/v1');
      expect(liveRun.gmiUpstream).toBe('https://api.openai.com/v1');
      expect(computeCaseRunKeyParts(stubRun, key).runKeyParts).not.toEqual(computeCaseRunKeyParts(liveRun, key).runKeyParts);
      expect(computeCaseRunKeyParts(stubRun, key).runKeyParts).not.toEqual(computeCaseRunKeyParts(otherStubRun, key).runKeyParts);
      // An upstream the run names stands, and a run on the bench's own path gets none.
      expect(resolveRunConfig({ ...base, driver: 'gmi', gmiUpstream: 'http://localhost:4010/v1' } as RunConfig).gmiUpstream).toBe(
        'http://localhost:4010/v1',
      );
      expect(resolveRunConfig(base).gmiUpstream).toBeUndefined();
    } finally {
      if (saved === undefined) delete process.env.OPENAI_BASE_URL;
      else process.env.OPENAI_BASE_URL = saved;
    }
  });
});
