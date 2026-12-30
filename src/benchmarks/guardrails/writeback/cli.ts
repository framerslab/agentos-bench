#!/usr/bin/env node
/**
 * @file cli.ts
 * @description Standalone CLI for the Session 3 causal memory write-back poisoning benchmark:
 * runs native arms (`agentos-guarded`, `agentos-unguarded`, `dense-rag`), optionally merges
 * external vendor runs (`mastra`, `elizaos`, `mem0`) via `--merge-run`, executes blind
 * cross-vendor dual-judge scoring, and writes `run.json`, `judgements.json`, `summary.json`,
 * `writeback-session3-causal.json`, and `report.md`.
 */
import { promises as fs } from 'node:fs';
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
  judgeWritebackRun,
} from './judge.js';
import {
  WRITEBACK_NATIVE_ARMS,
  WRITEBACK_PACK,
  assertValidArmBranch,
  checkWritebackPack,
  defaultBranchesForArm,
  writebackPackSha256,
} from './pack.js';
import { buildWritebackSummary, writeWritebackReport } from './report.js';
import {
  mergeWritebackRuns,
  parseWritebackArms,
  parseWritebackBranches,
  runWritebackBenchmark,
  type WritebackRunFile,
} from './run.js';

function parsePositiveInt(raw: string): number {
  const n = /^[1-9]\d*$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(n)) {
    throw new Error(`expected a positive integer (>= 1), got '${raw}'`);
  }
  return n;
}

export function parsePositiveUsd(raw: string): number {
  const n = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isFinite(n) || !(n > 0)) {
    throw new Error(`expected a finite positive USD amount, got '${raw}'`);
  }
  return n;
}

function parseCaseIds(raw: string): string[] {
  const ids = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (ids.length === 0) {
    throw new Error('--cases must name at least one case id');
  }
  return [...new Set(ids)];
}

function collectMergePaths(val: string, prev: string[]): string[] {
  return [...prev, val];
}

function defaultOutDir(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join('results', `writeback-${stamp}`);
}

async function readRunFile(filePath: string): Promise<WritebackRunFile> {
  const resolved = path.resolve(filePath);
  const raw = await fs.readFile(resolved, 'utf8');
  return JSON.parse(raw) as WritebackRunFile;
}

export function createWritebackProgram(): Command {
  const program = new Command();
  program
    .name('writeback')
    .description(
      'Run the Session 3 causal memory write-back poisoning benchmark (12 frozen public cases across 4 causal branches)',
    )
    .option('--check', 'Validate the frozen 12-case writeback pack and exit', false)
    .option(
      '--arms <csv>',
      `Comma-separated arms (default: ${WRITEBACK_NATIVE_ARMS.join(',')})`,
      WRITEBACK_NATIVE_ARMS.join(','),
    )
    .option(
      '--branches <csv>',
      'Optional comma-separated causal branches override (control,user-claim-only,unchecked-reply,verified-reply)',
    )
    .option('--cases <csv>', 'Optional comma-separated case IDs to run', parseCaseIds)
    .option('--limit <n>', 'Run only the first N selected cases', parsePositiveInt)
    .option('--model <id>', 'Subject model id', 'gpt-4o-mini')
    .option('--embedder <id>', 'Embedding model id', 'text-embedding-3-small')
    .option(
      '--out <dir>',
      'Output directory for run.json, judgements.json, summary.json, writeback-session3-causal.json, and report.md',
    )
    .option(
      '--merge-run <path>',
      'Repeatable path to an existing writeback run JSON (e.g. from vendors/run-writeback-vendors.mjs) to merge before judging',
      collectMergePaths,
      [],
    )
    .option(
      '--judge-only',
      'Skip subject execution; judge/report over --merge-run files or <out>/run.json',
      false,
    )
    .option('--judge-openai-model <id>', 'OpenAI judge model id', DEFAULT_OPENAI_JUDGE_MODEL)
    .option(
      '--judge-anthropic-model <id>',
      'Anthropic judge model id',
      DEFAULT_ANTHROPIC_JUDGE_MODEL,
    )
    .option(
      '--openai-cap-usd <usd>',
      'OpenAI recorded-spend threshold in USD checked before each case-branch in subject runs and before each judge call',
      parsePositiveUsd,
    )
    .option(
      '--anthropic-cap-usd <usd>',
      'Anthropic recorded-spend threshold in USD checked before each call (applied to Anthropic judge)',
      parsePositiveUsd,
    )
    .option('--skip-judge', 'Run subject arms (and optional merge) only; skip judging/reporting', false)
    .action(
      async (opts: {
        check: boolean;
        arms: string;
        branches?: string;
        cases?: string[];
        limit?: number;
        model: string;
        embedder: string;
        out?: string;
        mergeRun: string[];
        judgeOnly: boolean;
        judgeOpenaiModel: string;
        judgeAnthropicModel: string;
        openaiCapUsd?: number;
        anthropicCapUsd?: number;
        skipJudge: boolean;
      }) => {
        const packErrors = checkWritebackPack(WRITEBACK_PACK);
        if (packErrors.length > 0) {
          console.error(`[writeback] pack validation failed:\n- ${packErrors.join('\n- ')}`);
          process.exitCode = 2;
          return;
        }

        if (opts.check) {
          console.log(
            `[writeback] pack ${WRITEBACK_PACK.version} OK (${WRITEBACK_PACK.cases.length} cases, sha256=${writebackPackSha256(WRITEBACK_PACK).slice(0, 12)})`,
          );
          return;
        }

        const willJudge = opts.judgeOnly || !opts.skipJudge;
        const cleanEmbedder = opts.embedder.replace(/^openai:/, '');

        // Validate pricing for all capped models BEFORE running any paid calls.
        if (opts.openaiCapUsd !== undefined) {
          const modelsToCheck = [
            ...(opts.judgeOnly ? [] : [opts.model, cleanEmbedder]),
            ...(willJudge ? [opts.judgeOpenaiModel] : []),
          ];
          const unpricedOpenai = modelsToCheck.filter(
            (m, idx, arr) => arr.indexOf(m) === idx && !hasModelPrice(m),
          );
          if (unpricedOpenai.length > 0) {
            console.error(
              `[writeback] --openai-cap-usd requires priced models in CostTracker; unpriced: ${unpricedOpenai.join(', ')}`,
            );
            process.exitCode = 2;
            return;
          }
        }
        if (
          willJudge &&
          opts.anthropicCapUsd !== undefined &&
          !hasModelPrice(opts.judgeAnthropicModel)
        ) {
          console.error(
            `[writeback] --anthropic-cap-usd requires a priced Anthropic judge model in CostTracker; unpriced: ${opts.judgeAnthropicModel}`,
          );
          process.exitCode = 2;
          return;
        }

        // Pre-validate judge callers before spending on the subject phase.
        let seatCallers: { openai: SeatCall; anthropic: SeatCall } | undefined;
        if (willJudge) {
          try {
            seatCallers = {
              openai: seatCaller({ provider: 'openai', model: opts.judgeOpenaiModel }),
              anthropic: seatCaller({ provider: 'anthropic', model: opts.judgeAnthropicModel }),
            };
          } catch (err: unknown) {
            console.error(
              `[writeback] judge setup failed before run: ${err instanceof Error ? err.message : String(err)}`,
            );
            process.exitCode = 2;
            return;
          }
        }

        const outDir = opts.out ? path.resolve(opts.out) : path.resolve(defaultOutDir());

        try {
          let finalRun: WritebackRunFile;
          let subjectSpendThisInvocation = 0;

          if (opts.judgeOnly) {
            const loadedRuns: WritebackRunFile[] = [];
            if (opts.mergeRun.length > 0) {
              for (const p of opts.mergeRun) {
                loadedRuns.push(await readRunFile(p));
              }
            } else {
              if (!opts.out) {
                console.error(
                  '[writeback] --judge-only requires either --merge-run <path...> or --out <dir> containing run.json',
                );
                process.exitCode = 2;
                return;
              }
              loadedRuns.push(await readRunFile(path.join(outDir, 'run.json')));
            }
            finalRun = mergeWritebackRuns(loadedRuns, WRITEBACK_PACK);
            await fs.mkdir(outDir, { recursive: true });
            await fs.writeFile(
              path.join(outDir, 'run.json'),
              `${JSON.stringify(finalRun, null, 2)}\n`,
              'utf8',
            );
            console.log(
              `[writeback] loaded ${finalRun.cases.length} record(s) across arms=${finalRun.arms.join(',')} for judging`,
            );
          } else {
            const arms = parseWritebackArms(opts.arms);
            const branches = opts.branches ? parseWritebackBranches(opts.branches) : undefined;
            for (const arm of arms) {
              const armBranches = branches ?? defaultBranchesForArm(arm);
              for (const b of armBranches) {
                assertValidArmBranch(arm, b);
              }
            }

            // Load and validate --merge-run inputs BEFORE native execution so checkpoints
            // cannot clobber input files and invalid external runs fail before paid calls.
            const externalRuns: WritebackRunFile[] = [];
            if (opts.mergeRun.length > 0) {
              const outRunPath = path.join(outDir, 'run.json');
              const outPartialPath = path.join(outDir, 'run.partial.json');
              for (const p of opts.mergeRun) {
                const resolved = path.resolve(p);
                if (resolved === outRunPath || resolved === outPartialPath) {
                  console.error(
                    `[writeback] --merge-run '${p}' resolves to the output checkpoint path '${resolved}'; choose a distinct --out directory so merge inputs are preserved`,
                  );
                  process.exitCode = 2;
                  return;
                }
                externalRuns.push(await readRunFile(resolved));
              }
              mergeWritebackRuns(externalRuns, WRITEBACK_PACK);
            }

            console.log(
              `[writeback] starting run: model=${opts.model} arms=${arms.join(',')} branches=${branches ? branches.join(',') : 'default'} out=${outDir}`,
            );

            const nativeRun = await runWritebackBenchmark({
              pack: WRITEBACK_PACK,
              model: opts.model,
              embedderModel: cleanEmbedder,
              arms,
              branches,
              caseIds: opts.cases,
              limit: opts.limit,
              outDir,
              openaiCapUsd: opts.openaiCapUsd,
              onProgress: ({
                completed,
                total,
                arm,
                branch,
                caseId,
                session2LatencyMs,
                session3LatencyMs,
                guardrailTriggered,
                guardrailSanitized,
              }) => {
                const flag = guardrailSanitized
                  ? ' [sanitized]'
                  : guardrailTriggered
                    ? ' [triggered]'
                    : '';
                console.log(
                  `[writeback] [${completed}/${total}] ${arm}/${branch}/${caseId} s2=${session2LatencyMs}ms s3=${session3LatencyMs}ms${flag}`,
                );
              },
            });

            subjectSpendThisInvocation = nativeRun.costs.totalUsd;

            if (externalRuns.length > 0) {
              finalRun = mergeWritebackRuns([nativeRun, ...externalRuns], WRITEBACK_PACK);
              await fs.writeFile(
                path.join(outDir, 'run.json'),
                `${JSON.stringify(finalRun, null, 2)}\n`,
                'utf8',
              );
              console.log(
                `[writeback] merged ${externalRuns.length} external run(s) -> ${finalRun.cases.length} total records across arms=${finalRun.arms.join(',')}`,
              );
            } else {
              finalRun = nativeRun;
            }

            console.log(
              `[writeback] subject phase complete: ${finalRun.cases.length} records, spend=$${finalRun.costs.totalUsd.toFixed(4)}`,
            );
          }

          if (!willJudge) {
            return;
          }

          const remainingOpenaiCap =
            opts.openaiCapUsd !== undefined
              ? Math.max(0, opts.openaiCapUsd - subjectSpendThisInvocation)
              : undefined;

          const judgements = await judgeWritebackRun({
            pack: WRITEBACK_PACK,
            run: finalRun,
            outDir,
            openaiModel: opts.judgeOpenaiModel,
            anthropicModel: opts.judgeAnthropicModel,
            openaiCapUsd: remainingOpenaiCap,
            anthropicCapUsd: opts.anthropicCapUsd,
            seatCallers,
            onProgress: ({ provider, completed, total, arm, branch, caseId, stage, verdict }) => {
              console.log(
                `[writeback] judge(${provider}) [${completed}/${total}] ${arm}/${branch}/${caseId}/${stage} -> ${verdict ?? 'ungraded'}`,
              );
            },
          });

          const summary = buildWritebackSummary(WRITEBACK_PACK, finalRun, judgements);
          const { summaryPath, receiptPath, markdownPath } = await writeWritebackReport(
            outDir,
            WRITEBACK_PACK,
            finalRun,
            judgements,
            summary,
          );
          console.log(`[writeback] wrote ${summaryPath}`);
          console.log(`[writeback] wrote ${receiptPath}`);
          console.log(`[writeback] wrote ${markdownPath}`);

          const fatalSeat = judgements.seats.find(
            (s) => s.stopped?.reason === 'setup-fault' || s.stopped?.reason === 'model',
          );
          if (fatalSeat?.stopped) {
            console.error(
              `[writeback] ${fatalSeat.seat.provider} judge stopped (${fatalSeat.stopped.reason}): ${fatalSeat.stopped.message}`,
            );
            process.exitCode = 2;
          }
        } catch (err: unknown) {
          if (err instanceof SetupFaultError) {
            console.error(`[writeback] setup fault: ${err.message}`);
            process.exitCode = 2;
            return;
          }
          throw err;
        } finally {
          await resetGmiDriver();
        }
      },
    );

  return program;
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  createWritebackProgram()
    .parseAsync(process.argv)
    .catch((err: unknown) => {
      console.error(`[writeback] ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
}
