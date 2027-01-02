/**
 * @file GmiVsAgentSync.spec.ts
 * @description Drift and statistical integrity tests for `scripts/sync-gmi-vs-agent-results.mjs`
 * ensuring committed Markdown summaries and light/dark 4-arm SVGs match the canonical
 * `gmi-vs-agent-eval.json` receipt byte-for-byte with zero manual copy-paste drift.
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error - plain ESM module outside tsconfig rootDir
import {
  analyzeReceipt,
  kappa,
  renderEval4ArmSvg,
  renderMarkdownStudySection,
  wilson,
} from '../scripts/sync-gmi-vs-agent-results.mjs';

describe('sync-gmi-vs-agent-results programmatic pipeline', () => {
  it('computes exact Wilson 95% confidence intervals and pooled Cohen kappa on worked examples', () => {
    const [low, high] = wilson(60, 72);
    expect(low).toBeCloseTo(0.7309, 4);
    expect(high).toBeCloseTo(0.902, 3);
    expect(kappa({ both: 20, onlyA: 1, onlyB: 2, neither: 1 })).toBeCloseTo(1 / 3, 10);
  });

  it('keeps committed GMI_VS_AGENT_SUMMARY.md and light/dark 4-arm SVGs byte-synced with the active receipt', () => {
    const root = process.cwd();
    const janReceiptPath = path.join(root, 'results/2027-01/gmi-vs-agent-eval.json');
    const decReceiptPath = path.join(root, 'results/2026-12/gmi-vs-agent-eval.json');
    const activeReceiptPath = fs.existsSync(janReceiptPath) ? janReceiptPath : decReceiptPath;
    const relPath = path.relative(root, activeReceiptPath).replace(/\\/g, '/');
    const outDir = path.dirname(activeReceiptPath);

    const receipt = JSON.parse(fs.readFileSync(activeReceiptPath, 'utf8'));
    const analysis = analyzeReceipt(receipt, {
      receiptRelPath: relPath,
      receiptUrl: `https://github.com/framerslab/agentos-bench/blob/master/${relPath}`,
    });

    // Preserves historical December 2026 v0.27.7 receipt untouched
    expect(fs.existsSync(decReceiptPath)).toBe(true);

    const expectedMd = `${renderMarkdownStudySection(analysis, { includeDiagram: false })}\n`;
    const expectedLightSvg = renderEval4ArmSvg(analysis, { theme: 'light', layout: 'desktop' });
    const expectedDarkSvg = renderEval4ArmSvg(analysis, { theme: 'dark', layout: 'desktop' });

    expect(fs.readFileSync(path.join(outDir, 'GMI_VS_AGENT_SUMMARY.md'), 'utf8')).toBe(expectedMd);
    expect(fs.readFileSync(path.join(outDir, 'gmi-vs-agent-eval-4arm.svg'), 'utf8')).toBe(
      expectedLightSvg,
    );
    expect(fs.readFileSync(path.join(outDir, 'gmi-vs-agent-eval-4arm-dark.svg'), 'utf8')).toBe(
      expectedDarkSvg,
    );

    // Every font-size in both SVGs must meet the >= 14.5px accessibility floor
    for (const svg of [expectedLightSvg, expectedDarkSvg]) {
      const sizes = [...svg.matchAll(/font-size:\s*([0-9.]+)px/g)].map((m) => Number(m[1]));
      expect(sizes.length).toBeGreaterThan(0);
      for (const s of sizes) {
        expect(s).toBeGreaterThanOrEqual(14.5);
      }
    }
  });
});
