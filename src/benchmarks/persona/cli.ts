/**
 * @file cli.ts
 * @description The `persona` command group: `persona check` validates a pack, `persona run` runs its conversations on
 * one arm and writes the run file, `persona emit` builds the blind judge items from the arms' run files, `persona judge`
 * grades them on one seat, and `persona report` joins the sealed key with the seats' answers. Every refusal names its
 * flag and sends nothing; it exits with code 2.
 */
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Command } from 'commander';
import { CostTracker, hasModelPrice } from '../../core/CostTracker.js';
import { SetupFaultError } from '../../core/setupFault.js';
import { gmiUpstreamBaseUrl, gmiUpstreamProblem } from '../../drivers/upstream.js';
import { checkPack, packSha256, personaPackSchema } from './pack.js';
import { addFirstPass, parsePersonaArm, personaRunFileName, personaRunHeader, runPersona, type PersonaArm, type PersonaRunFile, type PersonaRunRequest } from './run.js';
import { AA_ARM, emitItems, emittedFiles, emittedSetSha256, maskingSchema, rubricsSchema, type AnswerSchema, type EmittedItem, type RubricId, type SealedFile } from './judging.js';
import { judgeItems, seatCaller, type JudgeRun } from './seat.js';
import { armRecordsOf, buildReport, reportMarkdown, type ArmRecords } from './report.js';
import { createHash } from 'node:crypto';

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
    .description('Run a pack\'s conversations on one arm (P0 no memory, P1 store memory, P2 GMI cognitive memory, P4 souled agent) and write the run file (persona-run/1).')
    .requiredOption('--pack <dir>', `The folder that holds ${PACK_FILE}`)
    .requiredOption('--arm <arm>', 'P0 | P1 | P2 | P4', parsePersonaArm)
    .option('--scripts <ids>', 'Comma-separated script ids, run in the pack\'s order. Unset: every script.')
    .requiredOption('--budget <tokens>', 'The memory block\'s budget: P1\'s store budget, P2\'s and P4\'s recall budget (>= 1, in digits).', positiveInteger('--budget'))
    .requiredOption('--limit <n>', 'P1\'s store recall limit; P2 and P4 take only cognitive memory\'s fixed dense candidate count (20).', positiveInteger('--limit'))
    .requiredOption('--reader <model>', 'The subject model.')
    .option('--reader-snapshot <id>', 'The dated snapshot every request names and every response must name.')
    .requiredOption('--max-tokens <n>', 'The output cap of every request, tool steps included (>= 1).', positiveInteger('--max-tokens'))
    .option('--embedder-model <id>', 'The embedder P2 and P4 file with.')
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
          limit: opts.limit,
          reader: opts.reader,
          ...(opts.readerSnapshot ? { readerSnapshot: opts.readerSnapshot } : {}),
          maxTokens: opts.maxTokens,
          ...(opts.embedderModel ? { embedderModel: opts.embedderModel } : {}),
          keepPrompts: Boolean(opts.keepPrompts),
          ...(opts.spendStop !== undefined ? { spendStop: opts.spendStop } : {}),
          ...(opts.retries !== undefined ? { retries: opts.retries } : {}),
        };
        // Never over an earlier run's file: refused before anything is sent.
        const out = path.join(opts.out, personaRunFileName(personaRunHeader(pack, packSha256(read.bytes), request)));
        if (existsSync(out)) return refuse(`--out ${opts.out}: ${path.basename(out)} exists; a run never replaces another's file`);
        const scratchDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-bench-persona-'));
        try {
          const file = await runPersona(pack, packSha256(read.bytes), request, { costTracker: new CostTracker(), scratchDir, dataDir: scratchDir });
          await fs.mkdir(opts.out, { recursive: true });
          // Never over an earlier run's file: its turns and booked attempts are the only record of what it spent.
          try {
            await fs.writeFile(out, `${JSON.stringify(file, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
          } catch (error) {
            if ((error as { code?: unknown }).code === 'EEXIST') return refuse(`--out ${opts.out}: ${path.basename(out)} exists; a run never replaces another's file`);
            throw error;
          }
          // The descriptive first pass, once the transcript is safe on disk.
          await fs.writeFile(out, `${JSON.stringify(addFirstPass(file, pack), null, 2)}\n`, 'utf8');
          const completed = file.conversations.filter((c) => c.completed).length;
          console.log(
            `[persona] ${opts.arm}: ${completed} of ${file.conversations.length} conversations completed; ` +
              `$${file.costs.totalUsd.toFixed(4)} booked over ${file.costs.attempts} attempts${file.stopped?.reason === 'spend-stop' ? `; stopped at --spend-stop before ${file.stopped.before}` : ''}; ${out}`,
          );
          if (file.stopped?.reason === 'setup-fault') {
            console.error(`[persona] stopped in ${file.stopped.in}: ${file.stopped.message}`);
            process.exitCode = 2;
          } else if (completed < file.conversations.length || file.stopped) process.exitCode = 1;
        } catch (error) {
          if (error instanceof SetupFaultError) return refuse(error.message);
          throw error;
        } finally {
          await fs.rm(scratchDir, { recursive: true, force: true });
        }
      },
    );

  persona
    .command('emit')
    .description('Build the blind judge items from the arms\' run files: items.jsonl (id, rubric, prompt), schemas.json, and sealed.json, the key no judge step reads.')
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
        runs[arm] = { file: value, sha256: createHash('sha256').update(run.bytes).digest('hex'), path: file };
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
      // The bytes the set's digest (sealed.json's setSha256) was taken over.
      const files = emittedFiles(set.items, set.schemas);
      await fs.writeFile(path.join(opts.out, 'items.jsonl'), files.itemsJsonl, { encoding: 'utf8', flag: 'wx' });
      await fs.writeFile(path.join(opts.out, 'schemas.json'), files.schemasJson, { encoding: 'utf8', flag: 'wx' });
      await fs.writeFile(path.join(opts.out, 'sealed.json'), `${JSON.stringify(set.sealed, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
      console.log(`[persona] emitted ${set.items.length} items; ${set.sealed.dropped.length} conversations left out; masked spans ${JSON.stringify(set.sealed.maskedSpans)}; ${opts.out}`);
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
        ...(opts.spendStop !== undefined ? { spendStop: opts.spendStop } : {}),
      });
      const out = path.join(opts.out, `answers-${opts.judgeProvider}-${opts.judgeModel.replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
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
    .requiredOption('--answers <files...>', 'The seats\' answers files: the primary OpenAI seat first, then the second, and the Anthropic seat')
    .requiredOption('--run <files...>', 'The scored run file of each arm')
    .option('--dry-run <files...>', 'The dry run file of each arm, for matched-delivery checks 1 to 3')
    .option('--budget <tokens>', 'The budget every memory arm ran at (2000 by default)', positiveInteger('--budget'))
    .option('--limit <n>', 'The recall limit every memory arm ran at (20 by default)', positiveInteger('--limit'))
    .requiredOption('--out <dir>', 'The folder report.json and report.md are written to')
    .action(async (opts: { pack: string; sealed: string; answers: string[]; run: string[]; dryRun?: string[]; budget?: number; limit?: number; out: string }) => {
      const read = await readPack(opts.pack);
      if ('error' in read) return refuse(read.error);
      const sealed = await readJson(opts.sealed, '--sealed');
      if ('error' in sealed) return refuse(sealed.error);
      const key = sealed.value as SealedFile;
      if (key.packSha256 !== packSha256(read.bytes)) return refuse(`--pack ${opts.pack}: its SHA-256 is not the one sealed.json was emitted from`);
      const pack = personaPackSchema.parse(read.raw);
      const expect = { budget: opts.budget ?? 2000, limit: opts.limit ?? 20 };
      const scoredScripts = new Set(pack.scripts.filter((s) => !s.dry).map((s) => s.id));
      const dryScripts = new Set(pack.scripts.filter((s) => s.dry).map((s) => s.id));
      const seats: JudgeRun[] = [];
      for (const file of opts.answers) {
        const answers = await readJson(file, '--answers');
        if ('error' in answers) return refuse(answers.error);
        seats.push(answers.value as JudgeRun);
      }
      const records: ArmRecords = { scored: {} };
      for (const file of opts.run) {
        const run = await readJson(file, '--run');
        if ('error' in run) return refuse(run.error);
        const value = run.value as PersonaRunFile;
        // The run whose replies the seats graded: its bytes' SHA-256 is the one sealed.json names for the arm.
        const named = key.runs[value.arm];
        if (!named) return refuse(`--run ${file}: sealed.json has no ${value.arm} run`);
        if (named.sha256 !== createHash('sha256').update(run.bytes).digest('hex')) return refuse(`--run ${file}: not the ${value.arm} run sealed.json was emitted from`);
        if (records.scored[value.arm]) return refuse(`--run ${file}: a second run file for ${value.arm}`);
        records.scored[value.arm] = armRecordsOf(value, expect, scoredScripts);
      }
      const missing = Object.keys(key.runs).filter((arm) => arm !== AA_ARM && !records.scored[arm]);
      if (missing.length > 0) return refuse(`--run: no run file for ${missing.join(', ')}, which sealed.json was emitted from`);
      if (opts.dryRun) {
        records.dry = {};
        for (const file of opts.dryRun) {
          const run = await readJson(file, '--dry-run');
          if ('error' in run) return refuse(run.error);
          const value = run.value as PersonaRunFile;
          // A dry run file holds the dry scripts; one with none of them is read whole.
          const holdsDry = value.conversations.some((c) => dryScripts.has(c.scriptId));
          records.dry[value.arm] = armRecordsOf(value, expect, holdsDry ? dryScripts : undefined).delivery;
        }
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
