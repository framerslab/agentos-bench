# January 2027 Verified Benchmark Receipts

Plain-Git JSON evaluation receipts, programmatically generated Markdown summaries, and light/dark 4-arm SVG charts for January 2027 evaluations in [`framerslab/agentos-bench`](../../README.md).

## Receipts & Programmatically Synced Artifacts

| Suite | Canonical Receipt JSON | Synced Summary & Charts | Generator & Drift Check |
| --- | --- | --- | --- |
| **Controlled 4-Arm `GMI vs. agent()` Multi-Session Suite** | [`gmi-vs-agent-eval.json`](./gmi-vs-agent-eval.json) ([historical `0.27.7` baseline](../2026-12/gmi-vs-agent-eval.json)) | [`GMI_VS_AGENT_SUMMARY.md`](./GMI_VS_AGENT_SUMMARY.md) · [`gmi-vs-agent-eval-4arm.svg`](./gmi-vs-agent-eval-4arm.svg) · [`gmi-vs-agent-eval-4arm-dark.svg`](./gmi-vs-agent-eval-4arm-dark.svg) | [`scripts/sync-gmi-vs-agent-results.mjs`](../../scripts/sync-gmi-vs-agent-results.mjs) (`--check` enforced in [`tests/GmiVsAgentSync.spec.ts`](../../tests/GmiVsAgentSync.spec.ts)) |

For all fourteen December 2026 `LongMemEval-S`, `LoCoMo`, `16`-persona continuity, `PremiseGuard` anti-gaslighting, and streaming redaction receipts, see [`../2026-12/README.md`](../2026-12/README.md).
