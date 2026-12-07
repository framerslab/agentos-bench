/**
 * @file cli.ts
 * @description The `persona` command group: `persona check` validates a pack, `persona run` runs its conversations on
 * one arm and writes the run file. Every refusal names its flag and sends nothing; it exits with code 2.
 */
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Command } from 'commander';
import { CostTracker } from '../../core/CostTracker.js';
import { SetupFaultError } from '../../core/setupFault.js';
import { gmiUpstreamBaseUrl, gmiUpstreamProblem } from '../../drivers/upstream.js';
import { checkPack, packSha256, personaPackSchema } from './pack.js';
import { addFirstPass, parsePersonaArm, personaRunFileName, personaRunHeader, runPersona, type PersonaArm, type PersonaRunRequest } from './run.js';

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

/** Adds `persona check` and `persona run` to the program. */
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
}
