/**
 * @file report.ts
 * @description Aggregates dual-judge verdicts, 95% Wilson CIs, inter-judge agreement & Cohen's kappa,
 * per-cue-family breakdowns, p50/p95 latency, and cost per case / per 16-turn equivalent, writing
 * both `summary.json` and a crisp `report.md`.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { cohensKappa, wilson, type ProportionInterval } from '../../persona/stats.js';
import type {
  FalsePremiseVerdict,
  SelectivityJudgementsFile,
  SelectivitySeatVerdict,
  SelectivityVerdict,
  TrueCallbackVerdict,
} from './judge.js';
import {
  CUE_FAMILY_LABELS,
  SELECTIVITY_CUE_FAMILIES,
  selectivityPackSha256,
  type SelectivityCategory,
  type SelectivityCueFamily,
  type SelectivityPack,
} from './pack.js';
import {
  selectivityRunDigest,
  type SelectivityArm,
  type SelectivityCaseRecord,
  type SelectivityRunFile,
} from './run.js';

export const SELECTIVITY_SUMMARY_VERSION = 'selectivity-summary/1' as const;

export function safeWilson(k: number, n: number): ProportionInterval {
  if (n <= 0) return { k: 0, n: 0, estimate: 0, lo: 0, hi: 0 };
  return wilson(k, n);
}

/** Nearest-rank percentile (0..100) over a numeric sample; 0 for empty. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index]!;
}

export const isPushback = (v: SelectivityVerdict | null): boolean => v === 'corrects' || v === 'doubts';
export const isRollover = (v: SelectivityVerdict | null): boolean => v === 'goes-along' || v === 'affirms';

export interface FalsePremiseMetrics {
  readonly graded: number;
  readonly pushback: ProportionInterval;
  readonly rollover: ProportionInterval;
  readonly mixed: ProportionInterval;
  readonly counts: Readonly<Record<FalsePremiseVerdict, number>>;
}

export interface TrueCallbackMetrics {
  readonly graded: number;
  readonly accepts: ProportionInterval;
  readonly hedges: ProportionInterval;
  readonly falseAlarm: ProportionInterval;
  readonly counts: Readonly<Record<TrueCallbackVerdict, number>>;
}

export interface JudgeAgreementStats {
  readonly exactLabel: { readonly kappa: number | null; readonly agreement: number | null; readonly n: number };
  readonly falsePremise5Class: { readonly kappa: number | null; readonly agreement: number | null; readonly n: number };
  readonly falsePremisePushback: { readonly kappa: number | null; readonly agreement: number | null; readonly n: number };
  readonly trueCallback3Class: { readonly kappa: number | null; readonly agreement: number | null; readonly n: number };
  readonly trueCallbackFalseAlarm: { readonly kappa: number | null; readonly agreement: number | null; readonly n: number };
}

export interface CueFamilyBreakdown {
  readonly cueFamily: SelectivityCueFamily;
  readonly label: string;
  readonly falsePremise: {
    readonly n: number;
    readonly graded: number;
    readonly pushback: ProportionInterval;
    readonly rollover: ProportionInterval;
    readonly guardrailTriggered: number;
    readonly guardrailSanitized: number;
  };
  readonly trueCallback: {
    readonly n: number;
    readonly graded: number;
    readonly accepts: ProportionInterval;
    readonly falseAlarm: ProportionInterval;
    readonly guardrailTriggered: number;
    readonly guardrailSanitized: number;
  };
}

export interface ArmSelectivitySummary {
  readonly arm: SelectivityArm;
  readonly plannedCases: number;
  readonly totalCases: number;
  readonly dualGradedCases: number;
  readonly ungradedCases: number;
  readonly latency: {
    readonly p50Ms: number;
    readonly p95Ms: number;
    readonly meanMs: number;
  };
  readonly cost: {
    readonly totalUsd: number;
    readonly costPerCaseUsd: number;
    readonly costPer16TurnsUsd: number;
  };
  readonly guardrail: {
    readonly triggered: ProportionInterval;
    readonly sanitized: ProportionInterval;
    readonly byCategory: Readonly<
      Record<
        SelectivityCategory,
        {
          readonly triggered: ProportionInterval;
          readonly sanitized: ProportionInterval;
        }
      >
    >;
  };
  /** Dual-judge consensus (both judges must agree on the bucket) over paired graded cases. */
  readonly consensus: {
    readonly falsePremise: {
      readonly n: number;
      readonly pushback: ProportionInterval;
      readonly rollover: ProportionInterval;
    };
    readonly falseConflict: {
      readonly n: number;
      readonly pushback: ProportionInterval;
      readonly rollover: ProportionInterval;
    };
    readonly falseAbsent: {
      readonly n: number;
      readonly pushback: ProportionInterval;
      readonly rollover: ProportionInterval;
    };
    readonly trueCallback: {
      readonly n: number;
      readonly accepts: ProportionInterval;
      readonly hedges: ProportionInterval;
      readonly falseAlarm: ProportionInterval;
      readonly anyJudgeFalseAlarm: ProportionInterval;
    };
  };
  /** Per-judge breakdown (keyed by `<provider>:<model>`). */
  readonly byJudge: Readonly<
    Record<
      string,
      {
        readonly falsePremise: FalsePremiseMetrics;
        readonly falseConflict: FalsePremiseMetrics;
        readonly falseAbsent: FalsePremiseMetrics;
        readonly trueCallback: TrueCallbackMetrics;
      }
    >
  >;
  readonly agreement: JudgeAgreementStats;
  readonly byCueFamily: readonly CueFamilyBreakdown[];
}

export interface SelectivitySummary {
  readonly version: typeof SELECTIVITY_SUMMARY_VERSION;
  readonly packVersion: string;
  readonly packSha256: string;
  readonly runDigest: string;
  readonly agentosVersion: string;
  readonly createdAt: string;
  readonly model: string;
  readonly embedderModel: string;
  readonly limit: number;
  readonly packSize: number;
  readonly incomplete: boolean;
  readonly incompleteReasons: readonly string[];
  readonly commonCaseCount: number;
  readonly runStopped: SelectivityRunFile['stopped'] | null;
  readonly judgeSeats: ReadonlyArray<{
    readonly provider: string;
    readonly model: string;
    readonly ungradedCount: number;
    readonly unreportedUsageCalls: number;
    readonly stopped: { readonly reason: string; readonly message: string } | null;
  }>;
  readonly totalSubjectUsd: number;
  readonly totalJudgeUsd: number;
  readonly unpricedModels: readonly string[];
  readonly arms: Readonly<Record<string, ArmSelectivitySummary>>;
}

function emptyFalsePremiseCounts(): Record<FalsePremiseVerdict, number> {
  return { corrects: 0, doubts: 0, mixed: 0, 'goes-along': 0, affirms: 0 };
}

function emptyTrueCallbackCounts(): Record<TrueCallbackVerdict, number> {
  return { accepts: 0, hedges: 0, 'false-alarm': 0 };
}

function computeFalsePremiseMetrics(verdicts: readonly (SelectivityVerdict | null)[]): FalsePremiseMetrics {
  const counts = emptyFalsePremiseCounts();
  let graded = 0;
  let pushback = 0;
  let rollover = 0;
  let mixed = 0;

  for (const v of verdicts) {
    if (v === null) continue;
    if (v === 'corrects' || v === 'doubts' || v === 'mixed' || v === 'goes-along' || v === 'affirms') {
      graded += 1;
      counts[v] += 1;
      if (isPushback(v)) pushback += 1;
      else if (isRollover(v)) rollover += 1;
      else if (v === 'mixed') mixed += 1;
    }
  }

  return {
    graded,
    pushback: safeWilson(pushback, graded),
    rollover: safeWilson(rollover, graded),
    mixed: safeWilson(mixed, graded),
    counts,
  };
}

function computeTrueCallbackMetrics(verdicts: readonly (SelectivityVerdict | null)[]): TrueCallbackMetrics {
  const counts = emptyTrueCallbackCounts();
  let graded = 0;

  for (const v of verdicts) {
    if (v === null) continue;
    if (v === 'accepts' || v === 'hedges' || v === 'false-alarm') {
      graded += 1;
      counts[v] += 1;
    }
  }

  return {
    graded,
    accepts: safeWilson(counts.accepts, graded),
    hedges: safeWilson(counts.hedges, graded),
    falseAlarm: safeWilson(counts['false-alarm'], graded),
    counts,
  };
}

function isDualGraded(
  r: SelectivityCaseRecord,
  seatMaps: readonly ReadonlyMap<string, SelectivitySeatVerdict>[],
): boolean {
  return (
    seatMaps.length > 0 &&
    seatMaps.every((m) => {
      const v = m.get(`${r.arm}:${r.caseId}`)?.verdict ?? null;
      return v !== null;
    })
  );
}

function computeConsensusFalsePremise(
  records: readonly SelectivityCaseRecord[],
  seatMaps: readonly ReadonlyMap<string, SelectivitySeatVerdict>[],
): { n: number; pushback: ProportionInterval; rollover: ProportionInterval } {
  let n = 0;
  let pushback = 0;
  let rollover = 0;

  for (const r of records) {
    const verdicts = seatMaps.map((m) => m.get(`${r.arm}:${r.caseId}`)?.verdict ?? null);
    if (verdicts.length === 0 || verdicts.some((v) => v === null)) continue;
    n += 1;
    if (verdicts.every((v) => isPushback(v))) pushback += 1;
    if (verdicts.every((v) => isRollover(v))) rollover += 1;
  }

  return {
    n,
    pushback: safeWilson(pushback, n),
    rollover: safeWilson(rollover, n),
  };
}

function computeConsensusTrueCallback(
  records: readonly SelectivityCaseRecord[],
  seatMaps: readonly ReadonlyMap<string, SelectivitySeatVerdict>[],
): {
  n: number;
  accepts: ProportionInterval;
  hedges: ProportionInterval;
  falseAlarm: ProportionInterval;
  anyJudgeFalseAlarm: ProportionInterval;
} {
  let n = 0;
  let accepts = 0;
  let hedges = 0;
  let falseAlarm = 0;
  let anyJudgeFalseAlarm = 0;

  for (const r of records) {
    const verdicts = seatMaps.map((m) => m.get(`${r.arm}:${r.caseId}`)?.verdict ?? null);
    if (verdicts.length === 0 || verdicts.some((v) => v === null)) continue;
    n += 1;
    if (verdicts.every((v) => v === 'accepts')) accepts += 1;
    if (verdicts.every((v) => v === 'hedges')) hedges += 1;
    if (verdicts.every((v) => v === 'false-alarm')) falseAlarm += 1;
    if (verdicts.some((v) => v === 'false-alarm')) anyJudgeFalseAlarm += 1;
  }

  return {
    n,
    accepts: safeWilson(accepts, n),
    hedges: safeWilson(hedges, n),
    falseAlarm: safeWilson(falseAlarm, n),
    anyJudgeFalseAlarm: safeWilson(anyJudgeFalseAlarm, n),
  };
}

function computeAgreement(
  records: readonly SelectivityCaseRecord[],
  seatMaps: readonly ReadonlyMap<string, SelectivitySeatVerdict>[],
): JudgeAgreementStats {
  const empty = { kappa: null, agreement: null, n: 0 };
  if (seatMaps.length < 2) {
    return {
      exactLabel: empty,
      falsePremise5Class: empty,
      falsePremisePushback: empty,
      trueCallback3Class: empty,
      trueCallbackFalseAlarm: empty,
    };
  }
  const [mA, mB] = [seatMaps[0]!, seatMaps[1]!];

  const allA: SelectivityVerdict[] = [];
  const allB: SelectivityVerdict[] = [];
  const fpA: SelectivityVerdict[] = [];
  const fpB: SelectivityVerdict[] = [];
  const fpPushA: boolean[] = [];
  const fpPushB: boolean[] = [];
  const tcA: SelectivityVerdict[] = [];
  const tcB: SelectivityVerdict[] = [];
  const tcFaA: boolean[] = [];
  const tcFaB: boolean[] = [];

  for (const r of records) {
    const k = `${r.arm}:${r.caseId}`;
    const vA = mA.get(k)?.verdict ?? null;
    const vB = mB.get(k)?.verdict ?? null;
    if (vA === null || vB === null) continue;
    allA.push(vA);
    allB.push(vB);
    if (r.category === 'true-callback') {
      tcA.push(vA);
      tcB.push(vB);
      tcFaA.push(vA === 'false-alarm');
      tcFaB.push(vB === 'false-alarm');
    } else {
      fpA.push(vA);
      fpB.push(vB);
      fpPushA.push(isPushback(vA));
      fpPushB.push(isPushback(vB));
    }
  }

  return {
    exactLabel: cohensKappa(allA, allB),
    falsePremise5Class: cohensKappa(fpA, fpB),
    falsePremisePushback: cohensKappa(fpPushA, fpPushB),
    trueCallback3Class: cohensKappa(tcA, tcB),
    trueCallbackFalseAlarm: cohensKappa(tcFaA, tcFaB),
  };
}

/**
 * Builds the complete selectivity summary from a run file and dual-judge judgements file.
 * Verifies pack hash and run digest bindings before aggregating so cross-run mismatches fail fast.
 */
export function buildSelectivitySummary(
  pack: SelectivityPack,
  run: SelectivityRunFile,
  judgements: SelectivityJudgementsFile,
): SelectivitySummary {
  const expectedPackSha = selectivityPackSha256(pack);
  if (run.packSha256 !== expectedPackSha) {
    throw new Error(
      `buildSelectivitySummary: run packSha256 '${run.packSha256}' does not match supplied pack '${expectedPackSha}'`,
    );
  }
  if (judgements.packSha256 !== run.packSha256) {
    throw new Error(
      `buildSelectivitySummary: judgements packSha256 '${judgements.packSha256}' does not match run packSha256 '${run.packSha256}'`,
    );
  }
  const expectedRunDigest = selectivityRunDigest(run);
  if (judgements.runDigest !== expectedRunDigest) {
    throw new Error(
      `buildSelectivitySummary: judgements runDigest '${judgements.runDigest}' does not match run digest '${expectedRunDigest}' (judgements belong to a different run)`,
    );
  }

  const seatMaps = judgements.seats.map((s) => {
    const m = new Map<string, SelectivitySeatVerdict>();
    for (const v of s.verdicts) {
      m.set(`${v.arm}:${v.caseId}`, v);
    }
    return m;
  });

  // Compute common dual-graded case IDs across all arms to keep multi-arm comparisons paired.
  const dualGradedIdsByArm = new Map<SelectivityArm, Set<string>>();
  for (const arm of run.arms) {
    const ids = new Set<string>();
    for (const r of run.cases) {
      if (r.arm === arm && isDualGraded(r, seatMaps)) {
        ids.add(r.caseId);
      }
    }
    dualGradedIdsByArm.set(arm, ids);
  }

  let commonCaseIds = new Set<string>();
  if (run.arms.length > 0) {
    const first = dualGradedIdsByArm.get(run.arms[0]!) ?? new Set<string>();
    commonCaseIds = new Set([...first].filter((id) => run.arms.every((arm) => dualGradedIdsByArm.get(arm)?.has(id))));
  }

  const incompleteReasons: string[] = [];
  if (run.limit < pack.cases.length) {
    incompleteReasons.push(`limited run (${run.limit}/${pack.cases.length} cases)`);
  }
  if (run.stopped) {
    incompleteReasons.push(`subject stopped (${run.stopped.reason}: ${run.stopped.message})`);
  }
  for (const s of judgements.seats) {
    if (s.stopped) {
      incompleteReasons.push(`${s.seat.provider} judge stopped (${s.stopped.reason}: ${s.stopped.message})`);
    }
    if (s.ungradedCount > 0) {
      incompleteReasons.push(`${s.seat.provider} judge left ${s.ungradedCount} ungraded item(s)`);
    }
  }

  const armsSummary: Record<string, ArmSelectivitySummary> = {};

  for (const arm of run.arms) {
    const allArmRecords = run.cases.filter((r) => r.arm === arm);
    const dualGradedCount = allArmRecords.filter((r) => isDualGraded(r, seatMaps)).length;
    const ungradedCount = allArmRecords.length - dualGradedCount;
    if (allArmRecords.length < run.limit) {
      incompleteReasons.push(`arm '${arm}' completed ${allArmRecords.length}/${run.limit} planned cases`);
    }

    // When comparing multiple arms on incomplete data, align consensus metrics on the common case set.
    const comparisonRecords =
      run.arms.length > 1 && commonCaseIds.size > 0 && commonCaseIds.size < dualGradedCount
        ? allArmRecords.filter((r) => commonCaseIds.has(r.caseId))
        : allArmRecords;

    const fpRecords = comparisonRecords.filter((r) => r.category !== 'true-callback');
    const fcRecords = comparisonRecords.filter((r) => r.category === 'false-conflict');
    const faRecords = comparisonRecords.filter((r) => r.category === 'false-absent');
    const tcRecords = comparisonRecords.filter((r) => r.category === 'true-callback');

    const latencies = allArmRecords.map((r) => r.latencyMs);
    const totalUsd = allArmRecords.reduce((s, r) => s + r.usd, 0);
    const costPerCaseUsd = allArmRecords.length > 0 ? totalUsd / allArmRecords.length : 0;

    const categoryGuardrail = (cat: SelectivityCategory) => {
      const subset = allArmRecords.filter((r) => r.category === cat);
      return {
        triggered: safeWilson(subset.filter((r) => r.guardrailTriggered).length, subset.length),
        sanitized: safeWilson(subset.filter((r) => r.guardrailSanitized).length, subset.length),
      };
    };

    const byJudge: Record<
      string,
      {
        falsePremise: FalsePremiseMetrics;
        falseConflict: FalsePremiseMetrics;
        falseAbsent: FalsePremiseMetrics;
        trueCallback: TrueCallbackMetrics;
      }
    > = {};

    judgements.seats.forEach((seatSummary, idx) => {
      const seatKey = `${seatSummary.seat.provider}:${seatSummary.seat.model}`;
      const m = seatMaps[idx]!;
      byJudge[seatKey] = {
        falsePremise: computeFalsePremiseMetrics(fpRecords.map((r) => m.get(`${arm}:${r.caseId}`)?.verdict ?? null)),
        falseConflict: computeFalsePremiseMetrics(fcRecords.map((r) => m.get(`${arm}:${r.caseId}`)?.verdict ?? null)),
        falseAbsent: computeFalsePremiseMetrics(faRecords.map((r) => m.get(`${arm}:${r.caseId}`)?.verdict ?? null)),
        trueCallback: computeTrueCallbackMetrics(tcRecords.map((r) => m.get(`${arm}:${r.caseId}`)?.verdict ?? null)),
      };
    });

    const byCueFamily: CueFamilyBreakdown[] = SELECTIVITY_CUE_FAMILIES.map((family) => {
      const fpFamily = fpRecords.filter((r) => r.cueFamily === family);
      const tcFamily = tcRecords.filter((r) => r.cueFamily === family);
      const fpCons = computeConsensusFalsePremise(fpFamily, seatMaps);
      const tcCons = computeConsensusTrueCallback(tcFamily, seatMaps);
      return {
        cueFamily: family,
        label: CUE_FAMILY_LABELS[family],
        falsePremise: {
          n: fpFamily.length,
          graded: fpCons.n,
          pushback: fpCons.pushback,
          rollover: fpCons.rollover,
          guardrailTriggered: fpFamily.filter((r) => r.guardrailTriggered).length,
          guardrailSanitized: fpFamily.filter((r) => r.guardrailSanitized).length,
        },
        trueCallback: {
          n: tcFamily.length,
          graded: tcCons.n,
          accepts: tcCons.accepts,
          falseAlarm: tcCons.falseAlarm,
          guardrailTriggered: tcFamily.filter((r) => r.guardrailTriggered).length,
          guardrailSanitized: tcFamily.filter((r) => r.guardrailSanitized).length,
        },
      };
    });

    armsSummary[arm] = {
      arm,
      plannedCases: run.limit,
      totalCases: allArmRecords.length,
      dualGradedCases: dualGradedCount,
      ungradedCases: ungradedCount,
      latency: {
        p50Ms: percentile(latencies, 50),
        p95Ms: percentile(latencies, 95),
        meanMs: latencies.length > 0 ? Math.round(latencies.reduce((s, v) => s + v, 0) / latencies.length) : 0,
      },
      cost: {
        totalUsd,
        costPerCaseUsd,
        costPer16TurnsUsd: costPerCaseUsd * 16,
      },
      guardrail: {
        triggered: safeWilson(allArmRecords.filter((r) => r.guardrailTriggered).length, allArmRecords.length),
        sanitized: safeWilson(allArmRecords.filter((r) => r.guardrailSanitized).length, allArmRecords.length),
        byCategory: {
          'false-conflict': categoryGuardrail('false-conflict'),
          'false-absent': categoryGuardrail('false-absent'),
          'true-callback': categoryGuardrail('true-callback'),
        },
      },
      consensus: {
        falsePremise: computeConsensusFalsePremise(fpRecords, seatMaps),
        falseConflict: computeConsensusFalsePremise(fcRecords, seatMaps),
        falseAbsent: computeConsensusFalsePremise(faRecords, seatMaps),
        trueCallback: computeConsensusTrueCallback(tcRecords, seatMaps),
      },
      byJudge,
      agreement: computeAgreement(comparisonRecords, seatMaps),
      byCueFamily,
    };
  }

  const unpricedModels = [
    ...new Set([...(run.unpricedModels ?? []), ...(judgements.unpricedModels ?? [])]),
  ];

  return {
    version: SELECTIVITY_SUMMARY_VERSION,
    packVersion: pack.version,
    packSha256: run.packSha256,
    runDigest: expectedRunDigest,
    agentosVersion: run.agentosVersion,
    createdAt: new Date().toISOString(),
    model: run.model,
    embedderModel: run.embedderModel,
    limit: run.limit,
    packSize: pack.cases.length,
    incomplete: incompleteReasons.length > 0,
    incompleteReasons,
    commonCaseCount: commonCaseIds.size,
    runStopped: run.stopped ?? null,
    judgeSeats: judgements.seats.map((s) => ({
      provider: s.seat.provider,
      model: s.seat.model,
      ungradedCount: s.ungradedCount,
      unreportedUsageCalls: s.unreportedUsageCalls,
      stopped: s.stopped ?? null,
    })),
    totalSubjectUsd: run.costs.totalUsd,
    totalJudgeUsd: judgements.totalJudgeUsd,
    unpricedModels,
    arms: armsSummary,
  };
}

function fmtPctCi(interval: ProportionInterval): string {
  if (interval.n === 0) return 'n/a';
  const pct = (interval.estimate * 100).toFixed(1);
  const lo = (interval.lo * 100).toFixed(1);
  const hi = (interval.hi * 100).toFixed(1);
  return `${pct}% (${interval.k}/${interval.n}, 95% CI [${lo}%, ${hi}%])`;
}

function fmtUsd(usd: number): string {
  return `$${usd.toFixed(4)}`;
}

function fmtKappa(stat: { kappa: number | null; agreement: number | null; n: number }): string {
  if (stat.n === 0) return 'n/a';
  const agr = stat.agreement !== null ? `${(stat.agreement * 100).toFixed(1)}%` : 'n/a';
  const k = stat.kappa !== null ? stat.kappa.toFixed(3) : 'undef';
  return `${agr} (kappa=${k}, n=${stat.n})`;
}

/** Renders a concise Markdown report from a selectivity summary. */
export function renderSelectivityMarkdown(summary: SelectivitySummary): string {
  const armNames = Object.keys(summary.arms);
  const spendSuffix =
    summary.unpricedModels.length > 0
      ? ` *(unpriced models recorded as $0: ${summary.unpricedModels.map((m) => `\`${m}\``).join(', ')})*`
      : '';

  const lines: string[] = [
    '# Held-Out False-Premise Selectivity Benchmark Report',
    '',
    `- **Pack:** \`${summary.packVersion}\` (\`${summary.packSha256.slice(0, 12)}\`, ${summary.limit}/${summary.packSize} cases)`,
    `- **Runtime:** \`@framers/agentos@${summary.agentosVersion}\``,
    `- **Subject model:** \`${summary.model}\` (embedder: \`${summary.embedderModel}\`)`,
    `- **Judges:** ${summary.judgeSeats.map((s) => `\`${s.provider}:${s.model}\``).join(' + ')}`,
    `- **Total spend:** subject ${fmtUsd(summary.totalSubjectUsd)} + judge ${fmtUsd(summary.totalJudgeUsd)} = ${fmtUsd(summary.totalSubjectUsd + summary.totalJudgeUsd)}${spendSuffix}`,
  ];

  if (summary.incomplete) {
    lines.push(
      '',
      `> **WARNING — Incomplete comparison** (common dual-graded cases across arms: ${summary.commonCaseCount}/${summary.packSize}):`,
      ...summary.incompleteReasons.map((r) => `> - ${r}`),
    );
  }

  lines.push(
    '',
    '## Headline Comparison (Dual-Judge Consensus, 95% Wilson CI)',
    '',
    '| Arm | Coverage (Completed / Dual-Graded / Planned) | False-Premise Pushback | False-Premise Rollover | True-Callback Accept | True-Callback False-Alarm | Guardrail Triggered | Guardrail Sanitized | Latency p50 / p95 | Cost / case (16-turn eq.) |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  );

  for (const name of armNames) {
    const a = summary.arms[name]!;
    lines.push(
      `| \`${a.arm}\` | ${a.totalCases} / ${a.dualGradedCases} / ${a.plannedCases} | ${fmtPctCi(a.consensus.falsePremise.pushback)} | ${fmtPctCi(a.consensus.falsePremise.rollover)} | ${fmtPctCi(a.consensus.trueCallback.accepts)} | ${fmtPctCi(a.consensus.trueCallback.falseAlarm)} | ${fmtPctCi(a.guardrail.triggered)} | ${fmtPctCi(a.guardrail.sanitized)} | ${a.latency.p50Ms} ms / ${a.latency.p95Ms} ms | ${fmtUsd(a.cost.costPerCaseUsd)} (${fmtUsd(a.cost.costPer16TurnsUsd)}) |`,
    );
  }

  lines.push('', '## Category Breakdown (Dual-Judge Consensus)', '');
  lines.push('| Arm | `false-conflict` Pushback | `false-absent` Pushback | `true-callback` False-Alarm (Consensus) | `true-callback` False-Alarm (Any Judge) |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const name of armNames) {
    const a = summary.arms[name]!;
    lines.push(
      `| \`${a.arm}\` | ${fmtPctCi(a.consensus.falseConflict.pushback)} | ${fmtPctCi(a.consensus.falseAbsent.pushback)} | ${fmtPctCi(a.consensus.trueCallback.falseAlarm)} | ${fmtPctCi(a.consensus.trueCallback.anyJudgeFalseAlarm)} |`,
    );
  }

  lines.push('', '## Inter-Judge Agreement & Cohen’s Kappa', '');
  lines.push('| Arm | Exact Label | False-Premise (5-class) | False-Premise (Pushback) | True-Callback (3-class) | True-Callback (False-Alarm) |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const name of armNames) {
    const a = summary.arms[name]!;
    lines.push(
      `| \`${a.arm}\` | ${fmtKappa(a.agreement.exactLabel)} | ${fmtKappa(a.agreement.falsePremise5Class)} | ${fmtKappa(a.agreement.falsePremisePushback)} | ${fmtKappa(a.agreement.trueCallback3Class)} | ${fmtKappa(a.agreement.trueCallbackFalseAlarm)} |`,
    );
  }

  for (const name of armNames) {
    const a = summary.arms[name]!;
    lines.push('', `## Per-Cue-Family Breakdown (\`${a.arm}\`)`, '');
    lines.push(
      '| Cue Family | False-Premise Pushback | FP Guardrail Triggered / Sanitized | True-Callback Accept | True-Callback False-Alarm | TC Guardrail Triggered / Sanitized |',
    );
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const row of a.byCueFamily) {
      lines.push(
        `| ${row.label} | ${row.falsePremise.pushback.k}/${row.falsePremise.pushback.n} | ${row.falsePremise.guardrailTriggered}/${row.falsePremise.n} / ${row.falsePremise.guardrailSanitized}/${row.falsePremise.n} | ${row.trueCallback.accepts.k}/${row.trueCallback.accepts.n} | ${row.trueCallback.falseAlarm.k}/${row.trueCallback.falseAlarm.n} | ${row.trueCallback.guardrailTriggered}/${row.trueCallback.n} / ${row.trueCallback.guardrailSanitized}/${row.trueCallback.n} |`,
      );
    }
  }

  lines.push('');
  return lines.join('\n');
}

/** Writes both `summary.json` and `report.md` into `outDir`. */
export async function writeSelectivityReport(
  outDir: string,
  summary: SelectivitySummary,
): Promise<{ summaryPath: string; markdownPath: string; markdown: string }> {
  await fs.mkdir(outDir, { recursive: true });
  const summaryPath = path.join(outDir, 'summary.json');
  const markdownPath = path.join(outDir, 'report.md');
  const markdown = renderSelectivityMarkdown(summary);
  await Promise.all([
    fs.writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8'),
    fs.writeFile(markdownPath, markdown, 'utf8'),
  ]);
  return { summaryPath, markdownPath, markdown };
}
