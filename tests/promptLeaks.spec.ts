/**
 * @file promptLeaks.spec.ts
 * @description No string this repository can send to a model may quote a LongMemEval or LoCoMo test case.
 *
 * A worked example taken from a test question hands the model part of the answer, so a score measured with it says
 * little about memory. `tests/readerPromptClean.spec.ts` blocks eight phrases that were once in the reader prompt;
 * this file checks every string against the datasets themselves, so a new one is caught too.
 *
 * CI downloads both datasets by commit and checks their hashes (see `.github/workflows/ci.yml`). Without them the
 * comparison is skipped on a developer's machine and fails in CI.
 *
 * @module agentos-bench/tests/promptLeaks.spec
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { findLeaks, promptTexts, type PromptText, type TestCase } from './helpers/promptLeaks.js';

const ROOT = path.join(__dirname, '..');
const LONGMEMEVAL = path.join(ROOT, 'data', 'prompt-leak', 'longmemeval_oracle.json');
const LOCOMO = path.join(ROOT, 'data', 'prompt-leak', 'locomo10.json');
const haveDatasets = existsSync(LONGMEMEVAL) && existsSync(LOCOMO);

/**
 * Matches we have looked at and kept. Each entry names the file, the matched words and why it stays; a match in any
 * other file, or of any other words, still fails.
 */
const REVIEWED: ReadonlyArray<{ file: string; words: string; why: string }> = [
  { file: 'src/cli.ts', words: 'per session', why: "the value 'per-session' of the --om-mode option, in its help text" },
  {
    file: 'src/observational-memory/prompts.ts',
    words: 'pet friendly',
    why: "Mastra's own Observational Memory prompt, ported word for word; one LoCoMo answer happens to use the phrase",
  },
  {
    file: 'src/observational-memory/prompts.ts',
    words: 'mystery novels',
    why: "Mastra's own Observational Memory prompt, ported word for word; one LoCoMo answer happens to use the phrase",
  },
];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules' || name === 'dist') return [];
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.(ts|mjs)$/.test(name) ? [full] : [];
  });
}

function repositoryStrings(): PromptText[] {
  return ['src', 'vendors'].flatMap((dir) =>
    sourceFiles(path.join(ROOT, dir)).flatMap((file) =>
      promptTexts(path.relative(ROOT, file).split(path.sep).join('/'), readFileSync(file, 'utf8')),
    ),
  );
}

interface LongMemEvalCase {
  question_id: string;
  question: string;
  answer: unknown;
  haystack_sessions: Array<Array<{ role: string; content: string; has_answer?: boolean }>>;
}

/** A question, its answer, what the user said and the turns marked as evidence. */
function longMemEvalCases(): TestCase[] {
  const cases = JSON.parse(readFileSync(LONGMEMEVAL, 'utf8')) as LongMemEvalCase[];
  return cases.map((testCase) => ({
    id: testCase.question_id,
    texts: [
      testCase.question,
      String(testCase.answer),
      ...testCase.haystack_sessions
        .flat()
        .filter((turn) => turn.role === 'user' || turn.has_answer === true)
        .map((turn) => turn.content),
    ],
  }));
}

interface LocomoConversation {
  sample_id: string;
  qa: Array<{ question: string; answer?: unknown; adversarial_answer?: unknown }>;
  conversation: Record<string, unknown>;
}

/** One case per conversation: its questions, answers and every turn. */
function locomoCases(): TestCase[] {
  const conversations = JSON.parse(readFileSync(LOCOMO, 'utf8')) as LocomoConversation[];
  return conversations.map((conversation) => ({
    id: conversation.sample_id,
    texts: [
      ...conversation.qa.flatMap((qa) => [qa.question, String(qa.answer ?? qa.adversarial_answer ?? '')]),
      ...Object.values(conversation.conversation)
        .filter((value): value is Array<{ text?: string }> => Array.isArray(value))
        .flat()
        .map((turn) => String(turn.text ?? '')),
    ],
  }));
}

describe('the leak check itself', () => {
  const cases: TestCase[] = [
    { id: 'a', texts: ['Which telescope did I buy for the trip to Lake Vennor?', 'a brass refractor'] },
    { id: 'b', texts: ['How long is my commute now?', 'about forty minutes'] },
    { id: 'c', texts: ['How long is the drive to work?', 'about forty minutes'] },
    { id: 'd', texts: ['How long does the ferry take?', 'about forty minutes'] },
    { id: 'e', texts: ['How long was the flight?', 'about forty minutes'] },
  ];

  it('finds a quoted example that one test case contains', () => {
    const prompt: PromptText = {
      file: 'prompt.ts',
      line: 7,
      text: 'Keep named items exactly as the user wrote them (e.g. "brass refractor", "red kettle").',
    };
    expect(findLeaks([prompt], cases)).toEqual([{ file: 'prompt.ts', line: 7, words: 'brass refractor', cases: ['a'] }]);
  });

  it('finds six words in a row copied from a test question', () => {
    const prompt: PromptText = {
      file: 'prompt.ts',
      line: 9,
      text: 'For example, if asked which telescope did I buy for the trip, name the telescope.',
    };
    expect(findLeaks([prompt], cases).map((leak) => leak.cases)).toContainEqual(['a']);
  });

  it('passes wording that many test cases share', () => {
    const prompt: PromptText = {
      file: 'prompt.ts',
      line: 11,
      text: 'Give durations the way the user did (e.g. "about forty minutes") and never round them.',
    };
    expect(findLeaks([prompt], cases)).toEqual([]);
  });

  it('finds an example given in brackets without quotation marks', () => {
    const prompt: PromptText = {
      file: 'prompt.ts',
      line: 13,
      text: 'Preserve literal tokens: names (Alice, brass refractor), amounts ($40, 5kg), and dates.',
    };
    expect(findLeaks([prompt], cases)).toEqual([{ file: 'prompt.ts', line: 13, words: 'brass refractor', cases: ['a'] }]);
  });

  it('finds a quoted example in a string of fewer than six words', () => {
    const strings = promptTexts('short.ts', `const hint = 'Use "brass refractor".';`);
    expect(findLeaks(strings, cases)).toEqual([{ file: 'short.ts', line: 1, words: 'brass refractor', cases: ['a'] }]);
  });

  it('reads strings and template text, and leaves comments out', () => {
    const source = [
      '// a comment about the brass refractor is not a prompt and must be ignored here',
      "const a = 'one two three four five six seven';",
      'const b = `eight nine ten eleven twelve thirteen ${a} and nothing more to say after it`;',
    ].join('\n');
    const texts = promptTexts('x.ts', source).map((found) => `${found.line}:${found.text.trim()}`);
    expect(texts).toEqual([
      '2:one two three four five six seven',
      '3:eight nine ten eleven twelve thirteen',
      '3:and nothing more to say after it',
    ]);
  });
});

describe('no string in src or vendors quotes a benchmark test case', () => {
  it('has both datasets in CI', () => {
    if (process.env.CI) {
      expect(haveDatasets, `missing ${LONGMEMEVAL} or ${LOCOMO}: the CI step that downloads them did not run`).toBe(true);
    }
  });

  it.skipIf(!haveDatasets)(
    'LongMemEval and LoCoMo',
    () => {
      const strings = repositoryStrings();
      expect(strings.length).toBeGreaterThan(500);
      const leaks = [
        ...findLeaks(strings, longMemEvalCases()).map((leak) => ({ dataset: 'LongMemEval', ...leak })),
        ...findLeaks(strings, locomoCases()).map((leak) => ({ dataset: 'LoCoMo', ...leak })),
      ].filter((leak) => !REVIEWED.some((safe) => safe.file === leak.file && safe.words === leak.words));
      expect(
        leaks,
        'Each entry is text that a test case also contains. Replace it with an invented example, or add it to REVIEWED with the reason it stays.',
      ).toEqual([]);
    },
    120_000,
  );
});
