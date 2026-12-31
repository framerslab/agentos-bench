/**
 * @file promptLeaks.ts
 * @description Finds a benchmark's own test cases quoted in the text this repository can send to a model.
 *
 * A prompt that quotes a test question, its answer or its evidence hands the model part of the answer before any
 * memory is searched. Two rules find one:
 *   1. {@link RUN_LENGTH} words in a row that at most {@link MAX_CASES_PER_RUN} test cases contain.
 *   2. An example of two to eight words, in quotation marks or as an item in brackets, such as "turbinado sugar"
 *      or `(Alice, Wells Fargo)`, that at most {@link MAX_CASES_PER_EXAMPLE} test cases contain.
 * Wording that more cases share is ordinary English, so it passes.
 *
 * @module agentos-bench/tests/helpers/promptLeaks
 */

import ts from 'typescript';

export const RUN_LENGTH = 6;
export const MAX_CASES_PER_RUN = 2;
export const MAX_CASES_PER_EXAMPLE = 3;

/** One string from the source code, with the line it starts on. */
export interface PromptText {
  file: string;
  line: number;
  text: string;
}

/** One test case: its question, its answer and the conversation that holds the evidence. */
export interface TestCase {
  id: string;
  texts: string[];
}

export interface Leak {
  file: string;
  line: number;
  words: string;
  cases: string[];
}

const COMMON_WORDS = new Set(
  (
    'a about ago am an and any are as at be been best but by can could current currently day days did do does don\'t ' +
    'few for from get got had has have how i i\'m i\'ve if in is it its just know last like long many me month months ' +
    'more most much my new next no not of on one or our please should so some start started tell than that the their ' +
    'them then there these they this time to today two up us use used was way we week weeks were what what\'s when ' +
    'where which while who will with would year years yes you you\'re your'
  ).split(' '),
);

/** Lower-case words, with curly apostrophes read as straight ones. */
export function wordsOf(text: string): string[] {
  return text.toLowerCase().replace(/[‘’]/g, "'").match(/[a-z0-9$]+(?:'[a-z]+)?/g) ?? [];
}

/**
 * Every string in a source file that has at least {@link RUN_LENGTH} words or holds a quoted example. Comments are not
 * strings, so they are left out.
 */
export function promptTexts(file: string, source: string): PromptText[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const found: PromptText[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) {
      if (wordsOf(node.text).length >= RUN_LENGTH || quotedExamples(node.text).length > 0) {
        const line = tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;
        found.push({ file, line, text: node.text });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}

/** The phrases of two to eight words that a prompt puts in quotation marks. */
export function quotedExamples(text: string): string[][] {
  const quoted = text.matchAll(/(?<![a-z0-9])["'“‘]([^"“”\n]{3,90}?)["'”’](?![a-z0-9])/gi);
  return [...quoted].map((match) => wordsOf(match[1])).filter((words) => words.length >= 2 && words.length <= 8);
}

/**
 * Example items given in brackets without quotation marks, such as `names (Alice, Wells Fargo)`. Only items of two
 * to eight words count; a single word is too common to say anything.
 */
export function bracketedExamples(text: string): string[][] {
  const groups = text.matchAll(/\(([^()\n]{3,200})\)/g);
  return [...groups]
    .flatMap((group) => group[1].split(/[,;]|\s(?:or|and)\s/))
    .map((item) => wordsOf(item.replace(/^\s*(?:e\.g\.|i\.e\.|such as|for example|like)[,:]?\s*/i, '')))
    .filter((words) => words.length >= 2 && words.length <= 8);
}

/** The places where `prompts` quote one of `cases`, one entry for each quoted run of words. */
export function findLeaks(prompts: readonly PromptText[], cases: readonly TestCase[]): Leak[] {
  interface Pattern {
    words: string[];
    limit: number;
    places: PromptText[];
    cases: Set<string>;
  }
  const runs = new Map<string, Pattern>();
  const runStarts = new Set<string>();
  const examples = new Map<string, Map<string, Pattern>>();
  const note = (patterns: Map<string, Pattern>, words: string[], limit: number, place: PromptText): void => {
    const key = words.join(' ');
    const pattern = patterns.get(key) ?? { words, limit, places: [], cases: new Set<string>() };
    if (!pattern.places.includes(place)) pattern.places.push(place);
    patterns.set(key, pattern);
  };
  // Numbers alone ("1 10", "3 days") turn up in many unrelated cases, so only words with a letter count.
  const rareWords = (words: string[]): number =>
    words.filter((word) => /[a-z]/.test(word) && !COMMON_WORDS.has(word)).length;

  for (const prompt of prompts) {
    for (const words of [...quotedExamples(prompt.text), ...bracketedExamples(prompt.text)]) {
      if (rareWords(words) < 2) continue;
      const start = `${words[0]} ${words[1]}`;
      const group = examples.get(start) ?? new Map<string, Pattern>();
      note(group, words, MAX_CASES_PER_EXAMPLE, prompt);
      examples.set(start, group);
    }
    const all = wordsOf(prompt.text);
    for (let at = 0; at + RUN_LENGTH <= all.length; at += 1) {
      const run = all.slice(at, at + RUN_LENGTH);
      if (rareWords(run) < 2) continue;
      note(runs, run, MAX_CASES_PER_RUN, prompt);
      runStarts.add(`${run[0]} ${run[1]}`);
    }
  }

  for (const testCase of cases) {
    for (const text of testCase.texts) {
      const words = wordsOf(text);
      for (let at = 0; at + 1 < words.length; at += 1) {
        const start = `${words[at]} ${words[at + 1]}`;
        if (runStarts.has(start)) runs.get(words.slice(at, at + RUN_LENGTH).join(' '))?.cases.add(testCase.id);
        for (const pattern of examples.get(start)?.values() ?? []) {
          if (pattern.words.every((word, offset) => words[at + offset] === word)) pattern.cases.add(testCase.id);
        }
      }
    }
  }

  const found = [...runs.values(), ...[...examples.values()].flatMap((group) => [...group.values()])];
  return found
    .filter((pattern) => pattern.cases.size > 0 && pattern.cases.size <= pattern.limit)
    .flatMap((pattern) =>
      pattern.places.map(({ file, line }) => ({ file, line, words: pattern.words.join(' '), cases: [...pattern.cases] })),
    );
}
