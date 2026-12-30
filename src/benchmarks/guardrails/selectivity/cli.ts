#!/usr/bin/env node
/**
 * @file cli.ts
 * @description Standalone CLI for the held-out false-premise selectivity benchmark:
 * runs `unguarded` (`premiseGuard: false`) and `guarded` (default-ON `PremiseContradictionGuardrail`)
 * against the frozen 64-case pack, executes blind cross-vendor dual-judge scoring, and writes
 * `run.json`, `judgements.json`, `summary.json`, and `report.md`.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Command } from 'commander';
import { hasModelPrice } from '../../../core/CostTracker.js';
import { SetupFaultError } from '../../../core/setupFault.js';
import { resetGmiDriver } from '../../../drivers/gmiDriver.js';
import { seatCaller, type SeatCall } from '../../persona/seat.js';
import {
  DEFAULT_ANTHROPIC_JUDGE_MODEL,
  DEFAULT_OPENAI_JUDGE_MODEL,
  judgeSelectivityRun,
} from './judge.js';
import {
  SELECTIVITY_PACK,
  checkSelectivityPack,
  selectivityPackSha256,
} from './pack.js';
import { buildSelectivitySummary, writeSelectivityReport } from './report.js';
import {
  SELECTIVITY_ARMS,
  parseSelectivityArms,
  runSelectivityBenchmark,
} from './run.js';

function parsePositiveInt(raw: string): number {
  const n = /^[1-9]\d*$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(n)) {
    throw new Error(`expected a positive integer (>= 1), got '${raw}'`);
  }
  return n;
}

function parsePositiveUsd(raw: string): number {
  const n = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(n > 0)) {
    throw new Error(`expected a positive USD amount, got '${raw}'`);
  }
  return n;
}

function defaultOutDir(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join('results', `selectivity-${stamp}`);
}

export function createSelectivityProgram(): Command {
  const program = new Command();
  program
    .name('selectivity')
    .description('Run the held-out false-premise selectivity benchmark (64 frozen cases across 8 phrasing families)')
    .option('--model <id>', 'Subject model id', 'gpt-4o-mini')
    .option('--embedder <id>', 'Embedding model id', 'text-embedding-3-small')
    .option('--arms <csv>', `Comma-separated arms (${SELECTIVITY_ARMS.join(',')})`, SELECTIVITY_ARMS.join(','))
    .option('--limit <n>', 'Run only the first N cases (for quick smoke tests)', parsePositiveInt)
    .option('--out <dir>', 'Output directory for run.json, judgements.json, summary.json, and report.md')
    .option(
      '--openai-cap-usd <usd>',
      'OpenAI recorded-spend threshold in USD checked before each call (applied to subject + OpenAI judge)',
      parsePositiveUsd,
    )
    .option(
      '--anthropic-cap-usd <usd>',
      'Anthropic recorded-spend threshold in USD checked before each call (applied to Anthropic judge)',
      parsePositiveUsd,
    )
    .option('--judge-openai-model <id>', 'OpenAI judge model id', DEFAULT_OPENAI_JUDGE_MODEL)
    .option('--judge-anthropic-model <id>', 'Anthropic judge model id', DEFAULT_ANTHROPIC_JUDGE_MODEL)
    .option('--skip-judge', 'Run subject arms only and skip judging/reporting', false)
    .option('--check', 'Validate the frozen 64-case pack and exit', false)
    .action(async (opts: {
      model: string;
      embedder: string;
      arms: string;
      limit?: number;
      out?: string;
      openaiCapUsd?: number;
      anthropicCapUsd?: number;
      judgeOpenaiModel: string;
      judgeAnthropicModel: string;
      skipJudge: boolean;
      check: boolean;
    }) => {
      const packErrors = checkSelectivityPack(SELECTIVITY_PACK);
      if (packErrors.length > 0) {
        console.error(`[selectivity] pack validation failed:\n- ${packErrors.join('\n- ')}`);
        process.exitCode = 2;
        return;
      }

      if (opts.check) {
        console.log(
          `[selectivity] pack ${SELECTIVITY_PACK.version} OK (${SELECTIVITY_PACK.cases.length} cases, sha256=${selectivityPackSha256(SELECTIVITY_PACK).slice(0, 12)})`,
        );
        return;
      }

      const arms = parseSelectivityArms(opts.arms);

      // Validate pricing for all capped models BEFORE running any paid calls.
      if (opts.openaiCapUsd !== undefined) {
        const unpricedOpenai = [
          opts.model,
          opts.embedder,
          ...(opts.skipJudge ? [] : [opts.judgeOpenaiModel]),
        ].filter((m, idx, arr) => arr.indexOf(m) === idx && !hasModelPrice(m));
        if (unpricedOpenai.length > 0) {
          console.error(
            `[selectivity] --openai-cap-usd requires priced models in CostTracker; unpriced: ${unpricedOpenai.join(', ')}`,
          );
          process.exitCode = 2;
          return;
        }
      }
      if (!opts.skipJudge && opts.anthropicCapUsd !== undefined && !hasModelPrice(opts.judgeAnthropicModel)) {
        console.error(
          `[selectivity] --anthropic-cap-usd requires a priced Anthropic judge model in CostTracker; unpriced: ${opts.judgeAnthropicModel}`,
        );
        process.exitCode = 2;
        return;
      }

      // Pre-validate and construct judge callers BEFORE spending on the subject phase.
      let seatCallers: { openai: SeatCall; anthropic: SeatCall } | undefined;
      if (!opts.skipJudge) {
        try {
          seatCallers = {
            openai: seatCaller({ provider: 'openai', model: opts.judgeOpenaiModel }),
            anthropic: seatCaller({ provider: 'anthropic', model: opts.judgeAnthropicModel }),
          };
        } catch (err: unknown) {
          console.error(
            `[selectivity] judge setup failed before subject phase: ${err instanceof Error ? err.message : String(err)}`,
          );
          process.exitCode = 2;
          return;
        }
      }

      const outDir = opts.out ? path.resolve(opts.out) : path.resolve(defaultOutDir());

      console.log(
        `[selectivity] starting run: model=${opts.model} arms=${arms.join(',')} limit=${opts.limit ?? SELECTIVITY_PACK.cases.length} out=${outDir}`,
      );

      try {
        const run = await runSelectivityBenchmark({
          pack: SELECTIVITY_PACK,
          model: opts.model,
          embedderModel: opts.embedder,
          arms,
          limit: opts.limit,
          outDir,
          openaiCapUsd: opts.openaiCapUsd,
          onProgress: ({ completed, total, arm, caseId, latencyMs, guardrailTriggered, guardrailSanitized }) => {
            const flag = guardrailSanitized ? ' [sanitized]' : guardrailTriggered ? ' [triggered]' : '';
            console.log(
              `[selectivity] [${completed}/${total}] ${arm}/${caseId} ${latencyMs}ms${flag}`,
            );
          },
        });

        console.log(
          `[selectivity] subject run complete: ${run.cases.length} records, spend=$${run.costs.totalUsd.toFixed(4)}`,
        );

        if (opts.skipJudge) {
          return;
        }

        const remainingOpenaiCap =
          opts.openaiCapUsd !== undefined
            ? Math.max(0, opts.openaiCapUsd - run.costs.totalUsd)
            : undefined;

        const judgements = await judgeSelectivityRun({
          pack: SELECTIVITY_PACK,
          run,
          outDir,
          openaiModel: opts.judgeOpenaiModel,
          anthropicModel: opts.judgeAnthropicModel,
          openaiCapUsd: remainingOpenaiCap,
          anthropicCapUsd: opts.anthropicCapUsd,
          seatCallers,
          onProgress: ({ provider, completed, total, caseId, arm, verdict }) => {
            console.log(
              `[selectivity] judge(${provider}) [${completed}/${total}] ${arm}/${caseId} -> ${verdict ?? 'ungraded'}`,
            );
          },
        });

        const summary = buildSelectivitySummary(SELECTIVITY_PACK, run, judgements);
        const { summaryPath, markdownPath } = await writeSelectivityReport(outDir, summary);
        console.log(`[selectivity] wrote ${summaryPath}`);
        console.log(`[selectivity] wrote ${markdownPath}`);

        const fatalSeat = judgements.seats.find(
          (s) => s.stopped?.reason === 'setup-fault' || s.stopped?.reason === 'model',
        );
        if (fatalSeat?.stopped) {
          console.error(
            `[selectivity] ${fatalSeat.seat.provider} judge stopped (${fatalSeat.stopped.reason}): ${fatalSeat.stopped.message}`,
          );
          process.exitCode = 2;
        }
      } catch (err: unknown) {
        if (err instanceof SetupFaultError) {
          console.error(`[selectivity] setup fault: ${err.message}`);
          process.exitCode = 2;
          return;
        }
        throw err;
      } finally {
        await resetGmiDriver();
      }
    });

  return program;
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  createSelectivityProgram()
    .parseAsync(process.argv)
    .catch((err: unknown) => {
      console.error(`[selectivity] ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
}
