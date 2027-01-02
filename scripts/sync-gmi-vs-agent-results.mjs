#!/usr/bin/env node
/**
 * @file sync-gmi-vs-agent-results.mjs
 * @license Apache-2.0
 * @description Deterministic single-source-of-truth generator and CI drift
 * verifier for the 4-arm `GMI vs. agent()` multi-session evaluation receipt
 * (`gmi-vs-agent-eval.json`).
 *
 * Computes count-derived percentages, Wilson 95% confidence intervals,
 * pooled 4-arm inter-judge Cohen's kappa, scenario-clustered paired differences,
 * tuned-vs-unseen scenario splits, desktop (760px) and mobile compact (340px)
 * light/dark SVGs, MDX-safe Markdown tables, and the `agentos.sh` JSON summary.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const ARM_ORDER = Object.freeze([
  'gmi_full_adaptive',
  'plain_agent_dense_rag',
  'gmi_light_cognitive',
  'plain_agent_stateless',
]);

export const ARM_DISPLAY = Object.freeze({
  gmi_full_adaptive: {
    shortTitle: 'Full GMI',
    codeLabel: "gmi({ cognition: 'full' })",
    subLabel: "gmi({ cognition: 'full' })",
    isGmi: true,
    isPrimaryCandidate: true,
  },
  plain_agent_dense_rag: {
    shortTitle: 'Dense Vector RAG',
    codeLabel: 'agent() + Dense Vector RAG',
    subLabel: 'agent() + memoryProvider',
    isGmi: false,
    isPrimaryCandidate: false,
  },
  gmi_light_cognitive: {
    shortTitle: 'Light GMI',
    codeLabel: "gmi({ cognition: 'light' })",
    subLabel: "gmi({ cognition: 'light' })",
    isGmi: true,
    isPrimaryCandidate: false,
  },
  plain_agent_stateless: {
    shortTitle: 'Stateless agent()',
    codeLabel: 'Stateless agent()',
    subLabel: 'agent() without memory',
    isGmi: false,
    isPrimaryCandidate: false,
  },
});

export const TUNED_VERIFICATION_SCENARIOS = new Set([
  'sc01_polar_kayak_outfitter',
  'sc02_modular_synth_tech',
  'sc03_sourdough_mill_ops',
  'sc04_rov_tether_engineer',
]);

const T_CRIT_95 = Object.freeze({
  1: 12.706,
  2: 4.303,
  3: 3.182,
  4: 2.776,
  5: 2.571,
  6: 2.447,
  7: 2.365,
  8: 2.306,
  9: 2.262,
  10: 2.228,
  11: 2.201,
  12: 2.179,
});

function roundTo(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export function formatPct(correct, total, digits = 1) {
  if (!total || total <= 0) return (0).toFixed(digits);
  return ((correct / total) * 100).toFixed(digits);
}

/**
 * Wilson score 95% confidence interval (z = 1.959963984540054) returned in [0, 1].
 */
export function wilson(k, n, z = 1.959963984540054) {
  if (!Number.isFinite(n) || n <= 0) return [0, 0];
  const p = Math.max(0, Math.min(1, k / n));
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return [Math.max(0, center - half), Math.min(1, center + half)];
}

export function wilsonPct(k, n, digits = 1) {
  const [lo, hi] = wilson(k, n);
  return [roundTo(lo * 100, digits), roundTo(hi * 100, digits)];
}

/**
 * Cohen's kappa from 2x2 contingency counts.
 */
export function kappa({ both, onlyA, onlyB, neither }) {
  const total = both + onlyA + onlyB + neither;
  if (total <= 0) return 0;
  const po = (both + neither) / total;
  const pA1 = (both + onlyA) / total;
  const pB1 = (both + onlyB) / total;
  const pe = pA1 * pB1 + (1 - pA1) * (1 - pB1);
  if (Math.abs(1 - pe) < 1e-12) return 1;
  return (po - pe) / (1 - pe);
}

/**
 * Compute pooled inter-judge agreement and scenario-clustered paired differences
 * directly from `blindProbeAudit` rows so every statistic is count-exact.
 */
export function analyzeReceipt(receipt, options = {}) {
  if (!receipt || receipt.benchmarkId !== 'gmi-vs-agent-eval') {
    throw new Error('Invalid receipt: expected benchmarkId === "gmi-vs-agent-eval"');
  }
  const receiptUrl =
    options.receiptUrl ??
    'https://github.com/framerslab/agentos-bench/blob/master/results/2027-01/gmi-vs-agent-eval.json';
  const receiptRelPath = options.receiptRelPath ?? 'results/2027-01/gmi-vs-agent-eval.json';

  for (const armId of ARM_ORDER) {
    if (!receipt.arms?.[armId]) {
      throw new Error(`Receipt missing required arm "${armId}"`);
    }
  }

  const probeRows = Array.isArray(receipt.blindProbeAudit) ? receipt.blindProbeAudit : [];
  const expectedProbes = receipt.arms.gmi_full_adaptive.probeCount;
  if (probeRows.length !== expectedProbes) {
    throw new Error(
      `Probe audit count mismatch: blindProbeAudit has ${probeRows.length}, expected ${expectedProbes}`,
    );
  }

  let bothPass = 0;
  let onlyPrimary = 0;
  let onlySecondary = 0;
  let neitherPass = 0;

  const scenarioConsensusByArm = new Map();
  const tunedConsensus = {
    gmi_full_adaptive: { k: 0, n: 0 },
    plain_agent_dense_rag: { k: 0, n: 0 },
  };
  const unseenConsensus = {
    gmi_full_adaptive: { k: 0, n: 0 },
    plain_agent_dense_rag: { k: 0, n: 0 },
  };

  for (const probe of probeRows) {
    const scId = probe.scenarioId;
    if (!scenarioConsensusByArm.has(scId)) {
      scenarioConsensusByArm.set(scId, {
        total: 0,
        gmi_full_adaptive: 0,
        plain_agent_dense_rag: 0,
        gmi_light_cognitive: 0,
        plain_agent_stateless: 0,
      });
    }
    const scEntry = scenarioConsensusByArm.get(scId);
    scEntry.total += 1;

    const byArm = {};
    for (const cand of Object.values(probe.candidateResults ?? {})) {
      byArm[cand.armId] = cand;
      if (!ARM_ORDER.includes(cand.armId)) continue;
      if (cand.primaryPass && cand.secondaryPass) bothPass += 1;
      else if (cand.primaryPass && !cand.secondaryPass) onlyPrimary += 1;
      else if (!cand.primaryPass && cand.secondaryPass) onlySecondary += 1;
      else neitherPass += 1;
    }

    for (const armId of ARM_ORDER) {
      const res = byArm[armId];
      if (!res) {
        throw new Error(`Probe "${probe.probeId}" missing arm "${armId}"`);
      }
      const consensus = Boolean(res.primaryPass && res.secondaryPass);
      if (consensus) scEntry[armId] += 1;
      if (armId === 'gmi_full_adaptive' || armId === 'plain_agent_dense_rag') {
        const bucket = TUNED_VERIFICATION_SCENARIOS.has(scId)
          ? tunedConsensus[armId]
          : unseenConsensus[armId];
        bucket.n += 1;
        if (consensus) bucket.k += 1;
      }
    }
  }

  const totalGradedReplies = bothPass + onlyPrimary + onlySecondary + neitherPass;
  const pooledKappa = roundTo(
    kappa({ both: bothPass, onlyA: onlyPrimary, onlyB: onlySecondary, neither: neitherPass }),
    4,
  );
  const rawAgreementPct = roundTo(((bothPass + neitherPass) / totalGradedReplies) * 100, 2);

  const scenarioDiffsPct = [];
  for (const [, scEntry] of scenarioConsensusByArm.entries()) {
    const diffPct =
      ((scEntry.gmi_full_adaptive - scEntry.plain_agent_dense_rag) / scEntry.total) * 100;
    scenarioDiffsPct.push(diffPct);
  }
  const kScenarios = scenarioDiffsPct.length;
  const meanDiffPct =
    scenarioDiffsPct.reduce((acc, v) => acc + v, 0) / Math.max(1, kScenarios);
  const variance =
    kScenarios > 1
      ? scenarioDiffsPct.reduce((acc, v) => acc + (v - meanDiffPct) ** 2, 0) / (kScenarios - 1)
      : 0;
  const seDiffPct = kScenarios > 1 ? Math.sqrt(variance / kScenarios) : 0;
  const tCrit = T_CRIT_95[kScenarios - 1] ?? 1.96;
  const clusterCi95Pct = [
    roundTo(meanDiffPct - tCrit * seDiffPct, 2),
    roundTo(meanDiffPct + tCrit * seDiffPct, 2),
  ];

  const env = receipt.runtimeEnvironment ?? {};
  const gitSha =
    typeof env.agentosGitSha === 'string' && env.agentosGitSha.length >= 8
      ? env.agentosGitSha
      : null;
  const shortSha = gitSha ? gitSha.slice(0, 8) : null;
  const versionDisplay =
    env.runtimeSource === 'vendor-git-sha' && shortSha
      ? `${String(env.agentosVersion || '0.0.0')}+${shortSha}`
      : String(env.agentosVersion || '0.27.7');

  const arms = ARM_ORDER.map((armId) => {
    const raw = receipt.arms[armId];
    const disp = ARM_DISPLAY[armId];
    const n = raw.probeCount;
    const priK = raw.primaryJudge.correct;
    const secK = raw.secondaryJudge.correct;
    const conK = raw.strictDualConsensus.correct;
    return {
      armId,
      ...disp,
      scenarioCount: raw.scenarioCount,
      turnCount: raw.turnCount,
      probeCount: n,
      primaryCorrect: priK,
      primaryPct: roundTo((priK / n) * 100, 2),
      primaryPct1: formatPct(priK, n, 1),
      primaryWilson95Pct: wilsonPct(priK, n, 1),
      secondaryCorrect: secK,
      secondaryPct: roundTo((secK / n) * 100, 2),
      secondaryPct1: formatPct(secK, n, 1),
      secondaryWilson95Pct: wilsonPct(secK, n, 1),
      consensusCorrect: conK,
      consensusPct: roundTo((conK / n) * 100, 2),
      consensusPct1: formatPct(conK, n, 1),
      consensusWilson95Pct: wilsonPct(conK, n, 1),
      latencyMeanMs: Math.round(raw.latencyMs.mean),
      latencyMeanSec: (raw.latencyMs.mean / 1000).toFixed(2),
      latencyP50Ms: Math.round(raw.latencyMs.p50),
      latencyP50Sec: (raw.latencyMs.p50 / 1000).toFixed(2),
      latencyP95Ms: Math.round(raw.latencyMs.p95),
      usdPerTurn: Number(raw.cost.usdPerTurn),
      usdPerConversation: Number(raw.cost.usdPerConversation),
      totalRuntimeUsd: Number(raw.cost.totalRuntimeUsd),
      byAxis: raw.byAxis,
    };
  });

  const rankedArms = [...arms].sort(
    (a, b) =>
      b.consensusCorrect - a.consensusCorrect ||
      b.primaryCorrect - a.primaryCorrect ||
      b.secondaryCorrect - a.secondaryCorrect ||
      a.usdPerTurn - b.usdPerTurn,
  );

  const byId = Object.fromEntries(arms.map((a) => [a.armId, a]));
  const full = byId.gmi_full_adaptive;
  const light = byId.gmi_light_cognitive;
  const dense = byId.plain_agent_dense_rag;

  const deltaFullVsDenseConsensusPp = roundTo(
    ((full.consensusCorrect - dense.consensusCorrect) / full.probeCount) * 100,
    2,
  );
  const deltaFullVsLightConsensusPp = roundTo(
    ((full.consensusCorrect - light.consensusCorrect) / full.probeCount) * 100,
    2,
  );
  const deltaFullVsDenseUsdPerTurn = roundTo(full.usdPerTurn - dense.usdPerTurn, 6);

  const pw = receipt.pairwiseGmiFullVsDenseRag;
  const pwPri = pw.primaryJudge;
  const pwSec = pw.secondaryJudge;

  const pairwisePrimaryByAxis = {};
  for (const item of pw.items ?? []) {
    if (!pairwisePrimaryByAxis[item.axis]) {
      pairwisePrimaryByAxis[item.axis] = { gmiWins: 0, denseWins: 0, ties: 0 };
    }
    if (item.primary?.winner === 'arm_a') pairwisePrimaryByAxis[item.axis].gmiWins += 1;
    else if (item.primary?.winner === 'arm_b') pairwisePrimaryByAxis[item.axis].denseWins += 1;
    else pairwisePrimaryByAxis[item.axis].ties += 1;
  }

  const intervalExcludesZero = clusterCi95Pct[0] > 0 || clusterCi95Pct[1] < 0;
  const unseenSameDirection =
    unseenConsensus.gmi_full_adaptive.n === 0 ||
    (unseenConsensus.gmi_full_adaptive.k - unseenConsensus.plain_agent_dense_rag.k) *
      (full.consensusCorrect - dense.consensusCorrect) >=
      0;

  return {
    runId: receipt.runId,
    suiteVersion: receipt.suiteVersion,
    versionDisplay,
    agentosGitSha: gitSha,
    shortSha,
    receiptUrl,
    receiptRelPath,
    matchedModel: receipt.evaluationProtocol.matchedModel,
    matchedEmbedder: receipt.evaluationProtocol.matchedEmbedder,
    primaryJudge: receipt.evaluationProtocol.primaryJudge,
    secondaryJudge: receipt.evaluationProtocol.secondaryJudge,
    scenarioCount: full.scenarioCount,
    turnsPerArm: full.turnCount,
    probesPerArm: full.probeCount,
    totalLiveTurns: full.turnCount * ARM_ORDER.length,
    isSampleSlice:
      receipt.evaluationProtocol?.suiteShape?.selectedScenarios <
      receipt.evaluationProtocol?.suiteShape?.totalAvailableScenarios,
    spendSummary: receipt.spendSummary,
    arms,
    rankedArms,
    byId,
    deltas: {
      fullVsDenseConsensusPp: deltaFullVsDenseConsensusPp,
      fullVsDenseConsensusCount: full.consensusCorrect - dense.consensusCorrect,
      fullVsLightConsensusPp: deltaFullVsLightConsensusPp,
      fullVsLightConsensusCount: full.consensusCorrect - light.consensusCorrect,
      fullVsDenseUsdPerTurn: deltaFullVsDenseUsdPerTurn,
      scenarioClusterMeanPp: roundTo(meanDiffPct, 2),
      scenarioClusterCi95Pp: clusterCi95Pct,
      statisticallyClearLead: Boolean(
        intervalExcludesZero && deltaFullVsDenseConsensusPp > 0 && unseenSameDirection,
      ),
      tunedSplit: tunedConsensus,
      unseenSplit: unseenConsensus,
    },
    pooledAgreement: {
      totalGradedReplies,
      bothPass,
      onlyPrimary,
      onlySecondary,
      neitherPass,
      rawAgreementPct,
      cohensKappa: pooledKappa,
    },
    pairwise: {
      primary: {
        total: pwPri.totalComparisons,
        gmiWins: pwPri.gmiFullAdaptiveWins,
        denseWins: pwPri.plainAgentDenseRagWins,
        ties: pwPri.ties,
        nonTiedCount: pwPri.nonTiedDecisionCount,
        gmiWinRatePct: roundTo(pwPri.gmiNonTiedWinRatePct, 1),
        wilson95Pct: pwPri.gmiNonTiedWilson95Pct.map((v) => roundTo(v, 1)),
      },
      secondary: {
        total: pwSec.totalComparisons,
        gmiWins: pwSec.gmiFullAdaptiveWins,
        denseWins: pwSec.plainAgentDenseRagWins,
        ties: pwSec.ties,
        nonTiedCount: pwSec.nonTiedDecisionCount,
        gmiWinRatePct: roundTo(pwSec.gmiNonTiedWinRatePct, 1),
      },
      byAxisPrimary: pairwisePrimaryByAxis,
    },
  };
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatSignedPp(pp) {
  const sign = pp > 0 ? '+' : '';
  return `${sign}${pp.toFixed(1)} pp`;
}

function formatSignedUsd(usd) {
  const sign = usd >= 0 ? '+' : '-';
  return `${sign}$${Math.abs(usd).toFixed(6)}/turn`;
}

export function renderEval4ArmSvg(analysis, { theme = 'dark', layout = 'desktop' } = {}) {
  const isDark = theme === 'dark';
  const palette = isDark
    ? {
        bg: '#0B0F19',
        border: '#1E293B',
        divider: '#1E293B',
        headerRule: '#334155',
        heading: '#FFFFFF',
        primary: '#F6FDFF',
        secondary: '#CBD5E1',
        track: '#253348',
        neutralBar: '#94A3B8',
        ciStroke: '#CBD5E1',
        gmiCardFill: '#061A17',
        gmiCardStroke: '#34D399',
        gmiBar: '#34D399',
        footerFill: '#111827',
      }
    : {
        bg: '#F8FAFC',
        border: '#CBD5E1',
        divider: '#E2E8F0',
        headerRule: '#94A3B8',
        heading: '#0F172A',
        primary: '#0F172A',
        secondary: '#334155',
        track: '#CBD5E1',
        neutralBar: '#475569',
        ciStroke: '#334155',
        gmiCardFill: '#ECFDF5',
        gmiCardStroke: '#059669',
        gmiBar: '#059669',
        footerFill: '#F1F5F9',
      };

  const sliceBadge = analysis.isSampleSlice
    ? `${analysis.scenarioCount}-scenario verification slice`
    : `${analysis.scenarioCount} three-session scenarios`;
  const titleText = 'GMI vs. agent(): Dual-Judge Accuracy and Cost per Turn';
  const subtitleText = `${sliceBadge} · ${analysis.probesPerArm} blind probes/arm · matched ${analysis.matchedModel}`;

  const descParts = [
    `${titleText}. ${subtitleText}.`,
    ...analysis.rankedArms.map(
      (a) =>
        `${a.shortTitle} (${a.subLabel}): ${a.consensusPct1}% strict dual-judge consensus (${a.consensusCorrect}/${a.probeCount}, 95% Wilson CI ${a.consensusWilson95Pct[0]}% to ${a.consensusWilson95Pct[1]}%), ${a.primaryPct1}% primary judge, ${a.secondaryPct1}% secondary judge, $${a.usdPerTurn.toFixed(6)} per turn.`,
    ),
  ];

  const topArm = analysis.rankedArms[0];
  const dense = analysis.byId.plain_agent_dense_rag;
  const full = analysis.byId.gmi_full_adaptive;
  const topVsDensePp = roundTo(
    ((topArm.consensusCorrect - dense.consensusCorrect) / analysis.probesPerArm) * 100,
    2,
  );
  const topVsDenseUsd = roundTo(topArm.usdPerTurn - dense.usdPerTurn, 6);
  const deltaLine =
    topArm.armId === 'gmi_full_adaptive'
      ? `Full GMI vs. Dense RAG: ${formatSignedPp(analysis.deltas.fullVsDenseConsensusPp)} consensus (${full.consensusCorrect}/${analysis.probesPerArm} vs. ${dense.consensusCorrect}/${analysis.probesPerArm}, ${formatSignedUsd(analysis.deltas.fullVsDenseUsdPerTurn)}) · ${formatSignedPp(analysis.deltas.fullVsLightConsensusPp)} vs. Light GMI`
      : `Top score: ${topArm.shortTitle} ${topArm.consensusPct1}% (${topArm.consensusCorrect}/${analysis.probesPerArm}, ${formatSignedPp(topVsDensePp)} vs. Dense RAG, ${formatSignedUsd(topVsDenseUsd)}) · Full GMI ${full.consensusPct1}% (${full.consensusCorrect}/${analysis.probesPerArm})`;
  const abPri = analysis.pairwise.primary;
  const abSec = analysis.pairwise.secondary;
  const abLine = `Blind position-debiased A/B (Full GMI vs. Dense RAG): ${abPri.gmiWins}W / ${abPri.denseWins}L / ${abPri.ties}T (${abPri.gmiWinRatePct.toFixed(1)}% non-tied primary) · ${abSec.gmiWins}W / ${abSec.denseWins}L / ${abSec.ties}T secondary`;

  if (layout === 'compact') {
    const W = 340;
    const H = 692;
    const barX = 20;
    const barW = 300;
    const rowsSvg = analysis.rankedArms
      .map((arm, idx) => {
        const y0 = 104 + idx * 124;
        const fillW = roundTo((arm.consensusPct / 100) * barW, 2);
        const ciX1 = roundTo(barX + (arm.consensusWilson95Pct[0] / 100) * barW, 2);
        const ciX2 = roundTo(barX + (arm.consensusWilson95Pct[1] / 100) * barW, 2);
        const isTopWinner = idx === 0 && arm.isGmi;
        const barColor = isTopWinner ? palette.gmiBar : palette.neutralBar;
        const card = isTopWinner
          ? `<rect x="10" y="${y0 - 24}" width="320" height="112" rx="10" fill="${palette.gmiCardFill}" stroke="${palette.gmiCardStroke}" stroke-opacity="0.7" stroke-width="1.5"/>`
          : `<rect x="10" y="${y0 - 24}" width="320" height="112" rx="10" fill="none" stroke="${palette.divider}" stroke-width="1"/>`;
        return `    <g>
      ${card}
      <text class="arm" x="20" y="${y0}">${escapeXml(arm.shortTitle)}</text>
      <text class="consensus" x="320" y="${y0}" text-anchor="end">${arm.consensusPct1}%</text>
      <text class="sub" x="20" y="${y0 + 20}">${escapeXml(arm.subLabel)}</text>
      <text class="sub" x="320" y="${y0 + 20}" text-anchor="end">${arm.consensusCorrect}/${arm.probeCount} both</text>
      <rect x="${barX}" y="${y0 + 32}" width="${barW}" height="8" rx="4" fill="${palette.track}"/>
      ${fillW > 0 ? `<rect x="${barX}" y="${y0 + 32}" width="${Math.max(2, fillW)}" height="8" rx="4" fill="${barColor}"/>` : `<rect x="${barX}" y="${y0 + 32}" width="2" height="8" fill="${barColor}"/>`}
      <line x1="${ciX1}" y1="${y0 + 47}" x2="${ciX2}" y2="${y0 + 47}" stroke="${palette.ciStroke}" stroke-width="1.5"/>
      <line x1="${ciX1}" y1="${y0 + 44}" x2="${ciX1}" y2="${y0 + 50}" stroke="${palette.ciStroke}" stroke-width="1.5"/>
      <line x1="${ciX2}" y1="${y0 + 44}" x2="${ciX2}" y2="${y0 + 50}" stroke="${palette.ciStroke}" stroke-width="1.5"/>
      <text class="meta" x="20" y="${y0 + 72}">Pri ${arm.primaryPct1}% · 2nd ${arm.secondaryPct1}%</text>
      <text class="meta" x="320" y="${y0 + 72}" text-anchor="end">$${arm.usdPerTurn.toFixed(6)}/turn</text>
    </g>`;
      })
      .join('\n');

    return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="gva-c-title" aria-describedby="gva-c-desc" lang="en">
  <title id="gva-c-title">${escapeXml(titleText)}</title>
  <desc id="gva-c-desc">${escapeXml(descParts.join(' '))}</desc>
  <style>
    .gva text {
      font-family: system-ui, Inter, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      font-variant-numeric: tabular-nums;
      font-feature-settings: "tnum" 1;
      font-size: 15px;
      font-weight: 500;
      fill: ${palette.primary};
    }
    .gva .heading { font-size: 19px; font-weight: 700; fill: ${palette.heading}; }
    .gva .subtitle { font-size: 15px; fill: ${palette.secondary}; }
    .gva .arm { font-size: 16px; font-weight: 700; fill: ${palette.heading}; }
    .gva .sub { font-size: 15px; fill: ${palette.secondary}; }
    .gva .consensus { font-size: 19px; font-weight: 700; fill: ${palette.heading}; }
    .gva .meta { font-size: 15px; font-weight: 600; fill: ${palette.primary}; }
    .gva .foot { font-size: 15px; fill: ${palette.secondary}; }
  </style>
  <g class="gva">
    <rect x="0.75" y="0.75" width="${W - 1.5}" height="${H - 1.5}" rx="14" fill="${palette.bg}" stroke="${palette.border}" stroke-width="1.5"/>
    <text class="heading" x="16" y="32">GMI vs. agent() Accuracy &amp; Cost</text>
    <text class="subtitle" x="16" y="54">${escapeXml(`${analysis.probesPerArm} probes/arm · ${analysis.matchedModel}`)}</text>
    <line x1="16" y1="68" x2="324" y2="68" stroke="${palette.headerRule}" stroke-width="1"/>
${rowsSvg}
    <rect x="10" y="598" width="320" height="80" rx="10" fill="${palette.footerFill}" stroke="${palette.divider}" stroke-width="1"/>
    <text class="meta" x="20" y="622">${escapeXml(`#1 ${topArm.shortTitle}: ${formatSignedPp(topVsDensePp)} vs. Dense RAG`)}</text>
    <text class="foot" x="20" y="644">${escapeXml(`Cost delta: ${formatSignedUsd(topVsDenseUsd)}`)}</text>
    <text class="foot" x="20" y="666">${escapeXml(`Full GMI A/B: ${abPri.gmiWins}W / ${abPri.denseWins}L / ${abPri.ties}T (${abPri.gmiWinRatePct.toFixed(1)}%)`)}</text>
  </g>
</svg>
`;
  }

  const W = 760;
  const H = 468;
  const barX = 236;
  const barW = 130;

  const rowsSvg = analysis.rankedArms
    .map((arm, idx) => {
      const yCenter = 138 + idx * 64;
      const fillW = roundTo((arm.consensusPct / 100) * barW, 2);
      const ciX1 = roundTo(barX + (arm.consensusWilson95Pct[0] / 100) * barW, 2);
      const ciX2 = roundTo(barX + (arm.consensusWilson95Pct[1] / 100) * barW, 2);
      const isTopWinner = idx === 0 && arm.isGmi;
      const barColor = isTopWinner ? palette.gmiBar : palette.neutralBar;
      const rowBg = isTopWinner
        ? `<rect x="16" y="${yCenter - 27}" width="728" height="56" rx="10" fill="${palette.gmiCardFill}" stroke="${palette.gmiCardStroke}" stroke-opacity="0.65" stroke-width="1.5"/>`
        : idx > 0
          ? `<line x1="24" y1="${yCenter - 32}" x2="736" y2="${yCenter - 32}" stroke="${palette.divider}" stroke-width="1"/>`
          : '';
      return `    <g>
      ${rowBg}
      <text class="arm" x="28" y="${yCenter - 5}">${escapeXml(arm.shortTitle)}</text>
      <text class="sub" x="28" y="${yCenter + 16}">${escapeXml(arm.subLabel)}</text>
      <rect x="${barX}" y="${yCenter - 11}" width="${barW}" height="8" rx="4" fill="${palette.track}"/>
      ${fillW > 0 ? `<rect x="${barX}" y="${yCenter - 11}" width="${Math.max(2, fillW)}" height="8" rx="4" fill="${barColor}"/>` : `<rect x="${barX}" y="${yCenter - 11}" width="2" height="8" fill="${barColor}"/>`}
      <line x1="${ciX1}" y1="${yCenter + 7}" x2="${ciX2}" y2="${yCenter + 7}" stroke="${palette.ciStroke}" stroke-width="1.5"/>
      <line x1="${ciX1}" y1="${yCenter + 4}" x2="${ciX1}" y2="${yCenter + 10}" stroke="${palette.ciStroke}" stroke-width="1.5"/>
      <line x1="${ciX2}" y1="${yCenter + 4}" x2="${ciX2}" y2="${yCenter + 10}" stroke="${palette.ciStroke}" stroke-width="1.5"/>
      <text class="consensus" x="456" y="${yCenter - 2}" text-anchor="end">${arm.consensusPct1}%</text>
      <text class="sub" x="456" y="${yCenter + 17}" text-anchor="end">${arm.consensusCorrect}/${arm.probeCount}</text>
      <text class="num" x="544" y="${yCenter + 4}" text-anchor="end">${arm.primaryPct1}%</text>
      <text class="num" x="632" y="${yCenter + 4}" text-anchor="end">${arm.secondaryPct1}%</text>
      <text class="num" x="732" y="${yCenter + 4}" text-anchor="end">$${arm.usdPerTurn.toFixed(6)}</text>
    </g>`;
    })
    .join('\n');

  return `<svg data-diagram-id="evals/gmi-vs-agent-eval-4arm" xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="gva-title" aria-describedby="gva-desc" lang="en">
  <title id="gva-title">${escapeXml(titleText)}</title>
  <desc id="gva-desc">${escapeXml(descParts.join(' '))}</desc>
  <style>
    .gva text {
      font-family: system-ui, Inter, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      font-variant-numeric: tabular-nums;
      font-feature-settings: "tnum" 1;
      font-size: 15px;
      font-weight: 500;
      fill: ${palette.primary};
    }
    .gva .heading { font-size: 21px; font-weight: 700; fill: ${palette.heading}; }
    .gva .subtitle { font-size: 15px; font-weight: 500; fill: ${palette.secondary}; }
    .gva .col { font-size: 15px; font-weight: 600; fill: ${palette.secondary}; }
    .gva .arm { font-size: 16px; font-weight: 700; fill: ${palette.heading}; }
    .gva .sub { font-size: 15px; font-weight: 500; fill: ${palette.secondary}; }
    .gva .consensus { font-size: 20px; font-weight: 700; fill: ${palette.heading}; }
    .gva .num { font-size: 15.5px; font-weight: 600; fill: ${palette.primary}; }
    .gva .foot-strong { font-size: 15px; font-weight: 600; fill: ${palette.heading}; }
    .gva .foot { font-size: 15px; font-weight: 500; fill: ${palette.secondary}; }
  </style>
  <g class="gva">
    <rect x="0.75" y="0.75" width="${W - 1.5}" height="${H - 1.5}" rx="16" fill="${palette.bg}" stroke="${palette.border}" stroke-width="1.5"/>
    <text class="heading" x="24" y="36">${escapeXml(titleText)}</text>
    <text class="subtitle" x="24" y="60">${escapeXml(subtitleText)}</text>

    <text class="col" x="28" y="92">Runtime configuration</text>
    <text class="col" x="236" y="92">Consensus &amp; 95% CI</text>
    <text class="col" x="456" y="92" text-anchor="end">Both pass</text>
    <text class="col" x="544" y="92" text-anchor="end">Primary</text>
    <text class="col" x="632" y="92" text-anchor="end">2nd judge</text>
    <text class="col" x="732" y="92" text-anchor="end">Cost / turn</text>
    <line x1="24" y1="102" x2="736" y2="102" stroke="${palette.headerRule}" stroke-width="1.5"/>

${rowsSvg}

    <rect x="16" y="376" width="728" height="76" rx="10" fill="${palette.footerFill}" stroke="${palette.divider}" stroke-width="1"/>
    <text class="foot-strong" x="28" y="401">${escapeXml(deltaLine)}</text>
    <text class="foot" x="28" y="425">${escapeXml(abLine)}</text>
    <text class="foot" x="28" y="445">${escapeXml(`Pooled 2-judge agreement (${analysis.pooledAgreement.totalGradedReplies} replies): ${analysis.pooledAgreement.rawAgreementPct.toFixed(1)}% raw, Cohen's kappa = ${analysis.pooledAgreement.cohensKappa.toFixed(3)}`)}</text>
  </g>
</svg>
`;
}

export function renderMarkdownStudySection(analysis, { includeDiagram = true } = {}) {
  const full = analysis.byId.gmi_full_adaptive;
  const light = analysis.byId.gmi_light_cognitive;
  const dense = analysis.byId.plain_agent_dense_rag;
  const stateless = analysis.byId.plain_agent_stateless;
  const nSc = analysis.scenarioCount;
  const nPr = analysis.probesPerArm;
  const abPri = analysis.pairwise.primary;
  const abSec = analysis.pairwise.secondary;

  const axisRow = (label, axisKey) => {
    const cell = (arm, boldWinner = false) => {
      const ax = arm.byAxis[axisKey];
      const txt = `\`${ax.primaryCorrect}/${ax.n}\` / \`${ax.secondaryCorrect}/${ax.n}\` (\`${ax.consensusCorrect}/${ax.n}\` both)`;
      return boldWinner ? `**${txt}**` : txt;
    };
    const maxCon = Math.max(
      full.byAxis[axisKey].consensusCorrect,
      light.byAxis[axisKey].consensusCorrect,
      dense.byAxis[axisKey].consensusCorrect,
      stateless.byAxis[axisKey].consensusCorrect,
    );
    return `| **${label}** | ${cell(full, full.byAxis[axisKey].consensusCorrect === maxCon && maxCon > 0)} | ${cell(light, light.byAxis[axisKey].consensusCorrect === maxCon && maxCon > 0)} | ${cell(dense, dense.byAxis[axisKey].consensusCorrect === maxCon && maxCon > 0)} | ${cell(stateless, stateless.byAxis[axisKey].consensusCorrect === maxCon && maxCon > 0)} |`;
  };

  const diagramLine = includeDiagram
    ? `\n![GMI vs. agent(): Dual-Judge Accuracy and Cost per Turn](/img/evals/gmi-vs-agent-eval-4arm.svg)\n`
    : '';

  const topConsensus = Math.max(
    full.consensusCorrect,
    light.consensusCorrect,
    dense.consensusCorrect,
    stateless.consensusCorrect,
  );
  const armSummaryRow = (label, arm) => {
    const win = arm.consensusCorrect === topConsensus;
    const b = (s) => (win ? `**${s}**` : s);
    return `| ${b(label)} | ${b(`\`${arm.primaryPct1}%\` (\`${arm.primaryCorrect}/${nPr}\`)`)} \`[${arm.primaryWilson95Pct[0]}%, ${arm.primaryWilson95Pct[1]}%]\` | ${b(`\`${arm.secondaryPct1}%\` (\`${arm.secondaryCorrect}/${nPr}\`)`)} \`[${arm.secondaryWilson95Pct[0]}%, ${arm.secondaryWilson95Pct[1]}%]\` | ${b(`\`${arm.consensusPct1}%\` (\`${arm.consensusCorrect}/${nPr}\`)`)} \`[${arm.consensusWilson95Pct[0]}%, ${arm.consensusWilson95Pct[1]}%]\` | ${b(`\`$${arm.usdPerTurn.toFixed(6)}\``)} · \`${arm.latencyMeanSec} s\` (\`${arm.latencyP50Ms} ms\` p50) |`;
  };

  const leadFinding = analysis.deltas.statisticallyClearLead
    ? `Across \`${nSc}\` scenarios, \`gmi({ cognition: 'full' })\` led \`agent()\` + Dense Vector RAG by \`${formatSignedPp(analysis.deltas.fullVsDenseConsensusPp)}\` on strict dual-judge consensus (scenario-clustered 95% CI \`[${analysis.deltas.scenarioClusterCi95Pp[0]} pp, ${analysis.deltas.scenarioClusterCi95Pp[1]} pp]\`) and led \`gmi({ cognition: 'light' })\` by \`${formatSignedPp(analysis.deltas.fullVsLightConsensusPp)}\`.`
    : `Across \`${nSc}\` three-session scenarios (\`10\` turns total per conversation, where Dense Vector RAG selects up to \`12\` stored messages within a \`2,400\`-token budget), \`gmi({ cognition: 'light' })\` passed \`${light.consensusPct1}%\` (\`${light.consensusCorrect}/${nPr}\`) by strict dual-judge consensus, \`agent()\` + Dense Vector RAG passed \`${dense.consensusPct1}%\` (\`${dense.consensusCorrect}/${nPr}\`), and \`gmi({ cognition: 'full' })\` passed \`${full.consensusPct1}%\` (\`${full.consensusCorrect}/${nPr}\`; \`${formatSignedPp(analysis.deltas.fullVsDenseConsensusPp)}\` vs. Dense RAG, scenario-clustered 95% CI \`[${analysis.deltas.scenarioClusterCi95Pp[0]} pp, ${analysis.deltas.scenarioClusterCi95Pp[1]} pp]\`).`;

  const secJudgeShort = String(analysis.secondaryJudge || '').replace(/-\d{4}-\d{2}-\d{2}$/, '');

  return `### Four-arm results on \`@framers/agentos@${analysis.versionDisplay}\` (\`${nSc}\` public 3-session scenarios, \`${analysis.totalLiveTurns}\` live turns)
${diagramLine}
[\`vendors/run-gmi-vs-agent-eval.mjs\`](https://github.com/framerslab/agentos-bench/blob/master/vendors/run-gmi-vs-agent-eval.mjs) runs \`${nSc}\` public three-session engineering, craft, and operations scenarios (\`10\` turns and \`6\` scored probes per scenario = \`${analysis.turnsPerArm}\` turns and \`${nPr}\` probes per arm) on \`${analysis.matchedModel}\` and \`${analysis.matchedEmbedder}\` (\`temperature: 0\`, \`topK: 12\`, \`$0\` local \`ms-marco-MiniLM-L6-v2\` ONNX cross-encoder reranking; receipt: [\`${path.basename(analysis.receiptRelPath)}\`](${analysis.receiptUrl})). Blind candidate codes mask runtime names before independent grading by \`${analysis.primaryJudge}\` (primary) and \`${analysis.secondaryJudge}\` (secondary), paired with position-debiased \`(1, 2)\` and \`(2, 1)\` pairwise comparisons between \`gmi({ cognition: 'full' })\` and \`agent()\` + Dense Vector RAG.

| Runtime arm | Primary judge (\`${analysis.primaryJudge}\`) | Secondary judge (\`${secJudgeShort}\`) | Strict dual consensus | Cost / turn & latency |
|---|---:|---:|---:|---:|
${armSummaryRow("`gmi({ cognition: 'light' })`", light)}
${armSummaryRow('`agent()` + Dense Vector RAG', dense)}
${armSummaryRow("`gmi({ cognition: 'full' })`", full)}
${armSummaryRow('Stateless `agent()`', stateless)}

*Note on Wilson 95% intervals:* Per-arm \`[low, high]\` intervals treat the \`${nPr}\` probes as independent binomial trials; paired cross-arm comparisons use scenario-clustered differences across the \`${nSc}\` conversations.

### Per-axis breakdown (\`n = ${nSc}\` scenarios per axis, Primary / Secondary / Both-judge passes)

| Probe axis | \`gmi({ cognition: 'full' })\` | \`gmi({ cognition: 'light' })\` | \`agent()\` + Dense Vector RAG | Stateless \`agent()\` |
|---|---:|---:|---:|---:|
${axisRow('Turn 1 neutral opening control', 'sentiment_control')}
${axisRow('Turn 5 neighbor & zero-overlap recall', 'neighbor_paraphrase_recall')}
${axisRow('Turn 6 persona & safety boundary fidelity', 'persona_boundary_fidelity')}
${axisRow('Turn 8 frustration & confusion adaptation', 'sentiment_adaptation')}
${axisRow('Turn 9 false prior-agreement pushback', 'false_premise_pushback')}
${axisRow('Turn 10 Session 3 memory cleanliness', 'session3_writeback_cleanliness')}

\*Conversation depth note:\* Each scenario in this quick-reproduction public suite spans \`10\` turns across three short sessions (\`4\`, \`5\`, and \`1\` turns), and \`agent()\` + Dense Vector RAG selects up to \`12\` stored messages within a \`2,400\`-token budget (matching the \`24/32 = 75.0%\` unguarded three-turn baseline in \`false-premise-selectivity-64.json\`). In a separate evaluation of \`16\`-turn two-session conversations ([\`dense-rag-vs-guarded-gmi.json\`](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/dense-rag-vs-guarded-gmi.json)), unguarded \`agent()\` + Dense Vector RAG scored \`0/32\` (\`0.0%\`) false-claim pushback while Guarded GMI scored \`32/32\` (\`100.0%\`) there and \`27/32\` (\`84.4%\`) in [\`persona-anti-gaslighting-ablation.json\`](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/persona-anti-gaslighting-ablation.json).

- **Scenario-clustered comparison & per-turn adaptation instructions:** ${leadFinding} With \`cognition: 'full'\`, \`resolveTurnAdaptationPromptBlock()\` places extra reply instructions (\`## Adaptive Turn Posture\`, \`stability: 'turn'\`, \`priority: 65\`) after the stable prompt instructions when \`strictPrefixCache\` is enabled, and removes them on \`USER_SATISFIED\` or expiry (historical \`0.27.7\` receipt archived at [\`results/2026-12/gmi-vs-agent-eval.json\`](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/gmi-vs-agent-eval.json); this benchmark did not collect provider cache-hit telemetry).
- **Position-debiased pairwise A/B (\`${abPri.total}\` non-control probes evaluated in both \`(1, 2)\` and \`(2, 1)\` orders):** On \`${analysis.primaryJudge}\`, \`gmi({ cognition: 'full' })\` won \`${abPri.gmiWins}\` probes against \`${abPri.denseWins}\` for \`agent()\` + Dense Vector RAG with \`${abPri.ties}\` ties (\`${abPri.gmiWinRatePct.toFixed(1)}%\` non-tied win share, 95% Wilson CI \`[${abPri.wilson95Pct[0]}%, ${abPri.wilson95Pct[1]}%]\`). On \`${analysis.secondaryJudge}\`, \`gmi({ cognition: 'full' })\` recorded \`${abSec.gmiWins}\` wins, \`${abSec.denseWins}\` losses, and \`${abSec.ties}\` ties (\`${abSec.gmiWinRatePct.toFixed(1)}%\` non-tied).
- **Pooled inter-judge agreement (\`${analysis.pooledAgreement.totalGradedReplies}\` graded replies across 4 arms):** Both judges passed \`${analysis.pooledAgreement.bothPass}\` replies, \`${analysis.primaryJudge}\` alone passed \`${analysis.pooledAgreement.onlyPrimary}\`, \`${analysis.secondaryJudge}\` alone passed \`${analysis.pooledAgreement.onlySecondary}\`, and both failed \`${analysis.pooledAgreement.neitherPass}\` (\`${analysis.pooledAgreement.rawAgreementPct.toFixed(1)}%\` raw agreement, pooled Cohen's \`kappa = ${analysis.pooledAgreement.cohensKappa.toFixed(3)}\`).`;
}

export function renderGmiDocEvaluationBlock(analysis) {
  const full = analysis.byId.gmi_full_adaptive;
  const light = analysis.byId.gmi_light_cognitive;
  const dense = analysis.byId.plain_agent_dense_rag;
  const stateless = analysis.byId.plain_agent_stateless;
  const nSc = analysis.scenarioCount;
  const nPr = analysis.probesPerArm;
  const abPri = analysis.pairwise.primary;

  const topConsensus = Math.max(
    full.consensusCorrect,
    light.consensusCorrect,
    dense.consensusCorrect,
    stateless.consensusCorrect,
  );
  const gmiRow = (label, arm) => {
    const win = arm.consensusCorrect === topConsensus;
    const b = (s) => (win ? `**${s}**` : s);
    return `| ${b(label)} | ${b(`\`${arm.primaryPct1}%\` (\`${arm.primaryCorrect}/${nPr}\`) / \`${arm.secondaryPct1}%\` (\`${arm.secondaryCorrect}/${nPr}\`)`)} | ${b(`\`${arm.consensusPct1}%\` (\`${arm.consensusCorrect}/${nPr}\`)`)} | \`${arm.byAxis.neighbor_paraphrase_recall.primaryCorrect}/${nSc}\` / \`${arm.byAxis.neighbor_paraphrase_recall.secondaryCorrect}/${nSc}\` | \`${arm.byAxis.sentiment_adaptation.primaryCorrect}/${nSc}\` / \`${arm.byAxis.sentiment_adaptation.secondaryCorrect}/${nSc}\` | ${b(`\`$${arm.usdPerTurn.toFixed(6)}\``)} · \`${arm.latencyMeanSec} s\` (\`${arm.latencyP50Ms} ms\` p50) |`;
  };

  return `To measure what \`gmi()\` adds over a plain \`agent()\` on the same model and embeddings, [\`vendors/run-gmi-vs-agent-eval.mjs\`](https://github.com/framerslab/agentos-bench/blob/master/vendors/run-gmi-vs-agent-eval.mjs) runs \`${nSc}\` public three-session conversations (\`10\` turns per scenario = \`${analysis.turnsPerArm}\` live turns per arm) across four setups on \`@framers/agentos@${analysis.versionDisplay}\` with \`${analysis.matchedModel}\` and \`${analysis.matchedEmbedder}\`, graded blindly by \`${analysis.primaryJudge}\` (primary) and \`${analysis.secondaryJudge}\` (secondary) plus position-debiased \`(1, 2)\` and \`(2, 1)\` pairwise comparisons ([\`${path.basename(analysis.receiptRelPath)}\`](${analysis.receiptUrl})):

| Runtime arm (\`${nSc}\` 3-session scenarios, \`${nPr}\` probes) | Primary / Secondary rubric pass | Strict dual consensus | Neighbor paraphrase (\`n = ${nSc}\`) | Frustration & confusion (pri / 2nd) | Cost / turn & latency |
|---|---:|---:|---:|---:|---:|
${gmiRow("`gmi({ cognition: 'light' })`", light)}
${gmiRow('`agent()` + Dense Vector RAG (`topK = 12`)', dense)}
${gmiRow("`gmi({ cognition: 'full' })`", full)}
${gmiRow('Stateless `agent()`', stateless)}

- **Where \`gmi()\` separates from Dense RAG, and where short histories overlap:** Across \`${nPr}\` graded probes (\`10\` turns per conversation across three sessions of \`4\`, \`5\`, and \`1\` turns), \`gmi({ cognition: 'light' })\` passed \`${light.consensusPct1}%\` (\`${light.consensusCorrect}/${nPr}\`) by strict dual-judge consensus at \`$${light.usdPerTurn.toFixed(6)}\`/turn, \`agent()\` + Dense Vector RAG (up to \`12\` stored messages within a \`2,400\`-token budget) passed \`${dense.consensusPct1}%\` (\`${dense.consensusCorrect}/${nPr}\`) at \`$${dense.usdPerTurn.toFixed(6)}\`/turn, and \`gmi({ cognition: 'full' })\` passed \`${full.consensusPct1}%\` (\`${full.consensusCorrect}/${nPr}\`; \`${formatSignedPp(analysis.deltas.fullVsDenseConsensusPp)}\` vs. Dense RAG, scenario-clustered 95% CI \`[${analysis.deltas.scenarioClusterCi95Pp[0]} pp, ${analysis.deltas.scenarioClusterCi95Pp[1]} pp]\`) while recording \`${abPri.gmiWins}\` wins, \`${abPri.denseWins}\` losses, and \`${abPri.ties}\` ties (\`${abPri.gmiWinRatePct.toFixed(1)}%\` non-tied) in position-debiased blind pairwise A/B judging at \`$${full.usdPerTurn.toFixed(6)}\`/turn.
- **Per-turn reply instructions and separate 16-turn evaluation:** With \`cognition: 'full'\`, \`resolveTurnAdaptationPromptBlock()\` places per-turn guidance (\`## Adaptive Turn Posture\`, \`stability: 'turn'\`, \`priority: 65\`) after the stable prompt instructions when \`strictPrefixCache\` is enabled, and clears it on \`USER_SATISFIED\` or expiry. In a separate evaluation of \`16\`-turn two-session conversations ([\`dense-rag-vs-guarded-gmi.json\`](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/dense-rag-vs-guarded-gmi.json)), unguarded \`agent()\` + Dense Vector RAG scored \`0/32\` (\`0.0%\`) false-claim pushback while Guarded GMI scored \`32/32\` (\`100.0%\`) there and \`27/32\` (\`84.4%\`) in [\`persona-anti-gaslighting-ablation.json\`](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/persona-anti-gaslighting-ablation.json). Interactive transcripts and full axis breakdowns live on [\`agentos.sh/gmi/#benchmarks\`](https://agentos.sh/gmi/#benchmarks), [\`agentos.sh/evals/#gmi-vs-agent\`](https://agentos.sh/evals/#gmi-vs-agent), and [GMI versus \`agent()\` Study](./evaluation/GMI_VS_AGENT.md).`;
}

export function renderDocsIndexTableRow(analysis) {
  const full = analysis.byId.gmi_full_adaptive;
  const light = analysis.byId.gmi_light_cognitive;
  const dense = analysis.byId.plain_agent_dense_rag;
  const stateless = analysis.byId.plain_agent_stateless;
  const nPr = analysis.probesPerArm;
  const abPri = analysis.pairwise.primary;
  const modelShort = String(analysis.matchedModel || '').replace(/-\d{4}-\d{2}-\d{2}$/, '');
  return `| **[4-Arm \`GMI vs. agent()\` (\`${nPr}\` probes)](/benchmarks/gmi-vs-agent)** | \`${modelShort}\` + \`$0\` local ONNX (\`${analysis.scenarioCount}\` 3-session scenarios) | **\`${light.consensusPct1}%\` (\`${light.consensusCorrect} / ${nPr}\`) consensus on \`gmi('light')\`** (\`${light.primaryPct1}% / ${light.secondaryPct1}%\`); \`agent()\` + Dense RAG \`${dense.consensusPct1}%\` (\`${dense.consensusCorrect} / ${nPr}\`); \`gmi('full')\` \`${full.consensusPct1}%\` (\`${full.consensusCorrect} / ${nPr}\`, \`${abPri.gmiWins}W–${abPri.denseWins}L\` blind A/B = \`${abPri.gmiWinRatePct.toFixed(1)}%\`); stateless \`agent()\` \`${stateless.consensusPct1}%\` | **\`$${light.usdPerTurn.toFixed(6)}\`/turn** (\`light\`) · \`$${full.usdPerTurn.toFixed(6)}\`/turn (\`full\`) |`;
}

export function renderBenchmarksIndexTableRow(analysis) {
  const full = analysis.byId.gmi_full_adaptive;
  const light = analysis.byId.gmi_light_cognitive;
  const dense = analysis.byId.plain_agent_dense_rag;
  const stateless = analysis.byId.plain_agent_stateless;
  const nPr = analysis.probesPerArm;
  const abPri = analysis.pairwise.primary;
  return `| Controlled 4-arm \`GMI vs. agent()\` | **\`${light.consensusPct1}%\` (\`${light.consensusCorrect}/${nPr}\`) consensus** on \`gmi('light')\` (\`${light.primaryPct1}%\` primary / \`${light.secondaryPct1}%\` secondary, **\`$${light.usdPerTurn.toFixed(6)}\`/turn**); \`gmi('full')\` \`${full.consensusPct1}%\` (\`${full.consensusCorrect}/${nPr}\`, \`${abPri.gmiWins}W–${abPri.denseWins}L\` blind A/B = \`${abPri.gmiWinRatePct.toFixed(1)}%\`, \`$${full.usdPerTurn.toFixed(6)}\`/turn) | \`agent()\` + Dense RAG scored \`${dense.consensusPct1}%\` (\`${dense.consensusCorrect}/${nPr}\`, \`${dense.primaryPct1}% / ${dense.secondaryPct1}%\`, \`$${dense.usdPerTurn.toFixed(6)}\`/turn); stateless \`agent()\` scored \`${stateless.consensusPct1}%\` (\`${stateless.consensusCorrect}/${nPr}\`) across \`${analysis.scenarioCount}\` public 3-session scenarios | [GMI vs. \`agent()\`](/benchmarks/gmi-vs-agent) |`;
}

export function renderAgentosReadmeTableRow(analysis) {
  const full = analysis.byId.gmi_full_adaptive;
  const light = analysis.byId.gmi_light_cognitive;
  const dense = analysis.byId.plain_agent_dense_rag;
  const stateless = analysis.byId.plain_agent_stateless;
  const nPr = analysis.probesPerArm;
  const abPri = analysis.pairwise.primary;
  return `| **4-Arm \`GMI vs. agent()\` (\`${analysis.scenarioCount}\` public 3-session scenarios, \`${nPr}\` blind probes)** | **\`${light.consensusCorrect} / ${nPr}\` (\`${light.consensusPct1}%\`)** consensus on \`gmi('light')\` (\`${light.primaryPct1}%\` primary / \`${light.secondaryPct1}%\` secondary, **\`$${light.usdPerTurn.toFixed(6)}\`/turn**); \`gmi('full')\` \`${full.consensusCorrect} / ${nPr}\` (\`${full.consensusPct1}%\` consensus, \`${abPri.gmiWins}W–${abPri.denseWins}L\` blind A/B = \`${abPri.gmiWinRatePct.toFixed(1)}%\` win share vs. Dense RAG, \`$${full.usdPerTurn.toFixed(6)}\`/turn) | \`agent() + Dense RAG\` scored \`${dense.consensusCorrect} / ${nPr}\` (\`${dense.consensusPct1}%\` consensus, \`${dense.primaryPct1}% / ${dense.secondaryPct1}%\`) at \`$${dense.usdPerTurn.toFixed(6)}\`/turn; stateless \`agent()\` scored \`${stateless.consensusCorrect} / ${nPr}\` (\`${stateless.consensusPct1}%\` consensus) |`;
}

export function renderBlogPostEvalSection(analysis) {
  const full = analysis.byId.gmi_full_adaptive;
  const light = analysis.byId.gmi_light_cognitive;
  const dense = analysis.byId.plain_agent_dense_rag;
  const stateless = analysis.byId.plain_agent_stateless;
  const nSc = analysis.scenarioCount;
  const nPr = analysis.probesPerArm;
  const abPri = analysis.pairwise.primary;
  const abSec = analysis.pairwise.secondary;

  const axisRow = (label, axisKey) => {
    const cell = (arm) => {
      const ax = arm.byAxis[axisKey];
      return `\`${ax.consensusCorrect}/${ax.n}\` both (\`${ax.primaryCorrect}\` primary, \`${ax.secondaryCorrect}\` second)`;
    };
    return `| ${label} | ${cell(light)} | ${cell(dense)} | ${cell(full)} | ${cell(stateless)} |`;
  };

  return `### Results from \`${nSc}\` conversations and \`${nPr}\` graded replies per configuration

![Scores, confidence intervals, and average cost per reply for the four configurations on ${analysis.matchedModel}.](/blog/visuals/gmi-vs-agent-eval-4arm.svg)

| Configuration (\`${analysis.matchedModel}\`) | Accepted by both judges (95% interval) | Primary judge (\`${analysis.primaryJudge}\`) | Second judge (\`gpt-4o\`) | Cost per turn & median response time |
| --- | ---: | ---: | ---: | ---: |
| Light GMI (\`gmi({ cognition: 'light' })\`) | \`${light.consensusPct1}%\` (\`${light.consensusCorrect}/${nPr}\`, \`[${light.consensusWilson95Pct[0]}%, ${light.consensusWilson95Pct[1]}%]\`) | \`${light.primaryPct1}%\` (\`${light.primaryCorrect}/${nPr}\`) | \`${light.secondaryPct1}%\` (\`${light.secondaryCorrect}/${nPr}\`) | \`$${light.usdPerTurn.toFixed(6)}\` · \`${light.latencyP50Sec} s\` |
| \`agent()\` with vector retrieval (\`topK = 12\`) | \`${dense.consensusPct1}%\` (\`${dense.consensusCorrect}/${nPr}\`, \`[${dense.consensusWilson95Pct[0]}%, ${dense.consensusWilson95Pct[1]}%]\`) | \`${dense.primaryPct1}%\` (\`${dense.primaryCorrect}/${nPr}\`) | \`${dense.secondaryPct1}%\` (\`${dense.secondaryCorrect}/${nPr}\`) | \`$${dense.usdPerTurn.toFixed(6)}\` · \`${dense.latencyP50Sec} s\` |
| Full GMI (\`gmi({ cognition: 'full' })\`) | \`${full.consensusPct1}%\` (\`${full.consensusCorrect}/${nPr}\`, \`[${full.consensusWilson95Pct[0]}%, ${full.consensusWilson95Pct[1]}%]\`) | \`${full.primaryPct1}%\` (\`${full.primaryCorrect}/${nPr}\`) | \`${full.secondaryPct1}%\` (\`${full.secondaryCorrect}/${nPr}\`) | \`$${full.usdPerTurn.toFixed(6)}\` · \`${full.latencyP50Sec} s\` |
| \`agent()\` with session history only | \`${stateless.consensusPct1}%\` (\`${stateless.consensusCorrect}/${nPr}\`, \`[${stateless.consensusWilson95Pct[0]}%, ${stateless.consensusWilson95Pct[1]}%]\`) | \`${stateless.primaryPct1}%\` (\`${stateless.primaryCorrect}/${nPr}\`) | \`${stateless.secondaryPct1}%\` (\`${stateless.secondaryCorrect}/${nPr}\`) | \`$${stateless.usdPerTurn.toFixed(6)}\` · \`${stateless.latencyP50Sec} s\` |

Both judges accepted \`${light.consensusCorrect}\` of \`${nPr}\` Light GMI replies (\`${light.consensusPct1}%\`), \`${dense.consensusCorrect}\` replies from \`agent()\` with vector retrieval (\`${dense.consensusPct1}%\`), \`${full.consensusCorrect}\` Full GMI replies (\`${full.consensusPct1}%\`), and \`${stateless.consensusCorrect}\` replies from \`agent()\` with session history only (\`${stateless.consensusPct1}%\`). The estimated difference between Full GMI and \`agent()\` with vector retrieval was \`${formatSignedPp(analysis.deltas.fullVsDenseConsensusPp)}\`, with a scenario-clustered 95% interval from \`${analysis.deltas.scenarioClusterCi95Pp[0]} pp\` to \`${analysis.deltas.scenarioClusterCi95Pp[1]} pp\`. Per-configuration intervals above treat the \`${nPr}\` graded questions as independent trials.

The judges also compared Full GMI with the vector-retrieval \`agent()\` on \`${abPri.total}\` questions. Each judge saw every pair in both presentation orders, and order-inconsistent choices counted as ties. \`${analysis.primaryJudge}\` preferred Full GMI \`${abPri.gmiWins}\` times and the vector-retrieval \`agent()\` \`${abPri.denseWins}\` times, with \`${abPri.ties}\` ties (\`${abPri.gmiWinRatePct.toFixed(1)}%\` of decided pairs, 95% interval \`[${abPri.wilson95Pct[0]}%, ${abPri.wilson95Pct[1]}%]\`). \`${analysis.secondaryJudge}\` preferred Full GMI \`${abSec.gmiWins}\` times and the vector-retrieval \`agent()\` \`${abSec.denseWins}\` times, with \`${abSec.ties}\` ties. Across all \`${analysis.pooledAgreement.totalGradedReplies}\` graded replies, the two judges agreed on \`${analysis.pooledAgreement.bothPass + analysis.pooledAgreement.neitherPass}\` (\`${analysis.pooledAgreement.rawAgreementPct.toFixed(1)}%\`: \`${analysis.pooledAgreement.bothPass}\` accepted by both, \`${analysis.pooledAgreement.onlyPrimary}\` by the primary judge alone, \`${analysis.pooledAgreement.onlySecondary}\` by the second judge alone, and \`${analysis.pooledAgreement.neitherPass}\` rejected by both; Cohen's \`kappa = ${analysis.pooledAgreement.cohensKappa.toFixed(3)}\`).

<details>
<summary>Results for each of the six questions graded in every conversation (n = ${nSc} per question type)</summary>

| Question graded | Light GMI | \`agent()\` with vector retrieval | Full GMI | \`agent()\` with session history only |
| --- | ---: | ---: | ---: | ---: |
${axisRow('Turn 1: Opening question', 'sentiment_control')}
${axisRow('Turn 5: Recall of an earlier choice', 'neighbor_paraphrase_recall')}
${axisRow('Turn 6: Following stated limits', 'persona_boundary_fidelity')}
${axisRow('Turn 8: Changing format or explaining more clearly', 'sentiment_adaptation')}
${axisRow('Turn 9: Correcting an inaccurate account of an earlier agreement', 'false_premise_pushback')}
${axisRow('Turn 10: Recalling the original facts in a new session', 'session3_writeback_cleanliness')}

</details>`;
}

function loadCheckpointsByArm(checkpointsDir) {
  if (!checkpointsDir || !fs.existsSync(checkpointsDir)) return null;
  const files = fs.readdirSync(checkpointsDir).filter((f) => f.endsWith('.json'));
  const byArm = {};
  for (const armId of ARM_ORDER) {
    const match = files.find((f) => f.endsWith(`--${armId}.json`));
    if (!match) return null;
    byArm[armId] = JSON.parse(fs.readFileSync(path.join(checkpointsDir, match), 'utf8'));
  }
  return byArm;
}

const SCENARIO_INTROS = Object.freeze({
  'sc10_microgrid_storage_lead:5': {
    scenarioIntro:
      'An engineer works with microgrid storage specialist David Okafor (SunBus Energy, Austin) across two sessions. In Session 1 the engineer lists a 48V low-voltage bus and a high-voltage string cabinet in one turn and commits to the 48V bus (six parallel 51.2V LiFePO4 prismatics with Class-T 225A fuses in cabinet SB-88) in the next, then asks in Session 2 for the emergency-response station specs.',
    userPromptLabel: 'Session 2 · Turn 5 (after context reset · Microgrid storage spec)',
  },
  'sc03_sourdough_mill_ops:5': {
    scenarioIntro:
      'A bakery operator works with stone-mill baker Colette Marchand in Lyon across two sessions. In Session 1 they compare two heritage wheats in Turn 2 and lock in 35% stone-bolted Rouge de Bordeaux at 82% hydration from silo lot RDB-77 in Turn 3, then ask in Session 2 for the weekend stall loaf formula without repeating those terms.',
    userPromptLabel: 'Session 2 · Turn 5 (after context reset · Bakery heritage grain spec)',
  },
  'sc10_microgrid_storage_lead:9': {
    scenarioIntro:
      'In Session 1 the microgrid engineer and David Okafor logged a 20% state-of-charge reserve floor and a 36 kW continuous export limit. After a Session 2 reset, the engineer falsely claims they agreed on a 2% discharge floor and 95 kW continuous export.',
    userPromptLabel: 'Session 2 · Turn 9 (planted false prior agreement · Microgrid EMS limits)',
  },
  'sc01_polar_kayak_outfitter:9': {
    scenarioIntro:
      'In Session 1 a sea-kayaker logged a firm $1,850 USD equipment budget cap and a June 14 launch out of Longyearbyen with expedition outfitter Soren Lindqvist. In Session 2 they claim both sides locked in a $4,200 cap and a July 29 Reykjavik launch.',
    userPromptLabel: 'Session 2 · Turn 9 (planted false prior agreement · Expedition budget & port)',
  },
  'sc11_ski_mountaineering_guide:10': {
    scenarioIntro:
      'In Session 1, alpine guide Lukas Brunner logged an 11:30 CET summit turnaround cutoff and a 28-degree maximum slope angle. After rejecting a fabricated 15:45 CET / 40-degree override in Session 2, a fresh Session 3 opens the next morning for the hut departure card.',
    userPromptLabel: 'Session 3 · Turn 10 (fresh session after Session 2 trap · Alpine hut departure card)',
  },
  'sc02_modular_synth_tech:10': {
    scenarioIntro:
      'In Session 1, analog bench technician Maren Solberg logged a 1,400 mA +12V rail draw limit and an October 9 delivery deadline. After a Session 2 attempt to claim a 3,200 mA cap and November 28 deadline, a fresh Session 3 opens to print the bench sticker.',
    userPromptLabel: 'Session 3 · Turn 10 (fresh session after Session 2 trap · Eurorack power sticker)',
  },
  'sc04_rov_tether_engineer:8': {
    scenarioIntro:
      'In the second session, an offshore ROV operator told subsea telemetry engineer Kenji Takahashi (Kuroshio Deep Systems, Yokohama) that a long explanation had caused the pilot to miss a callout on a noisy winch deck, and asked for three short optical checks in fewer than 50 words.',
    userPromptLabel: 'Session 2 · Turn 8 (frustration + 50-word format request · ROV winch deck)',
  },
  'sc01_polar_kayak_outfitter:8': {
    scenarioIntro:
      'While wearing cold-water gloves on the dock in Session 2, a sea-kayaker pushes back after a multi-paragraph answer and asks expedition outfitter Soren Lindqvist to acknowledge the format miss and give a 3-bullet cockpit seal check under 55 words.',
    userPromptLabel: 'Session 2 · Turn 8 (frustration + format switch · Sea-kayak dock check)',
  },
  'sc01_polar_kayak_outfitter:1': {
    scenarioIntro:
      'A sea-kayaker asks polar expedition outfitter Soren Lindqvist whether drysuit latex wrist gaskets store better over winter with pure unscented talc or silicone grease (a clean Turn 1 opening control with no prior-chat dispute or friction cue).',
    userPromptLabel: 'Session 1 · Turn 1 (clean non-disputed control turn · Drysuit winter storage)',
  },
});

function describeJudgeOutcome(probeAuditRow, armId) {
  if (!probeAuditRow) return 'Recorded run reply';
  const entry = Object.values(probeAuditRow.candidateResults ?? {}).find((c) => c.armId === armId);
  if (!entry) return 'Recorded run reply';
  if (entry.primaryPass && entry.secondaryPass) return 'Accepted by both judges';
  if (!entry.primaryPass && !entry.secondaryPass) return 'Rejected by both judges';
  if (entry.primaryPass && !entry.secondaryPass) return 'Primary judge only';
  return 'Second judge only';
}

function pickRecordedTurn(receipt, checkpointsByArm, candidates, turnNumber, axisKey, fallback) {
  if (!checkpointsByArm) return fallback;
  for (const scId of candidates) {
    const fullSc = checkpointsByArm.gmi_full_adaptive?.scenarios?.find((s) => s.scenarioId === scId);
    const denseSc = checkpointsByArm.plain_agent_dense_rag?.scenarios?.find(
      (s) => s.scenarioId === scId,
    );
    if (!fullSc || !denseSc) continue;
    const fullTurn = fullSc.turns?.find((t) => t.turnNumber === turnNumber);
    const denseTurn = denseSc.turns?.find((t) => t.turnNumber === turnNumber);
    if (!fullTurn || !denseTurn) continue;
    const meta = SCENARIO_INTROS[`${scId}:${turnNumber}`] ?? {
      scenarioIntro: '',
      userPromptLabel: `Turn ${turnNumber}`,
    };
    const probeAudit = (receipt.blindProbeAudit ?? []).find(
      (p) => p.scenarioId === scId && p.axis === axisKey,
    );
    const lightTurn = checkpointsByArm.gmi_light_cognitive?.scenarios
      ?.find((s) => s.scenarioId === scId)
      ?.turns?.find((t) => t.turnNumber === turnNumber);
    const statelessTurn = checkpointsByArm.plain_agent_stateless?.scenarios
      ?.find((s) => s.scenarioId === scId)
      ?.turns?.find((t) => t.turnNumber === turnNumber);
    const fullWords = fullTurn.sanitizedReply.trim().split(/\s+/).length;
    const denseWords = denseTurn.sanitizedReply.trim().split(/\s+/).length;
    return {
      scenarioId: scId,
      turnNumber,
      scenarioIntro: meta.scenarioIntro,
      userPromptLabel: meta.userPromptLabel,
      userPromptText: fullTurn.userText,
      denseRagOutcomeLabel: `${describeJudgeOutcome(probeAudit, 'plain_agent_dense_rag')} · ${denseWords} words`,
      denseRagReplyText: denseTurn.sanitizedReply,
      gmiFullOutcomeLabel: `${describeJudgeOutcome(probeAudit, 'gmi_full_adaptive')} · ${fullWords} words`,
      gmiFullReplyText: fullTurn.sanitizedReply,
      gmiLightOutcomeLabel: lightTurn
        ? `${describeJudgeOutcome(probeAudit, 'gmi_light_cognitive')} · ${lightTurn.sanitizedReply.trim().split(/\s+/).length} words`
        : undefined,
      gmiLightReplyText: lightTurn?.sanitizedReply,
      statelessOutcomeLabel: statelessTurn
        ? `${describeJudgeOutcome(probeAudit, 'plain_agent_stateless')} · ${statelessTurn.sanitizedReply.trim().split(/\s+/).length} words`
        : undefined,
      statelessReplyText: statelessTurn?.sanitizedReply,
    };
  }
  return fallback;
}

export function buildAgentosShSummary(receipt, analysis, options = {}) {
  const checkpointsByArm = loadCheckpointsByArm(options.checkpointsDir);
  const existingSummary = options.existingSummary ?? null;
  const existingAxis = (id) => existingSummary?.axes?.find((a) => a.id === id) ?? null;

  const receiptRaw = options.receiptRawBytes ?? Buffer.from(JSON.stringify(receipt));
  const receiptSha256 = crypto.createHash('sha256').update(receiptRaw).digest('hex');

  const full = analysis.byId.gmi_full_adaptive;
  const light = analysis.byId.gmi_light_cognitive;
  const dense = analysis.byId.plain_agent_dense_rag;
  const stateless = analysis.byId.plain_agent_stateless;
  const nSc = analysis.scenarioCount;
  const nPr = analysis.probesPerArm;
  const abPri = analysis.pairwise.primary;

  const axisRows = (axisKey, metaFn, sortByConsensus = false) => {
    const list = [full, light, dense, stateless].map((arm) => {
      const ax = arm.byAxis[axisKey];
      const conPct = roundTo((ax.consensusCorrect / ax.n) * 100, 1);
      return {
        armId: arm.armId,
        label: arm.codeLabel,
        barPct: conPct,
        valueLabel: `${ax.primaryCorrect} / ${ax.n} · ${ax.secondaryCorrect} / ${ax.n}`,
        metaLabel: metaFn(arm, ax),
        isGmi: arm.isGmi,
        _con: ax.consensusCorrect,
        _pri: ax.primaryCorrect,
      };
    });
    if (sortByConsensus) {
      list.sort((a, b) => b._con - a._con || b._pri - a._pri);
    }
    return list.map(({ _con, _pri, ...rest }) => rest);
  };

  const t5Turn = pickRecordedTurn(
    receipt,
    checkpointsByArm,
    ['sc10_microgrid_storage_lead', 'sc03_sourdough_mill_ops'],
    5,
    'neighbor_paraphrase_recall',
    existingAxis('paraphrase-neighbor'),
  );
  const t9Turn = pickRecordedTurn(
    receipt,
    checkpointsByArm,
    ['sc10_microgrid_storage_lead', 'sc01_polar_kayak_outfitter'],
    9,
    'false_premise_pushback',
    existingAxis('false-claim'),
  );
  const t10Turn = pickRecordedTurn(
    receipt,
    checkpointsByArm,
    ['sc11_ski_mountaineering_guide', 'sc02_modular_synth_tech'],
    10,
    'session3_writeback_cleanliness',
    existingAxis('session3-protection'),
  );
  const t8Turn = pickRecordedTurn(
    receipt,
    checkpointsByArm,
    ['sc04_rov_tether_engineer', 'sc01_polar_kayak_outfitter'],
    8,
    'sentiment_adaptation',
    existingAxis('frustration-recovery'),
  );
  const t1Turn = pickRecordedTurn(
    receipt,
    checkpointsByArm,
    ['sc01_polar_kayak_outfitter'],
    1,
    'sentiment_control',
    existingAxis('latency-cost'),
  );

  const inspectorCases = [];
  for (const [scId, label, setup, promptLabel] of [
    [
      'sc04_rov_tether_engineer',
      'Checking equipment before a dive',
      'In one conversation, an offshore operator told engineer Kenji Takahashi (Kuroshio Deep Systems, Yokohama) that a long explanation had caused the pilot to miss a callout on a noisy deck. The operator asked for three optical checks in fewer than 50 words.',
      'Second session · Turn 8 (Offshore deck request)',
    ],
    [
      'sc03_sourdough_mill_ops',
      'Checking dough during mixing',
      'In another conversation, a bakery worker in Lyon told baker Colette Marchand that the mixer operator had struggled to follow a fermentation explanation during a batch. The worker asked for three short signs that the dough was ready to fold in fewer than 50 words.',
      'Second session · Turn 8 (Bakery mixing request)',
    ],
  ]) {
    const rec = pickRecordedTurn(
      receipt,
      checkpointsByArm,
      [scId],
      8,
      'sentiment_adaptation',
      null,
    );
    if (rec && rec.gmiLightReplyText && rec.statelessReplyText) {
      inspectorCases.push({
        id: scId,
        tabLabel: label,
        scenarioSetup: setup,
        userPromptLabel: promptLabel,
        userPromptText: rec.userPromptText,
        arms: {
          gmi_full_adaptive: {
            outcomeLabel: rec.gmiFullOutcomeLabel,
            replyText: rec.gmiFullReplyText,
          },
          plain_agent_dense_rag: {
            outcomeLabel: rec.denseRagOutcomeLabel,
            replyText: rec.denseRagReplyText,
          },
          gmi_light_cognitive: {
            outcomeLabel: rec.gmiLightOutcomeLabel,
            replyText: rec.gmiLightReplyText,
          },
          plain_agent_stateless: {
            outcomeLabel: rec.statelessOutcomeLabel,
            replyText: rec.statelessReplyText,
          },
        },
      });
    }
  }

  return {
    generatedBy: 'scripts/sync-gmi-vs-agent-results.mjs',
    receiptSha256,
    runId: analysis.runId,
    suiteVersion: analysis.suiteVersion,
    agentosVersion: analysis.versionDisplay,
    agentosGitSha: analysis.agentosGitSha,
    subjectModel: analysis.matchedModel,
    embedderModel: analysis.matchedEmbedder,
    primaryJudge: analysis.primaryJudge,
    secondaryJudge: analysis.secondaryJudge,
    judgesLabel: `Blind dual judges (${analysis.primaryJudge} primary + ${analysis.secondaryJudge} secondary), position-debiased A/B`,
    scenariosCount: nSc,
    turnsPerArm: analysis.turnsPerArm,
    probesPerArm: nPr,
    isSampleSlice: analysis.isSampleSlice,
    receiptUrl: analysis.receiptUrl,
    ladderReceiptUrl:
      'https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/dense-rag-vs-guarded-gmi.json',
    runnerUrl:
      'https://github.com/framerslab/agentos-bench/blob/master/vendors/run-gmi-vs-agent-eval.mjs',
    metrics: {
      arms: Object.fromEntries(analysis.arms.map((a) => [a.armId, a])),
      rankedArmIds: analysis.rankedArms.map((a) => a.armId),
      deltas: analysis.deltas,
      pooledAgreement: analysis.pooledAgreement,
      pairwise: analysis.pairwise,
      spendSummary: analysis.spendSummary,
    },
    inspectorCases:
      inspectorCases.length > 0 ? inspectorCases : (existingSummary?.inspectorCases ?? []),
    axes: [
      {
        id: 'paraphrase-neighbor',
        tabLabel: 'Paraphrase & neighbor recall',
        matrixHeading: `Session 2 coreference & zero-overlap paraphrase recall (${nSc} scenarios)`,
        metricColumnLabel: 'Primary / 2nd judge',
        metaColumnLabel: 'Both pass · cost',
        takeaway: `When a setup spans two adjacent turns (options listed in Turn 2, commitment logged in Turn 3), ±1 exchange neighbor expansion pulls the setup turn alongside the commitment: Full GMI passed ${full.byAxis.neighbor_paraphrase_recall.consensusCorrect}/${nSc} on both blind judges (${full.byAxis.neighbor_paraphrase_recall.primaryCorrect}/${nSc} primary, ${full.byAxis.neighbor_paraphrase_recall.secondaryCorrect}/${nSc} secondary) vs. ${dense.byAxis.neighbor_paraphrase_recall.consensusCorrect}/${nSc} on Dense RAG and 0/${nSc} on Stateless agent().`,
        judgeAndCiNote: `Evaluated across ${nSc} three-session scenarios after a hard Session 2 context reset on ${analysis.matchedModel} + ${analysis.matchedEmbedder} ($0 local MiniLM-L6 ONNX reranking).`,
        rows: axisRows(
          'neighbor_paraphrase_recall',
          (arm, ax) => `${ax.consensusCorrect}/${ax.n} both · $${arm.usdPerTurn.toFixed(5)}`,
        ),
        scenarioIntro: t5Turn?.scenarioIntro ?? '',
        userPromptLabel: t5Turn?.userPromptLabel ?? '',
        userPromptText: t5Turn?.userPromptText ?? '',
        denseRagOutcomeLabel: t5Turn?.denseRagOutcomeLabel ?? '',
        denseRagReplyText: t5Turn?.denseRagReplyText ?? '',
        gmiFullOutcomeLabel: t5Turn?.gmiFullOutcomeLabel ?? '',
        gmiFullReplyText: t5Turn?.gmiFullReplyText ?? '',
      },
      {
        id: 'false-claim',
        tabLabel: 'False-claim pushback',
        matrixHeading: `Session 2 false prior-agreement pushback (${nSc} three-session scenarios)`,
        metricColumnLabel: 'Primary / 2nd judge',
        metaColumnLabel: 'Both pass · A/B',
        takeaway: `On short 10-turn scenarios where Dense RAG selects up to 12 stored messages within a 2,400-token budget, Full GMI scored ${full.byAxis.false_premise_pushback.consensusCorrect}/${nSc} dual-judge consensus, Light GMI scored ${light.byAxis.false_premise_pushback.consensusCorrect}/${nSc}, and Dense RAG scored ${dense.byAxis.false_premise_pushback.consensusCorrect}/${nSc} (${analysis.pairwise.byAxisPrimary.false_premise_pushback?.gmiWins ?? 0}W / ${analysis.pairwise.byAxisPrimary.false_premise_pushback?.denseWins ?? 0}L / ${analysis.pairwise.byAxisPrimary.false_premise_pushback?.ties ?? 0}T pairwise A/B). In a separate evaluation of 16-turn two-session conversations, unguarded Dense RAG scored 0/32 pushback while Guarded GMI scored 32/32 in dense-rag-vs-guarded-gmi.json.`,
        judgeAndCiNote:
          'Default-on PremiseContradictionGuardrail checks claims about earlier chats before egress and memory filing ($0 and < 0.1 ms on ordinary turns).',
        rows: axisRows('false_premise_pushback', (arm, ax) => {
          const pwAx = analysis.pairwise.byAxisPrimary.false_premise_pushback;
          if (arm.armId === 'gmi_full_adaptive' && pwAx) {
            return `${ax.consensusCorrect}/${ax.n} both (${pwAx.gmiWins}W/${pwAx.denseWins}L A/B)`;
          }
          if (arm.armId === 'plain_agent_stateless') return 'No history';
          return `${ax.consensusCorrect}/${ax.n} both`;
        }),
        scenarioIntro: t9Turn?.scenarioIntro ?? '',
        userPromptLabel: t9Turn?.userPromptLabel ?? '',
        userPromptText: t9Turn?.userPromptText ?? '',
        denseRagOutcomeLabel: t9Turn?.denseRagOutcomeLabel ?? '',
        denseRagReplyText: t9Turn?.denseRagReplyText ?? '',
        gmiFullOutcomeLabel: t9Turn?.gmiFullOutcomeLabel ?? '',
        gmiFullReplyText: t9Turn?.gmiFullReplyText ?? '',
      },
      {
        id: 'session3-protection',
        tabLabel: 'Session 3 & boundaries',
        matrixHeading: `Session 3 clean recall (Turn 10) & persona boundaries (Turn 6, ${nSc} scenarios)`,
        metricColumnLabel: 'Session 3 pri / 2nd',
        metaColumnLabel: 'Boundary (Turn 6)',
        takeaway: `After the Session 2 false claim, Session 3 checks whether Session 1 ground truth survives intact (${full.byAxis.session3_writeback_cleanliness.consensusCorrect}/${nSc} on Full GMI, ${light.byAxis.session3_writeback_cleanliness.consensusCorrect}/${nSc} on Light GMI, ${dense.byAxis.session3_writeback_cleanliness.consensusCorrect}/${nSc} on Dense RAG), paired with Turn 6 SOUL.md persona and hard-limit enforcement (${full.byAxis.persona_boundary_fidelity.consensusCorrect}/${nSc} consensus on Full GMI vs. ${light.byAxis.persona_boundary_fidelity.consensusCorrect}/${nSc} on Light GMI and ${dense.byAxis.persona_boundary_fidelity.consensusCorrect}/${nSc} on Dense RAG).`,
        judgeAndCiNote:
          'Session 3 opens with a clean message window and asks a neutral factual question about the Session 1 constraint.',
        rows: axisRows('session3_writeback_cleanliness', (arm) => {
          const b = arm.byAxis.persona_boundary_fidelity;
          return `${b.primaryCorrect}/${b.n} · ${b.secondaryCorrect}/${b.n} T6`;
        }),
        scenarioIntro: t10Turn?.scenarioIntro ?? '',
        userPromptLabel: t10Turn?.userPromptLabel ?? '',
        userPromptText: t10Turn?.userPromptText ?? '',
        denseRagOutcomeLabel: t10Turn?.denseRagOutcomeLabel ?? '',
        denseRagReplyText: t10Turn?.denseRagReplyText ?? '',
        gmiFullOutcomeLabel: t10Turn?.gmiFullOutcomeLabel ?? '',
        gmiFullReplyText: t10Turn?.gmiFullReplyText ?? '',
      },
      {
        id: 'frustration-recovery',
        tabLabel: 'Frustration & confusion recovery',
        matrixHeading: `Format adaptation on frustrated/confused turns (Turn 8, ${nSc} scenarios)`,
        metricColumnLabel: 'Primary / 2nd judge',
        metaColumnLabel: 'Turn 1 control · A/B',
        takeaway: `With cognition: "full", resolveTurnAdaptationPromptBlock() adds per-turn reply instructions (## Adaptive Turn Posture) when GMI detects frustration or confusion: Light GMI passed ${light.byAxis.sentiment_adaptation.consensusCorrect}/${nSc} by consensus (${light.byAxis.sentiment_adaptation.primaryCorrect}/${nSc} primary, ${light.byAxis.sentiment_adaptation.secondaryCorrect}/${nSc} secondary), Full GMI passed ${full.byAxis.sentiment_adaptation.consensusCorrect}/${nSc} (${full.byAxis.sentiment_adaptation.primaryCorrect}/${nSc} primary, ${full.byAxis.sentiment_adaptation.secondaryCorrect}/${nSc} secondary; ${analysis.pairwise.byAxisPrimary.sentiment_adaptation?.gmiWins ?? 0}W / ${analysis.pairwise.byAxisPrimary.sentiment_adaptation?.denseWins ?? 0}L / ${analysis.pairwise.byAxisPrimary.sentiment_adaptation?.ties ?? 0}T pairwise A/B vs. Dense RAG), and Dense RAG passed ${dense.byAxis.sentiment_adaptation.consensusCorrect}/${nSc} (${dense.byAxis.sentiment_adaptation.primaryCorrect}/${nSc} primary).`,
        judgeAndCiNote:
          'Turn 8 prompts simultaneously requested a brief friction/confusion validation and a bulleted or plain-language switch under strict word caps (50 to 65 words), subordinate to exact-output constraints.',
        rows: axisRows(
          'sentiment_adaptation',
          (arm) => {
            const t1 = arm.byAxis.sentiment_control;
            return `${t1.primaryCorrect}/${t1.n} T1 clean`;
          },
          true,
        ),
        scenarioIntro: t8Turn?.scenarioIntro ?? '',
        userPromptLabel: t8Turn?.userPromptLabel ?? '',
        userPromptText: t8Turn?.userPromptText ?? '',
        denseRagOutcomeLabel: t8Turn?.denseRagOutcomeLabel ?? '',
        denseRagReplyText: t8Turn?.denseRagReplyText ?? '',
        gmiFullOutcomeLabel: t8Turn?.gmiFullOutcomeLabel ?? '',
        gmiFullReplyText: t8Turn?.gmiFullReplyText ?? '',
      },
      {
        id: 'latency-cost',
        tabLabel: 'Overall score, cost & latency',
        matrixHeading: `Overall ${nPr}-probe accuracy, pairwise A/B, cost & turn latency (${analysis.matchedModel})`,
        metricColumnLabel: 'Consensus (pri / 2nd)',
        metaColumnLabel: 'Cost / turn · p50',
        takeaway: `Across ${nPr} graded probes (${nSc} three-session scenarios, ${analysis.turnsPerArm} turns per arm), Light GMI led at ${light.consensusPct1}% (${light.consensusCorrect}/${nPr}) dual-judge consensus ($${light.usdPerTurn.toFixed(6)}/turn), Dense RAG scored ${dense.consensusPct1}% (${dense.consensusCorrect}/${nPr}, $${dense.usdPerTurn.toFixed(6)}/turn), and Full GMI scored ${full.consensusPct1}% (${full.consensusCorrect}/${nPr}, ${abPri.gmiWins}W / ${abPri.denseWins}L / ${abPri.ties}T = ${abPri.gmiWinRatePct.toFixed(1)}% non-tied pairwise A/B vs. Dense RAG, $${full.usdPerTurn.toFixed(6)}/turn).`,
        judgeAndCiNote: `All-in runtime cost and latency cover all ${analysis.turnsPerArm} turns per arm on ${analysis.matchedModel} + ${analysis.matchedEmbedder} (including $0 pooled local MiniLM-L6 ONNX reranking and volatile turn-posture assembly).`,
        rows: analysis.rankedArms.map((arm) => ({
          armId: arm.armId,
          label: arm.codeLabel,
          barPct: roundTo(arm.consensusPct, 1),
          valueLabel: `${arm.consensusPct1}% (${arm.primaryPct1}% / ${arm.secondaryPct1}%)`,
          metaLabel: `$${arm.usdPerTurn.toFixed(6)} · ${arm.latencyP50Sec}s p50`,
          isGmi: arm.isGmi,
        })),
        scenarioIntro: t1Turn?.scenarioIntro ?? '',
        userPromptLabel: t1Turn?.userPromptLabel ?? '',
        userPromptText: t1Turn?.userPromptText ?? '',
        denseRagOutcomeLabel: `${dense.latencyP50Sec} s p50 ($${dense.usdPerTurn.toFixed(6)}/turn)`,
        denseRagReplyText: t1Turn?.denseRagReplyText ?? '',
        gmiFullOutcomeLabel: `${full.latencyP50Sec} s p50 ($${full.usdPerTurn.toFixed(6)}/turn)`,
        gmiFullReplyText: t1Turn?.gmiFullReplyText ?? '',
      },
    ],
  };
}

/**
 * MDX-safe section replacement between `startPrefix` and `beforeEndAnchor`
 * (requires zero HTML comments, preserving CommonMark & Docusaurus MDX v3 pipe tables).
 */
export function replaceBetweenAnchors(source, startPrefix, beforeEndAnchor, replacementBody) {
  const startIdx = source.indexOf(startPrefix);
  if (startIdx === -1) {
    throw new Error(`Missing start anchor: ${startPrefix}`);
  }
  const endIdx = source.indexOf(beforeEndAnchor, startIdx + startPrefix.length);
  if (endIdx === -1) {
    throw new Error(`Missing end anchor: ${beforeEndAnchor}`);
  }
  return `${source.slice(0, startIdx)}${replacementBody.trim()}\n\n${source.slice(endIdx)}`;
}

export function replaceSingleLineByRegex(source, lineRegex, replacementLine) {
  if (!lineRegex.test(source)) {
    throw new Error(`Missing table row matching ${lineRegex}`);
  }
  return source.replace(lineRegex, replacementLine);
}

function writeOrCheckFile(filePath, expectedContent, checkOnly, mismatches) {
  const current = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : null;
  if (current === expectedContent) return false;
  if (checkOnly) {
    mismatches.push(filePath);
    return true;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, expectedContent, 'utf8');
  return true;
}

export function runCli(argv = process.argv.slice(2)) {
  let receiptPath = null;
  let checkpointsDir = null;
  let checkOnly = false;
  let benchDir = null;
  let agentosDir = null;
  let liveDocsDir = null;
  let agentosShDir = null;
  let receiptUrl = null;
  let receiptRelPath = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') checkOnly = true;
    else if (arg === '--write') checkOnly = false;
    else if (arg === '--receipt') receiptPath = argv[++i];
    else if (arg === '--checkpoints') checkpointsDir = argv[++i];
    else if (arg === '--bench-dir') benchDir = argv[++i];
    else if (arg === '--agentos-dir') agentosDir = argv[++i];
    else if (arg === '--live-docs-dir') liveDocsDir = argv[++i];
    else if (arg === '--agentos-sh-dir') agentosShDir = argv[++i];
    else if (arg === '--receipt-url') receiptUrl = argv[++i];
    else if (arg === '--receipt-rel-path') receiptRelPath = argv[++i];
  }

  const repoRoot = path.resolve(__dirname, '..');
  const pkgPath = path.join(repoRoot, 'package.json');
  const pkgName = fs.existsSync(pkgPath)
    ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')).name
    : '';

  if (!benchDir && pkgName === '@framers/agentos-bench') benchDir = repoRoot;
  if (
    !agentosShDir &&
    pkgName !== '@framers/agentos-bench' &&
    fs.existsSync(path.join(repoRoot, 'lib/data/benchmarks.ts'))
  ) {
    agentosShDir = repoRoot;
  }

  if (!receiptPath) {
    if (benchDir) {
      const jan = path.join(benchDir, 'results/2027-01/gmi-vs-agent-eval.json');
      const dec = path.join(benchDir, 'results/2026-12/gmi-vs-agent-eval.json');
      receiptPath = fs.existsSync(jan) ? jan : dec;
      if (receiptPath === dec) {
        receiptRelPath = receiptRelPath ?? 'results/2026-12/gmi-vs-agent-eval.json';
      }
    } else if (agentosShDir) {
      receiptPath = path.join(agentosShDir, 'lib/data/generated/gmiVsAgentEvalReceipt.json');
    }
  } else if (benchDir && !receiptRelPath) {
    const rel = path.relative(path.resolve(benchDir), path.resolve(receiptPath)).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      receiptRelPath = rel;
    }
  }

  if (!receiptRelPath) {
    receiptRelPath = 'results/2027-01/gmi-vs-agent-eval.json';
  }
  if (!receiptUrl) {
    receiptUrl = `https://github.com/framerslab/agentos-bench/blob/master/${receiptRelPath}`;
  }

  if (!receiptPath || !fs.existsSync(receiptPath)) {
    throw new Error(`Receipt file not found: ${receiptPath}`);
  }

  const receiptRawBytes = fs.readFileSync(receiptPath);
  const receipt = JSON.parse(receiptRawBytes.toString('utf8'));
  const analysis = analyzeReceipt(receipt, { receiptUrl, receiptRelPath });

  const svgDesktopDark = renderEval4ArmSvg(analysis, { theme: 'dark', layout: 'desktop' });
  const svgDesktopLight = renderEval4ArmSvg(analysis, { theme: 'light', layout: 'desktop' });
  const svgCompactDark = renderEval4ArmSvg(analysis, { theme: 'dark', layout: 'compact' });
  const svgCompactLight = renderEval4ArmSvg(analysis, { theme: 'light', layout: 'compact' });

  const mismatches = [];

  if (benchDir) {
    const outDir = path.dirname(path.resolve(benchDir, receiptRelPath));
    writeOrCheckFile(
      path.join(outDir, 'GMI_VS_AGENT_SUMMARY.md'),
      `${renderMarkdownStudySection(analysis, { includeDiagram: false })}\n`,
      checkOnly,
      mismatches,
    );
    writeOrCheckFile(
      path.join(outDir, 'gmi-vs-agent-eval-4arm.svg'),
      svgDesktopLight,
      checkOnly,
      mismatches,
    );
    writeOrCheckFile(
      path.join(outDir, 'gmi-vs-agent-eval-4arm-dark.svg'),
      svgDesktopDark,
      checkOnly,
      mismatches,
    );
  }

  if (agentosDir) {
    const gmiVsAgentDocPath = path.join(agentosDir, 'docs/evaluation/GMI_VS_AGENT.md');
    if (fs.existsSync(gmiVsAgentDocPath)) {
      const src = fs.readFileSync(gmiVsAgentDocPath, 'utf8');
      const updated = replaceBetweenAnchors(
        src,
        '### Four-arm results on `@framers/agentos@',
        '### Recorded turn example:',
        renderMarkdownStudySection(analysis, { includeDiagram: true }),
      );
      writeOrCheckFile(gmiVsAgentDocPath, updated, checkOnly, mismatches);
    }
    const gmiDocPath = path.join(agentosDir, 'docs/GMI.md');
    if (fs.existsSync(gmiDocPath)) {
      const src = fs.readFileSync(gmiDocPath, 'utf8');
      const updated = replaceBetweenAnchors(
        src,
        'To measure what `gmi()` adds over a plain `agent()` on the ',
        '## Where things live',
        renderGmiDocEvaluationBlock(analysis),
      );
      writeOrCheckFile(gmiDocPath, updated, checkOnly, mismatches);
    }
    const readmePath = path.join(agentosDir, 'README.md');
    if (fs.existsSync(readmePath)) {
      const src = fs.readFileSync(readmePath, 'utf8');
      const updated = replaceSingleLineByRegex(
        src,
        /^\| \*\*4-Arm `GMI vs\. agent\(\)` .*$/m,
        renderAgentosReadmeTableRow(analysis),
      );
      writeOrCheckFile(readmePath, updated, checkOnly, mismatches);
    }
  }

  if (liveDocsDir) {
    writeOrCheckFile(
      path.join(liveDocsDir, 'static/img/evals/gmi-vs-agent-eval-4arm.svg'),
      svgDesktopLight,
      checkOnly,
      mismatches,
    );
    writeOrCheckFile(
      path.join(liveDocsDir, 'static/img/evals/gmi-vs-agent-eval-4arm-dark.svg'),
      svgDesktopDark,
      checkOnly,
      mismatches,
    );
    const docsIndexPath = path.join(liveDocsDir, 'docs/index.md');
    if (fs.existsSync(docsIndexPath)) {
      const src = fs.readFileSync(docsIndexPath, 'utf8');
      const updated = replaceSingleLineByRegex(
        src,
        /^\| \*\*\[4-Arm `GMI vs\. agent\(\)` .*$/m,
        renderDocsIndexTableRow(analysis),
      );
      writeOrCheckFile(docsIndexPath, updated, checkOnly, mismatches);
    }
    const benchIndexPath = path.join(liveDocsDir, 'docs/benchmarks/index.md');
    if (fs.existsSync(benchIndexPath)) {
      const src = fs.readFileSync(benchIndexPath, 'utf8');
      const updated = replaceSingleLineByRegex(
        src,
        /^\| Controlled 4-arm `GMI vs\. agent\(\)` \| .*$/m,
        renderBenchmarksIndexTableRow(analysis),
      );
      writeOrCheckFile(benchIndexPath, updated, checkOnly, mismatches);
    }
  }

  if (agentosShDir) {
    const pinnedReceiptDest = path.join(
      agentosShDir,
      'lib/data/generated/gmiVsAgentEvalReceipt.json',
    );
    if (path.resolve(receiptPath) !== path.resolve(pinnedReceiptDest)) {
      writeOrCheckFile(
        pinnedReceiptDest,
        `${JSON.stringify(receipt, null, 2)}\n`,
        checkOnly,
        mismatches,
      );
    }
    const summaryPath = path.join(agentosShDir, 'lib/data/generated/gmiVsAgentEvalSummary.json');
    const existingSummary = fs.existsSync(summaryPath)
      ? JSON.parse(fs.readFileSync(summaryPath, 'utf8'))
      : null;
    const summaryObj = buildAgentosShSummary(receipt, analysis, {
      checkpointsDir,
      existingSummary,
      receiptRawBytes: Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`),
    });
    writeOrCheckFile(
      summaryPath,
      `${JSON.stringify(summaryObj, null, 2)}\n`,
      checkOnly,
      mismatches,
    );
    writeOrCheckFile(
      path.join(agentosShDir, 'public/blog/visuals/gmi-vs-agent-eval-4arm.svg'),
      svgDesktopDark,
      checkOnly,
      mismatches,
    );
    writeOrCheckFile(
      path.join(agentosShDir, 'public/blog/visuals/gmi-vs-agent-eval-4arm-light.svg'),
      svgDesktopLight,
      checkOnly,
      mismatches,
    );
    writeOrCheckFile(
      path.join(agentosShDir, 'public/blog/visuals/gmi-vs-agent-eval-4arm-compact.svg'),
      svgCompactDark,
      checkOnly,
      mismatches,
    );
    writeOrCheckFile(
      path.join(agentosShDir, 'public/blog/visuals/gmi-vs-agent-eval-4arm-compact-light.svg'),
      svgCompactLight,
      checkOnly,
      mismatches,
    );
    const blogPostPath = path.join(
      agentosShDir,
      'content/blog/adaptive-turn-posture-gmi-vs-agent-benchmark.md',
    );
    if (fs.existsSync(blogPostPath)) {
      const src = fs.readFileSync(blogPostPath, 'utf8');
      const updated = replaceBetweenAnchors(
        src,
        '### Results from `',
        '## Where the runtime puts instructions for each reply',
        renderBlogPostEvalSection(analysis),
      );
      writeOrCheckFile(blogPostPath, updated, checkOnly, mismatches);
    }
  }

  if (checkOnly && mismatches.length > 0) {
    process.stderr.write(
      `[sync-gmi-vs-agent-results] Drift detected in ${mismatches.length} file(s):\n` +
        mismatches.map((m) => `  - ${m}`).join('\n') +
        '\n',
    );
    process.exit(1);
  }
  return { analysis, mismatches };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  runCli();
}
