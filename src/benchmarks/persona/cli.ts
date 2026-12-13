/**
 * @file cli.ts
 * @description The `persona` command group: `persona check` validates a pack, `persona run` runs its conversations on
 * one arm and writes the run file, `persona emit` builds the blind judge items from the arms' run files, `persona judge`
 * grades them on one seat, and `persona report` joins the sealed key with the seats' answers. Every refusal names its
 * flag and sends nothing; it exits with code 2. `persona run` also exits 2 when a conversation met a setup fault, and
 * then its run file holds every attempt booked; once it has sent anything it always writes the run file (or, when the
 * name cannot be taken, keeps it in a side file and exits 1; a write that fails exits 1 too), so a `persona run` that
 * exits 2 with no run file sent nothing.
 */
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Command } from 'commander';
import { CostTracker, hasModelPrice } from '../../core/CostTracker.js';
import { SetupFaultError } from '../../core/setupFault.js';
import { gmiUpstreamBaseUrl, gmiUpstreamProblem } from '../../drivers/upstream.js';
import { checkPack, packSha256, personaPackSchema, type PersonaPack } from './pack.js';
import { addFirstPass, parsePersonaArm, personaRunFileName, personaRunHeader, runPersona, runPreflight, type PersonaArm, type PersonaRunFile, type PersonaRunRequest } from './run.js';
import { AA_ARM, emitItems, emittedFiles, emittedSetSha256, maskingSchema, rubricsSchema, type AnswerSchema, type EmittedItem, type RubricId, type SealedFile } from './judging.js';
import { judgeItems, seatCaller, seatEndpoint, type JudgeRun } from './seat.js';
import { armRecordsOf, buildReport, completedCohort, dryRunProblem, reportMarkdown, runFileCapProblem, type ArmRecords } from './report.js';
import { createHash, randomUUID } from 'node:crypto';

/** A flag's value as a whole number of 1 or more, written in digits alone. */
function positiveInteger(flag: string): (value: string) => number {
  return (value: string): number => {
    const n = /^[1-9]\d*$/.test(value) ? Number(value) : Number.NaN;
    if (!Number.isSafeInteger(n)) throw new Error(`${flag} must be a positive integer (>= 1), got '${value}'`);
    return n;
  };
}

/** A money limit above 0, in USD. */
function positiveUsd(flag: string): (value: string) => number {
  return (value: string): number => {
    const n = /^\d+(\.\d+)?$/.test(value) ? Number(value) : Number.NaN;
    if (!(n > 0)) throw new Error(`${flag} must be an amount above 0 in USD, got '${value}'`);
    return n;
  };
}

/** The pack file a pack folder holds. */
export const PACK_FILE = 'pack.json';

/** Reads `<dir>/pack.json`: its bytes, the parsed JSON, or why it could not. */
export async function readPack(dir: string): Promise<{ bytes: Buffer; raw: unknown } | { error: string }> {
  const file = path.join(dir, PACK_FILE);
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(file);
  } catch {
    return { error: `--pack ${dir}: no ${PACK_FILE} there` };
  }
  try {
    return { bytes, raw: JSON.parse(bytes.toString('utf8')) as unknown };
  } catch (error) {
    return { error: `--pack ${dir}: ${PACK_FILE} is not JSON (${error instanceof Error ? error.message : String(error)})` };
  }
}

const refuse = (message: string): void => {
  console.error(`[persona] ${message}`);
  process.exitCode = 2;
};

/** Reads and parses a JSON file, or why it could not be. */
async function readJson(file: string, flag: string): Promise<{ bytes: Buffer; value: unknown } | { error: string }> {
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(file);
  } catch {
    return { error: `${flag} ${file}: cannot be read` };
  }
  try {
    return { bytes, value: JSON.parse(bytes.toString('utf8')) as unknown };
  } catch (error) {
    return { error: `${flag} ${file}: not JSON (${error instanceof Error ? error.message : String(error)})` };
  }
}

/** A seat's answers file: `answers-<provider>-<model>-<first 12 hex of the emitted set's digest>.json`. */
export const answersFileName = (provider: string, model: string, setSha256: string): string =>
  `answers-${provider}-${model.replace(/[^A-Za-z0-9._-]/g, '_')}-${setSha256.slice(0, 12)}.json`;

/** Makes `dir` a folder if it is none yet; why it cannot be one (a file in its place), or null. */
export async function outputFolderProblem(dir: string): Promise<string | null> {
  try {
    await fs.mkdir(dir, { recursive: true });
    if ((await fs.stat(dir)).isDirectory()) return null;
  } catch (error) {
    return `--out ${dir}: cannot be made a folder (${(error as { code?: unknown }).code ?? (error instanceof Error ? error.message : String(error))})`;
  }
  return `--out ${dir}: not a folder`;
}

/**
 * Publishes a run file once. The transcript goes to a side file first, so a first pass that fails or hangs never costs
 * it; the file with its first pass (or, when that fails, the transcript alone) is then linked to its name, so the name
 * holds the whole file or nothing and never replaces another's. When the name is taken, the run stays in its side file.
 */
export async function publishRunFile(
  out: string,
  file: PersonaRunFile,
  pack: PersonaPack,
): Promise<{ published: true; firstPassError?: string } | { published: false; kept: string; why: string }> {
  const tag = `${process.pid}-${randomUUID().slice(0, 8)}`;
  const partial = `${out}.partial-${tag}`;
  const complete = `${out}.complete-${tag}`;
  await fs.writeFile(partial, `${JSON.stringify(file, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  let source = partial;
  let firstPassError: string | undefined;
  try {
    const withFirstPass = addFirstPass(structuredClone(file), pack);
    await fs.writeFile(complete, `${JSON.stringify(withFirstPass, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    source = complete;
  } catch (error) {
    firstPassError = error instanceof Error ? error.message : String(error);
  }
  try {
    await fs.link(source, out);
  } catch (error) {
    // Never a replace: a name that is taken, or a file system with no hard links, leaves the run in its side file.
    const code = (error as { code?: unknown }).code;
    return { published: false, kept: source, why: code === 'EEXIST' ? 'exists' : String(code ?? (error instanceof Error ? error.message : error)) };
  }
  await Promise.all([fs.rm(partial, { force: true }), fs.rm(complete, { force: true })]);
  return { published: true, ...(firstPassError !== undefined ? { firstPassError } : {}) };
}

/**
 * Publishes files as one set: each is written to a side file, then linked to its name in the order given, so a reader
 * of the last finds the others in place. A failure takes back what this call linked and leaves nothing of the set.
 * Returns null, or why the set could not be published.
 */
export async function publishFileSet(dir: string, files: ReadonlyArray<readonly [string, string]>): Promise<string | null> {
  const tag = `${process.pid}-${randomUUID().slice(0, 8)}`;
  const staged = files.map(([name]) => path.join(dir, `.${name}.${tag}`));
  const linked: string[] = [];
  try {
    for (const [i, [, text]] of files.entries()) await fs.writeFile(staged[i]!, text, { encoding: 'utf8', flag: 'wx' });
    for (const [i, [name]] of files.entries()) {
      await fs.link(staged[i]!, path.join(dir, name));
      linked.push(path.join(dir, name));
    }
    return null;
  } catch (error) {
    await Promise.all(linked.map((file) => fs.unlink(file).catch(() => undefined)));
    const code = (error as { code?: unknown }).code;
    return String(code ?? (error instanceof Error ? error.message : error));
  } finally {
    await Promise.all(staged.map((file) => fs.unlink(file).catch(() => undefined)));
  }
}

/** Reads `items.jsonl` and `schemas.json` from an items folder: never `sealed.json`. */
export async function readItems(dir: string): Promise<{ items: EmittedItem[]; schemas: Record<RubricId, unknown>; setSha256: string } | { error: string }> {
  let lines: string;
  try {
    lines = await fs.readFile(path.join(dir, 'items.jsonl'), 'utf8');
  } catch {
    return { error: `--items ${dir}: no items.jsonl there` };
  }
  const schemas = await readJson(path.join(dir, 'schemas.json'), '--items');
  if ('error' in schemas) return schemas;
  const items = lines.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line) as EmittedItem);
  return { items, schemas: schemas.value as Record<RubricId, unknown>, setSha256: emittedSetSha256(lines, schemas.bytes.toString('utf8')) };
}

/** Adds the `persona` commands to the program. */
export function registerPersonaCommands(program: Command): void {
  const persona = program
    .command('persona')
    .description('A scripted two-session conversation suite with a character: validate a pack, run it on one arm.');

  persona
    .command('check')
    .description(`Validate a pack (<dir>/${PACK_FILE}, persona-pack/1): the layout, the gold and cue rules, the cue balance, the regular expressions, the twins and the calibration items. Lists each problem and exits 2 when there is one.`)
    .requiredOption('--pack <dir>', `The folder that holds ${PACK_FILE}`)
    .action(async (opts: { pack: string }) => {
      const read = await readPack(opts.pack);
      if ('error' in read) return refuse(read.error);
      const problems = checkPack(read.raw);
      if (problems.length > 0) {
        for (const problem of problems) console.error(`[persona] ${problem}`);
        return refuse(`the pack has ${problems.length} problem${problems.length === 1 ? '' : 's'}`);
      }
      const pack = personaPackSchema.parse(read.raw);
      console.log(
        `[persona] pack passes: ${pack.cards.length} cards, ${pack.scripts.length} scripts, ${pack.twins.length} twins, ` +
          `${pack.calibration.length} calibration items; sha256 ${packSha256(read.bytes)}`,
      );
    });

  persona
    .command('run')
    .description('Run a pack\'s conversations on one arm (P0 no memory, P1 keyword store memory, P1-dense vector store memory, P2 GMI cognitive memory, P4 souled agent, or P4 variants P4-hybrid, P4-graph-act, P4-graphrag, P4-hybrid-graphrag, P4-premise-guard) and write the run file (persona-run/1).')
    .requiredOption('--pack <dir>', `The folder that holds ${PACK_FILE}`)
    .requiredOption('--arm <arm>', 'P0 | P1 | P1-dense | P2 | P4 | P4-hybrid | P4-graph-act | P4-graphrag | P4-hybrid-graphrag | P4-premise-guard', parsePersonaArm)
    .option('--scripts <ids>', 'Comma-separated script ids, run in the pack\'s order. Unset: every script.')
    .requiredOption('--budget <tokens>', 'The memory block\'s budget: P1/P1-dense store budget, P2\'s and P4\'s recall budget (>= 1, in digits).', positiveInteger('--budget'))
    .option('--p1-budget <tokens>', 'Optional calibrated store budget for --arm P1 or --arm P1-dense to match delivered wire tokens against P2/P4 (>= 1, in digits).', positiveInteger('--p1-budget'))
    .requiredOption('--limit <n>', 'P1/P1-dense store recall limit; P2 and P4 take only cognitive memory\'s fixed dense candidate count (20).', positiveInteger('--limit'))
    .requiredOption('--reader <model>', 'The subject model.')
    .option('--reader-snapshot <id>', 'The dated snapshot every request names and every response must name.')
    .requiredOption('--max-tokens <n>', 'The output cap of every request, tool steps included (>= 1).', positiveInteger('--max-tokens'))
    .option('--embedder-model <id>', 'The embedder P1-dense, P2, and P4 file with.')
    .option('--keep-prompts', 'Keep each forwarded request\'s body in the run file.')
    .option('--spend-stop <usd>', 'Stop before a conversation once the run\'s booked cost reaches this, in USD.', positiveUsd('--spend-stop'))
    .option('--retries <n>', 'How many times a conversation that did not complete is run again from the start (default 2).', (v: string) => {
      const n = /^\d+$/.test(v) ? Number(v) : Number.NaN;
      if (!Number.isSafeInteger(n)) throw new Error(`--retries must be a whole number (>= 0), got '${v}'`);
      return n;
    })
    .requiredOption('--out <dir>', 'The folder the run file is written to.')
    .action(
      async (opts: {
        pack: string;
        arm: PersonaArm;
        scripts?: string;
        budget: number;
        p1Budget?: number;
        limit: number;
        reader: string;
        readerSnapshot?: string;
        maxTokens: number;
        embedderModel?: string;
        keepPrompts?: boolean;
        spendStop?: number;
        retries?: number;
        out: string;
      }) => {
        const read = await readPack(opts.pack);
        if ('error' in read) return refuse(read.error);
        const problems = checkPack(read.raw);
        if (problems.length > 0) {
          for (const problem of problems) console.error(`[persona] ${problem}`);
          return refuse(`--pack ${opts.pack}: the pack has ${problems.length} problem${problems.length === 1 ? '' : 's'}; run persona check`);
        }
        if (!process.env.OPENAI_API_KEY?.trim()) return refuse('OPENAI_API_KEY is not set: the agent, its embedder and the replay proxy read it');
        const upstream = gmiUpstreamProblem(gmiUpstreamBaseUrl(), false);
        if (upstream) return refuse(upstream);
        const pack = personaPackSchema.parse(read.raw);
        const scripts = opts.scripts === undefined ? undefined : opts.scripts.split(',').map((id) => id.trim()).filter(Boolean);
        const request: PersonaRunRequest = {
          arm: opts.arm,
          ...(scripts ? { scripts } : {}),
          budget: opts.budget,
          ...(opts.p1Budget !== undefined ? { p1Budget: opts.p1Budget } : {}),
          limit: opts.limit,
          reader: opts.reader,
          ...(opts.readerSnapshot ? { readerSnapshot: opts.readerSnapshot } : {}),
          maxTokens: opts.maxTokens,
          ...(opts.embedderModel ? { embedderModel: opts.embedderModel } : {}),
          keepPrompts: Boolean(opts.keepPrompts),
          ...(opts.spendStop !== undefined ? { spendStop: opts.spendStop } : {}),
          ...(opts.retries !== undefined ? { retries: opts.retries } : {}),
        };
        // Everything checked before anything is sent or written.
        const preflight = await runPreflight(pack, request);
        if (preflight) return refuse(preflight);
        // Never over an earlier run's file.
        const name = personaRunFileName(personaRunHeader(pack, packSha256(read.bytes), request));
        const out = path.join(opts.out, name);
        const exists = () => refuse(`--out ${opts.out}: ${name} exists; a run never replaces another's file`);
        if (existsSync(out)) return exists();
        // The folder is made, or found to be one, before anything is sent: a file in its place is never met after a paid run.
        const folder = await outputFolderProblem(opts.out);
        if (folder) return refuse(folder);
        // The run's name is reserved before anything is sent: a second run of the same settings is refused, not met at the write.
        const lock = `${out}.lock`;
        try {
          await (await fs.open(lock, 'wx')).close();
        } catch (error) {
          if ((error as { code?: unknown }).code === 'EEXIST') {
            return refuse(`--out ${opts.out}: another run of these settings holds ${path.basename(lock)}; if none is running, remove that file`);
          }
          return refuse(`--out ${opts.out}: cannot reserve ${path.basename(lock)} (${error instanceof Error ? error.message : String(error)})`);
        }
        let scratchDir: string | undefined;
        try {
          // A run that finished while this one waited for the name has published it.
          if (existsSync(out)) return exists();
          scratchDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-bench-persona-'));
          const file = await runPersona(pack, packSha256(read.bytes), request, { costTracker: new CostTracker(), scratchDir, dataDir: scratchDir });
          const published = await publishRunFile(out, file, pack);
          if (!published.published) {
            // The run has sent its requests, so this is no refusal (exit 2 means nothing was sent): exit 1, the run
            // kept in its side file.
            console.error(
              `[persona] ${
                published.why === 'exists'
                  ? `--out ${opts.out}: ${name} exists; this run is kept in ${path.basename(published.kept)}`
                  : `--out ${opts.out}: ${name} could not be published (${published.why}); this run is kept in ${path.basename(published.kept)}`
              }`,
            );
            process.exitCode = 1;
            return;
          }
          if (published.firstPassError) console.error(`[persona] the first pass failed (${published.firstPassError}); ${name} holds the run without it`);
          const completed = file.conversations.filter((c) => c.completed).length;
          console.log(
            `[persona] ${opts.arm}: ${completed} of ${file.conversations.length} conversations completed; ` +
              `$${file.costs.totalUsd.toFixed(4)} booked over ${file.costs.attempts} attempts${file.stopped?.reason === 'spend-stop' ? `; stopped at --spend-stop before ${file.stopped.before}${file.stopped.beforeTry ? ` try ${file.stopped.beforeTry}` : ''}` : ''}; ${out}`,
          );
          if (file.stopped?.reason === 'setup-fault') {
            console.error(`[persona] stopped in ${file.stopped.in}: ${file.stopped.message}`);
            process.exitCode = 2;
          } else if (completed < file.conversations.length || file.stopped || published.firstPassError) process.exitCode = 1;
        } catch (error) {
          if (error instanceof SetupFaultError) return refuse(error.message);
          throw error;
        } finally {
          if (scratchDir) await fs.rm(scratchDir, { recursive: true, force: true });
          await fs.rm(lock, { force: true });
        }
      },
    );

  persona
    .command('emit')
    .description('Build the blind judge items from the arms\' run files: items.jsonl (id, rubric, prompt), schemas.json, and sealed.json, the key no judge step reads. Run files of the pack\'s dry scripts give the dry stage\'s set (the dry conversation\'s items, the controls and the calibration items); any other run files give the scored set, its dry scripts left out.')
    .requiredOption('--pack <dir>', `The folder that holds ${PACK_FILE}, rubrics.json and masking.json`)
    .requiredOption('--run <files...>', 'One run file per arm (persona-run/1)')
    .option('--aa-run <file>', 'A second P1 run file, for the A/A pairs')
    .requiredOption('--order-seed <seed>', 'The seed of each pair\'s order and of the items\' file order')
    .requiredOption('--repeat-seed <seed>', 'The seed that picks the pairs judged again in the other order')
    .option('--repeat-share <share>', 'The share of pairs judged again in the other order (default 0.2)', (v: string) => {
      const n = /^(0(\.\d+)?|1(\.0+)?)$/.test(v) ? Number(v) : Number.NaN;
      if (Number.isNaN(n)) throw new Error(`--repeat-share must be a number from 0 to 1, got '${v}'`);
      return n;
    })
    .requiredOption('--out <dir>', 'The folder the three files are written to; it must not hold them already')
    .action(async (opts: { pack: string; run: string[]; aaRun?: string; orderSeed: string; repeatSeed: string; repeatShare?: number; out: string }) => {
      const read = await readPack(opts.pack);
      if ('error' in read) return refuse(read.error);
      const problems = checkPack(read.raw);
      if (problems.length > 0) return refuse(`--pack ${opts.pack}: the pack has ${problems.length} problem${problems.length === 1 ? '' : 's'}; run persona check`);
      const rubrics = await readJson(path.join(opts.pack, 'rubrics.json'), '--pack');
      if ('error' in rubrics) return refuse(rubrics.error);
      const parsedRubrics = rubricsSchema.safeParse(rubrics.value);
      if (!parsedRubrics.success) return refuse(`--pack ${opts.pack}: rubrics.json: ${parsedRubrics.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
      const masking = await readJson(path.join(opts.pack, 'masking.json'), '--pack');
      if ('error' in masking) return refuse(masking.error);
      const parsedMasking = maskingSchema.safeParse(masking.value);
      if (!parsedMasking.success) return refuse(`--pack ${opts.pack}: masking.json: ${parsedMasking.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
      const runs: Record<string, { file: PersonaRunFile; sha256: string; path: string }> = {};
      for (const [flag, file] of [...opts.run.map((f) => ['--run', f] as const), ...(opts.aaRun ? [['--aa-run', opts.aaRun] as const] : [])]) {
        const run = await readJson(file, flag);
        if ('error' in run) return refuse(run.error);
        const value = run.value as PersonaRunFile;
        if (value?.version !== 'persona-run/1') return refuse(`${flag} ${file}: not a persona-run/1 file`);
        const arm = flag === '--aa-run' ? AA_ARM : value.arm;
        if (flag === '--aa-run' && value.arm !== 'P1') return refuse(`--aa-run ${file}: an A/A run is a second P1 run, got ${value.arm}`);
        if (runs[arm]) return refuse(`${flag} ${file}: a second run file for ${arm}`);
        const sha256 = createHash('sha256').update(run.bytes).digest('hex');
        // An A/A pair of a run with itself shows the judge two copies of each reply: it measures nothing.
        if (arm === AA_ARM && runs.P1?.sha256 === sha256) return refuse(`--aa-run ${file}: the P1 run file itself; an A/A run is a second run of P1`);
        runs[arm] = { file: value, sha256, path: file };
      }
      await fs.mkdir(opts.out, { recursive: true });
      for (const name of ['items.jsonl', 'schemas.json', 'sealed.json']) {
        if (existsSync(path.join(opts.out, name))) return refuse(`--out ${opts.out}: ${name} exists; the blind set is emitted once`);
      }
      let set: ReturnType<typeof emitItems>;
      try {
        set = emitItems({
          pack: personaPackSchema.parse(read.raw),
          packSha256: packSha256(read.bytes),
          rubrics: parsedRubrics.data,
          masking: parsedMasking.data,
          runs,
          seeds: { order: opts.orderSeed, repeat: opts.repeatSeed },
          ...(opts.repeatShare !== undefined ? { repeatShare: opts.repeatShare } : {}),
        });
      } catch (error) {
        return refuse(error instanceof Error ? error.message : String(error));
      }
      // The bytes the set's digest (sealed.json's setSha256) was taken over, published as one set with items.jsonl
      // last: a judge reads items.jsonl, so it finds a set only once the key and the schemas are in place.
      const files = emittedFiles(set.items, set.schemas);
      const problem = await publishFileSet(opts.out, [
        ['sealed.json', `${JSON.stringify(set.sealed, null, 2)}\n`],
        ['schemas.json', files.schemasJson],
        ['items.jsonl', files.itemsJsonl],
      ]);
      if (problem) return refuse(`--out ${opts.out}: the emitted set could not be published (${problem}); nothing of it is left there`);
      console.log(`[persona] emitted ${set.items.length} items of the ${set.sealed.stage} stage; ${set.sealed.dropped.length} conversations left out; masked spans ${JSON.stringify(set.sealed.maskedSpans)}; ${opts.out}`);
    });

  persona
    .command('judge')
    .description('Grade every item of items.jsonl on one judge seat, one call an item, with one resend for an answer that does not parse. Reads items.jsonl and schemas.json, never sealed.json.')
    .requiredOption('--items <dir>', 'The folder persona emit wrote')
    .requiredOption('--judge-provider <provider>', 'openai | anthropic', (v: string) => {
      if (v !== 'openai' && v !== 'anthropic') throw new Error(`--judge-provider must be 'openai' | 'anthropic', got '${v}'`);
      return v;
    })
    .requiredOption('--judge-model <id>', 'The model the seat grades on')
    .option('--cache <dir>', 'The answer cache, by model and prompt hash (default <out>/cache)')
    .option('--spend-stop <usd>', 'Stop before an item once the seat\'s booked cost reaches this, in USD.', positiveUsd('--spend-stop'))
    .requiredOption('--out <dir>', 'The folder the answers file is written to')
    .action(async (opts: { items: string; judgeProvider: 'openai' | 'anthropic'; judgeModel: string; cache?: string; spendStop?: number; out: string }) => {
      const read = await readItems(opts.items);
      if ('error' in read) return refuse(read.error);
      // A spend stop counts booked dollars: a model the tracker cannot price would book 0 and never reach it.
      if (opts.spendStop !== undefined && !hasModelPrice(opts.judgeModel)) {
        return refuse(`--spend-stop: there is no price for ${opts.judgeModel}, so its spend could not reach the stop`);
      }
      let call: ReturnType<typeof seatCaller>;
      try {
        call = seatCaller({ provider: opts.judgeProvider, model: opts.judgeModel });
      } catch (error) {
        return refuse(error instanceof Error ? error.message : String(error));
      }
      await fs.mkdir(opts.out, { recursive: true });
      const run: JudgeRun = await judgeItems(read.items, {
        seat: { provider: opts.judgeProvider, model: opts.judgeModel },
        setSha256: read.setSha256,
        call,
        schemas: read.schemas as Record<RubricId, AnswerSchema>,
        costTracker: new CostTracker(),
        cacheDir: opts.cache ?? path.join(opts.out, 'cache'),
        endpoint: seatEndpoint(opts.judgeProvider),
        ...(opts.spendStop !== undefined ? { spendStop: opts.spendStop } : {}),
      });
      // Named by the set too: a seat's answers to another emitted set never replace these, and a resumed seat updates its own.
      const out = path.join(opts.out, answersFileName(opts.judgeProvider, opts.judgeModel, read.setSha256));
      await fs.writeFile(out, `${JSON.stringify(run, null, 2)}\n`, 'utf8');
      const ungraded = run.answers.filter((a) => a.ungraded).length;
      console.log(`[persona] ${opts.judgeModel}: ${run.answers.length - ungraded} of ${read.items.length} items graded (${run.costs.cachedItems} from the cache); $${run.costs.usd.toFixed(4)} over ${run.costs.attempts} attempts; ${out}`);
      if (run.stopped && run.stopped.reason !== 'spend-stop') {
        console.error(`[persona] the seat stopped: ${run.stopped.message}`);
        process.exitCode = 2;
      } else if (run.stopped || ungraded > 0 || run.answers.length < read.items.length) process.exitCode = 1;
    });

  persona
    .command('report')
    .description('Join sealed.json with the seats\' answers and the arms\' run files: report.json and report.md.')
    .requiredOption('--pack <dir>', `The folder that holds ${PACK_FILE}`)
    .requiredOption('--sealed <file>', 'The sealed.json persona emit wrote')
    .requiredOption('--answers <files...>', 'The seats\' answers files: two OpenAI deciding seats (plus an optional Anthropic sensitivity seat), or a cross-vendor deciding pair of one OpenAI seat and one Anthropic seat')
    .requiredOption('--run <files...>', 'The run file of each arm the set was emitted from: the scored runs, or for a dry set the dry runs')
    .option('--dry-run <files...>', 'The dry run file of each arm, for matched-delivery checks 1 to 3')
    .option('--budget <tokens>', 'The budget every memory arm ran at (2000 by default)', positiveInteger('--budget'))
    .option('--p1-budget <tokens>', 'Optional calibrated budget P1 ran at to match delivered wire tokens against P2/P4', positiveInteger('--p1-budget'))
    .option('--p1-dense-budget <tokens>', 'Optional calibrated budget P1-dense ran at to match delivered wire tokens against P2/P4', positiveInteger('--p1-dense-budget'))
    .option('--limit <n>', 'The recall limit every memory arm ran at (20 by default)', positiveInteger('--limit'))
    .requiredOption('--out <dir>', 'The folder report.json and report.md are written to')
    .action(async (opts: { pack: string; sealed: string; answers: string[]; run: string[]; dryRun?: string[]; budget?: number; p1Budget?: number; p1DenseBudget?: number; limit?: number; out: string }) => {
      const read = await readPack(opts.pack);
      if ('error' in read) return refuse(read.error);
      const sealed = await readJson(opts.sealed, '--sealed');
      if ('error' in sealed) return refuse(sealed.error);
      const key = sealed.value as SealedFile;
      if (key.packSha256 !== packSha256(read.bytes)) return refuse(`--pack ${opts.pack}: its SHA-256 is not the one sealed.json was emitted from`);
      const pack = personaPackSchema.parse(read.raw);
      const expect = {
        budget: opts.budget ?? 2000,
        limit: opts.limit ?? 20,
        ...(opts.p1Budget !== undefined ? { p1Budget: opts.p1Budget } : {}),
        ...(opts.p1DenseBudget !== undefined ? { p1DenseBudget: opts.p1DenseBudget } : {}),
      };
      const scoredScripts = new Set(pack.scripts.filter((s) => !s.dry).map((s) => s.id));
      const dryScripts = new Set(pack.scripts.filter((s) => s.dry).map((s) => s.id));
      const seats: JudgeRun[] = [];
      for (const file of opts.answers) {
        const answers = await readJson(file, '--answers');
        if ('error' in answers) return refuse(answers.error);
        seats.push(answers.value as JudgeRun);
      }
      const scoredRuns: Record<string, PersonaRunFile> = {};
      for (const file of opts.run) {
        const run = await readJson(file, '--run');
        if ('error' in run) return refuse(run.error);
        const value = run.value as PersonaRunFile;
        // The run whose replies the seats graded: its bytes' SHA-256 is the one sealed.json names for the arm.
        const named = key.runs[value.arm];
        if (!named) return refuse(`--run ${file}: sealed.json has no ${value.arm} run`);
        if (named.sha256 !== createHash('sha256').update(run.bytes).digest('hex')) return refuse(`--run ${file}: not the ${value.arm} run sealed.json was emitted from`);
        if (scoredRuns[value.arm]) return refuse(`--run ${file}: a second run file for ${value.arm}`);
        const capProblem = runFileCapProblem(value);
        if (capProblem) return refuse(`--run ${file}: ${capProblem}`);
        scoredRuns[value.arm] = value;
      }
      const missing = Object.keys(key.runs).filter((arm) => arm !== AA_ARM && !scoredRuns[arm]);
      if (missing.length > 0) return refuse(`--run: no run file for ${missing.join(', ')}, which sealed.json was emitted from`);
      // The delivery checks read the conversations the paired statistics read: the scripts every arm completed. A set
      // emitted from the dry runs reads the dry scripts throughout, so its mechanics and costs are the dry run's own,
      // from its run files' booked attempts.
      const records: ArmRecords = { scored: {} };
      const stageScripts = key.stage === 'dry' ? dryScripts : scoredScripts;
      const scoredCohort = completedCohort(Object.values(scoredRuns), stageScripts);
      for (const [arm, run] of Object.entries(scoredRuns)) records.scored[arm] = armRecordsOf(run, expect, stageScripts, scoredCohort);
      if (opts.dryRun) {
        // A dry run file stands for its arm's dry check only when it is that arm's run of the pack's dry scripts, under
        // the scored run's settings. Without --dry-run the scored runs stand in, and the report says so.
        const dryRuns: Record<string, PersonaRunFile> = {};
        for (const file of opts.dryRun) {
          const run = await readJson(file, '--dry-run');
          if ('error' in run) return refuse(run.error);
          const value = run.value as PersonaRunFile;
          if (value?.version !== 'persona-run/1') return refuse(`--dry-run ${file}: not a persona-run/1 file`);
          const scoredRun = scoredRuns[value.arm];
          if (!scoredRun) return refuse(`--dry-run ${file}: a ${value.arm} run, and no scored ${value.arm} run was given`);
          if (dryRuns[value.arm]) return refuse(`--dry-run ${file}: a second dry run file for ${value.arm}`);
          const problem = dryRunProblem(value, scoredRun, key.packSha256, dryScripts) ?? runFileCapProblem(value);
          if (problem) return refuse(`--dry-run ${file}: ${problem}`);
          dryRuns[value.arm] = value;
        }
        const dryCohort = completedCohort(Object.values(dryRuns), dryScripts);
        records.dry = Object.fromEntries(Object.entries(dryRuns).map(([arm, run]) => [arm, armRecordsOf(run, expect, dryScripts, dryCohort).delivery]));
      }
      let report: ReturnType<typeof buildReport>;
      try {
        report = buildReport({ pack, sealed: key, seats, records });
      } catch (error) {
        return refuse(error instanceof Error ? error.message : String(error));
      }
      await fs.mkdir(opts.out, { recursive: true });
      await fs.writeFile(path.join(opts.out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      await fs.writeFile(path.join(opts.out, 'report.md'), reportMarkdown(report), 'utf8');
      console.log(`[persona] report: ${report.mechanicsOnly ? 'mechanics only' : `${report.outcomes.filter((o) => o.reading).length} outcomes read`}; ${opts.out}`);
    });
}
