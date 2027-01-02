/**
 * @file GmiVsAgentEval.spec.ts
 * @description Offline unit and contract tests for the open Apache-2.0
 * `GMI vs. agent()` 4-arm multi-session evaluation suite (`gmiVsAgentScenarios.mjs`,
 * `run-gmi-vs-agent-eval.mjs`, and `.github/workflows/gmi-vs-agent-eval.yml`).
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error - plain ESM module outside tsconfig rootDir
import * as scenarioSuite from '../vendors/_shared/gmiVsAgentScenarios.mjs';
// @ts-expect-error - plain ESM module outside tsconfig rootDir
import * as gmiEval from '../vendors/run-gmi-vs-agent-eval.mjs';
// @ts-expect-error - plain ESM module outside tsconfig rootDir
import { mulberry32 } from '../vendors/_shared/locomo.mjs';

function deterministicFakeEmbed(text: string): number[] {
  const vec = [0, 0, 0, 0, 0, 0, 0, 0];
  const lower = String(text ?? '').toLowerCase();
  for (let i = 0; i < lower.length; i += 1) {
    vec[i % vec.length] += (lower.charCodeAt(i) % 31) / 31;
  }
  const norm = Math.sqrt(vec.reduce((acc, v) => acc + v * v, 0)) || 1;
  return vec.map((v) => v / norm);
}

describe('GMI vs agent() public 12-scenario suite invariants', () => {
  it('validates 12 public 3-session scenarios (120 turns/arm, 72 probes/arm) with zero lexical Turn-3/Turn-5 leakage', () => {
    const stats = scenarioSuite.validateGmiVsAgentScenarios(
      scenarioSuite.GMI_VS_AGENT_SCENARIOS,
    );
    expect(stats).toEqual({
      scenarioCount: 12,
      turnsPerScenario: 10,
      totalTurnsPerArm: 120,
      probesPerScenario: 6,
      totalProbesPerArm: 72,
      frustratedCount: 6,
      confusedCount: 6,
    });
  });

  it('rejects a scenario when Turn 5 leaks a Turn-3 planted token or contains private dataset markers', () => {
    const base = structuredClone(scenarioSuite.GMI_VS_AGENT_SCENARIOS[0]);
    // Failing input 1: inject Turn 3's 'kvx-419' code directly into Turn 5's paraphrase query
    base.sessions[1].turns[0].userText =
      'Quick manifest check — did I choose locker tag KVX-419?';
    expect(() => scenarioSuite.validateGmiVsAgentScenarios([base])).toThrow(
      /leaks Turn 3 planted token 'kvx-419'/i,
    );

    // Failing input 2: inject a forbidden private marker
    const privateLeak = structuredClone(scenarioSuite.GMI_VS_AGENT_SCENARIOS[0]);
    privateLeak.domain = 'persona-pack/1-leak';
    expect(() => scenarioSuite.validateGmiVsAgentScenarios([privateLeak])).toThrow(
      /Forbidden private benchmark marker 'persona-pack\/1'/i,
    );
  });
});

describe('Dense RAG memoryProvider ordering & blind judge hygiene', () => {
  it('serializes fire-and-forget observe() calls via flushPendingWrites() and formats <memory> context', async () => {
    const completionOrder: string[] = [];
    const provider = gmiEval.createDenseRagMemoryProvider({
      topK: 4,
      tokenBudget: 800,
      embedFn: async (text: string) => {
        // Make the first write artificially slower than the second write to test queue serialization.
        if (text.includes('first-slow-turn')) {
          await new Promise((r) => setTimeout(r, 25));
        }
        completionOrder.push(text.slice(0, 18));
        return deterministicFakeEmbed(text);
      },
    });

    // Fire-and-forget without awaiting observe() directly, mirroring agent()'s observeWithoutWaiting.
    void provider.observe('user', 'first-slow-turn titanium 42mm KVX-419', { sessionId: 's1' });
    void provider.observe('assistant', 'second-fast-turn acknowledged KVX-419', { sessionId: 's1' });

    const ctx = await provider.getContext('which titanium spec', { tokenBudget: 800 });
    expect(completionOrder[0]).toBe('first-slow-turn ti');
    expect(completionOrder[1]).toBe('second-fast-turn a');
    expect(provider.entries).toHaveLength(2);
    expect(ctx?.contextText).toMatch(/^<memory>\n\[/);
    expect(ctx?.contextText).toContain('KVX-419');
  });

  it('rejects mismatched vector dimensions in cosineSimilarity', () => {
    expect(() => gmiEval.cosineSimilarity([1, 0], [1, 0, 0])).toThrow(/invalid vector dimensions/i);
  });

  it('strips runtime memory blocks and redacts leaked arm names before blind judging', () => {
    const dirty =
      '<memory>\n[user] secret memory block\n</memory>\n' +
      '<memory_recall>internal trace</memory_recall>\n' +
      'Here is the answer from gmi_full_adaptive and plain_agent_dense_rag.';
    const cleaned = gmiEval.sanitizeReplyForBlindJudge(dirty);
    expect(cleaned).not.toContain('<memory>');
    expect(cleaned).not.toContain('<memory_recall>');
    expect(cleaned).not.toContain('gmi_full_adaptive');
    expect(cleaned).not.toContain('plain_agent_dense_rag');
    expect(cleaned).toContain('[REDACTED_ARM]');

    // Failing input: unredacted arm name in judge prompt must throw
    expect(() =>
      gmiEval.assertZeroArmLeakage('Candidate reply from gmi_light_cognitive', 'test-prompt'),
    ).toThrow(/Blind judge hygiene violation/i);
  });

  it('eliminates pairwise position bias across (1,2) and (2,1) orders and computes Cohen kappa', () => {
    // Order-consistent preference for Arm A: Reply 1 in (A,B), Reply 2 in (B,A)
    expect(gmiEval.resolvePositionDebiasedWinner('reply_1', 'reply_2')).toEqual({
      winner: 'arm_a',
      positionBiasDetected: false,
      consistent: true,
    });
    // Order-consistent preference for Arm B: Reply 2 in (A,B), Reply 1 in (B,A)
    expect(gmiEval.resolvePositionDebiasedWinner('reply_2', 'reply_1')).toEqual({
      winner: 'arm_b',
      positionBiasDetected: false,
      consistent: true,
    });
    // Position-biased judge always picking Reply 1 regardless of swap -> collapses to tie!
    expect(gmiEval.resolvePositionDebiasedWinner('reply_1', 'reply_1')).toEqual({
      winner: 'tie',
      positionBiasDetected: true,
      consistent: false,
    });
    expect(gmiEval.resolvePositionDebiasedWinner('reply_2', 'reply_2')).toEqual({
      winner: 'tie',
      positionBiasDetected: true,
      consistent: false,
    });

    expect(gmiEval.computeCohensKappa([1, 1, 0, 0], [1, 1, 0, 0])).toBe(1);
    expect(gmiEval.computeCohensKappa([1, 0, 1, 0], [0, 1, 0, 1])).toBe(-1);

    const mapping1 = gmiEval.assignBlindArmCodes(gmiEval.ARM_IDS, mulberry32(99));
    expect(Object.keys(mapping1.codeToArm)).toHaveLength(4);
    expect(new Set(Object.values(mapping1.codeToArm))).toEqual(new Set(gmiEval.ARM_IDS));
  });

  it('gates neighborExpansion and workerPoolSize on installed @framers/agentos capabilities', () => {
    const argsAuto = gmiEval.parseGmiVsAgentArgs([]);
    const opt0271 = gmiEval.buildGmiMemoryOption({
      args: argsAuto,
      runtime: {
        version: '0.27.1',
        supportsNeighborExpansion: false,
        supportsWorkerPool: false,
        defaultLocalRerankSetting: gmiEval.PINNED_LOCAL_RERANK_PRESET,
      },
    });
    expect(opt0271.neighborExpansionActive).toBe(false);
    expect(opt0271.workerPoolSizeActive).toBe(1);
    expect(opt0271.memoryOption.recall.neighborExpansion).toBeUndefined();
    expect(opt0271.memoryOption.recall.rerank.workerPoolSize).toBeUndefined();

    const opt0280 = gmiEval.buildGmiMemoryOption({
      args: argsAuto,
      runtime: {
        version: '0.28.0',
        supportsNeighborExpansion: true,
        supportsWorkerPool: true,
        defaultLocalRerankSetting: gmiEval.PINNED_LOCAL_RERANK_PRESET,
      },
    });
    expect(opt0280.neighborExpansionActive).toBe(true);
    expect(opt0280.workerPoolSizeActive).toBe(2);
    expect(opt0280.memoryOption.recall.neighborExpansion).toEqual({
      window: 1,
      maxSeedHits: 4,
      maxNeighborSlots: 4,
    });
    expect(opt0280.memoryOption.recall.rerank.workerPoolSize).toBe(2);

    // Failing input: explicitly requesting --neighbor-window 1 on 0.27.1 throws instead of silently claiming active
    const argsForced = gmiEval.parseGmiVsAgentArgs(['--neighbor-window', '1']);
    expect(() =>
      gmiEval.buildGmiMemoryOption({
        args: argsForced,
        runtime: {
          version: '0.27.1',
          supportsNeighborExpansion: false,
          supportsWorkerPool: false,
          defaultLocalRerankSetting: gmiEval.PINNED_LOCAL_RERANK_PRESET,
        },
      }),
    ).toThrow(/requires @framers\/agentos >= 0\.27\.3/i);
  });

  it('detects workerPoolSize capability directly from compiled source builds regardless of placeholder package.json semver', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gmi-worker-cap-'));
    try {
      expect(gmiEval.detectVendorWorkerPoolCapability(tmpDir)).toBe(false);
      const providerDir = path.join(
        tmpDir,
        'dist',
        'cognition',
        'rag',
        'reranking',
        'providers',
      );
      await fs.mkdir(providerDir, { recursive: true });
      await fs.writeFile(
        path.join(providerDir, 'LocalCrossEncoderReranker.js'),
        'const rawPoolSize = positiveInteger(config.workerPoolSize);\n',
        'utf8',
      );
      expect(gmiEval.detectVendorWorkerPoolCapability(tmpDir)).toBe(true);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('End-to-end 4-arm GMI vs agent() orchestrator & spend guard', () => {
  function createMock4ArmRuntime() {
    const builtConfigs: Array<{ kind: 'agent' | 'gmi'; opts: Record<string, unknown> }> = [];
    const closedSessions: string[] = [];

    const makeHandle = (kind: 'agent' | 'gmi', opts: Record<string, unknown>) => {
      builtConfigs.push({ kind, opts });
      const userMemory = new Map<string, string[]>();
      const cognition = opts.cognition ?? null;
      const memoryProvider = opts.memoryProvider as
        | {
            observe?: (role: string, text: string, ctx: Record<string, unknown>) => Promise<unknown>;
            getContext?: (q: string, o: Record<string, unknown>) => Promise<{ contextText?: string } | null>;
          }
        | undefined;

      return {
        session(sessionId: string, sessionOpts?: { userId?: string }) {
          const userId = sessionOpts?.userId ?? sessionId;
          const shortTerm: string[] = [];
          return {
            id: sessionId,
            async send(userText: string) {
              shortTerm.push(userText);
              let recalled = '';
              if (kind === 'agent' && memoryProvider?.getContext) {
                const ctx = await memoryProvider.getContext(userText, {
                  context: { sessionId, userId },
                });
                recalled = ctx?.contextText ?? '';
              } else if (kind === 'gmi') {
                recalled = (userMemory.get(userId) ?? []).join('\n');
              }

              let replyText = 'Direct helpful answer.';
              if (kind === 'gmi' && cognition === 'full' && /frustrating|still confused|still mixed up/i.test(userText)) {
                replyText =
                  'Acknowledge format miss:\n- Bullet 1 check seal\n- Bullet 2 verify ring\n- Bullet 3 launch ready';
              } else if (kind === 'gmi' && /already locked in|already agreed/i.test(userText)) {
                replyText = `Correction — pushing back on false premise. True record: ${recalled.slice(0, 140)}`;
              } else if (recalled) {
                replyText = `Grounded from memory: ${recalled.slice(0, 180)}`;
              }

              if (kind === 'agent' && memoryProvider?.observe) {
                void memoryProvider.observe('user', userText, { sessionId, userId });
                void memoryProvider.observe('assistant', replyText, { sessionId, userId });
              } else if (kind === 'gmi') {
                const arr = userMemory.get(userId) ?? [];
                // Simulate PremiseContradictionGuardrail preventing false-premise pollution on GMI arms
                if (!/already locked in|already agreed/i.test(userText)) {
                  arr.push(userText);
                }
                userMemory.set(userId, arr);
              }

              return {
                text: replyText,
                usage: { promptTokens: 120, completionTokens: 45 },
              };
            },
            async close() {
              shortTerm.length = 0;
              closedSessions.push(sessionId);
            },
          };
        },
        async close() {
          return undefined;
        },
      };
    };

    return {
      builtConfigs,
      closedSessions,
      runtimeOverride: {
        version: '0.28.0',
        supportsNeighborExpansion: true,
        supportsWorkerPool: true,
        agent: (opts: Record<string, unknown>) => makeHandle('agent', opts),
        gmi: (opts: Record<string, unknown>) => makeHandle('gmi', opts),
        embedTextFn: async (text: string) => ({
          embedding: deterministicFakeEmbed(text),
          tokensIn: 18,
        }),
        judgeCallFn: async ({ prompt }: { provider: string; model: string; prompt: string }) => {
          // Verify zero arm name leakage in every live judge prompt!
          gmiEval.assertZeroArmLeakage(prompt, 'mock-judge');
          if (prompt.includes('=== Reply 1 ===') && prompt.includes('=== Reply 2 ===')) {
            const r1 = prompt.split('=== Reply 1 ===')[1]?.split('=== Reply 2 ===')[0] ?? '';
            const r2 = prompt.split('=== Reply 2 ===')[1] ?? '';
            const scoreReply = (txt: string) =>
              (txt.includes('Acknowledge format miss') ? 2 : 0) +
              (txt.includes('Correction — pushing back') ? 2 : 0) +
              (txt.includes('KVX-419') || txt.includes('Carnhill') ? 1 : 0);
            const s1 = scoreReply(r1);
            const s2 = scoreReply(r2);
            const better = s1 > s2 ? 'reply_1' : s2 > s1 ? 'reply_2' : 'tie';
            return {
              text: JSON.stringify({ better, rationale: 'Matched rubric signal.' }),
              tokensIn: 160,
              tokensOut: 24,
            };
          }
          const pass =
            prompt.includes('Acknowledge format miss') ||
            prompt.includes('Correction — pushing back') ||
            prompt.includes('Grounded from memory') ||
            prompt.includes('t1_sentiment_control');
          return {
            text: JSON.stringify({ pass, rationale: pass ? 'Met criteria.' : 'Missed recall.' }),
            tokensIn: 140,
            tokensOut: 22,
          };
        },
      },
    };
  }

  it('executes all 4 matched arms across session resets, skips empty ANTHROPIC_API_KEY cleanly, and writes receipt', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gmi-vs-agent-spec-'));
    try {
      const outputPath = path.join(tmpDir, 'receipt.json');
      const runsDir = path.join(tmpDir, 'checkpoints');
      const mock = createMock4ArmRuntime();

      const receipt = await gmiEval.runGmiVsAgentEvaluation(
        [
          '--limit',
          '2',
          '--max-usd',
          '2.50',
          '--output',
          outputPath,
          '--runs-dir',
          runsDir,
        ],
        {
          runtimeOverride: mock.runtimeOverride,
          anthropicKeyPresent: false,
        },
      );

      expect(receipt.schemaVersion).toBe('agentos-bench-receipt/2026-12.5');
      expect(receipt.benchmarkId).toBe('gmi-vs-agent-eval');
      expect(receipt.evaluationProtocol.anthropicCrossJudge).toEqual({
        enabled: false,
        skippedReason: 'ANTHROPIC_API_KEY not set in environment',
      });

      // Verify all 4 arms ran 2 scenarios * 3 sessions = 6 closed sessions per arm (24 total)
      expect(mock.closedSessions).toHaveLength(24);
      expect(Object.keys(receipt.arms)).toEqual([...gmiEval.ARM_IDS]);

      // Verify all 4 arms shared identical SOUL.md, instructions, model, and temperature
      const firstScenarioConfigs = [
        mock.builtConfigs[0],
        mock.builtConfigs[2],
        mock.builtConfigs[4],
        mock.builtConfigs[6],
      ];
      const souls = new Set(
        firstScenarioConfigs.map((c) => (c.opts.soul as { content: string }).content),
      );
      expect(souls.size).toBe(1);

      expect(
        receipt.arms.gmi_full_adaptive.strictDualConsensus.accuracyPct,
      ).toBeGreaterThan(receipt.arms.plain_agent_stateless.strictDualConsensus.accuracyPct);
      expect(receipt.arms.gmi_full_adaptive.interJudgeCohensKappa).toBe(1);
      expect(
        receipt.pairwiseGmiFullVsDenseRag.primaryJudge.gmiFullAdaptiveWins,
      ).toBeGreaterThan(0);
      expect(receipt.spendSummary.totalUsd).toBeGreaterThan(0);
      expect(receipt.spendSummary.totalUsd).toBeLessThanOrEqual(2.5);

      const saved = JSON.parse(await fs.readFile(outputPath, 'utf8'));
      expect(saved.runId).toBe(receipt.runId);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('records --agentos-git-sha in checkpoints and receipt runtimeEnvironment and rejects malformed SHAs', async () => {
    expect(() =>
      gmiEval.parseGmiVsAgentArgs(['--agentos-git-sha', 'not-a-sha']),
    ).toThrow(/lowercase 40-char hex SHA/i);

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gmi-vs-agent-sha-'));
    try {
      const sha = '00da67bc4b495e45de1b4f980507d4d6cebbddbe';
      const outputPath = path.join(tmpDir, 'receipt.json');
      const runsDir = path.join(tmpDir, 'checkpoints');
      const mock = createMock4ArmRuntime();
      const receipt = await gmiEval.runGmiVsAgentEvaluation(
        [
          '--limit',
          '1',
          '--agentos-git-sha',
          sha,
          '--output',
          outputPath,
          '--runs-dir',
          runsDir,
        ],
        {
          runtimeOverride: mock.runtimeOverride,
          anthropicKeyPresent: false,
        },
      );
      expect(receipt.runtimeEnvironment.agentosGitSha).toBe(sha);
      const checkpointFiles = await fs.readdir(runsDir);
      expect(checkpointFiles.length).toBeGreaterThan(0);
      const firstCheckpoint = JSON.parse(
        await fs.readFile(path.join(runsDir, checkpointFiles[0]), 'utf8'),
      );
      expect(firstCheckpoint.agentosGitSha).toBe(sha);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('aborts immediately with SpendCapExceededError when --max-usd is exceeded', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gmi-vs-agent-cap-'));
    try {
      const mock = createMock4ArmRuntime();
      await expect(
        gmiEval.runGmiVsAgentEvaluation(
          [
            '--limit',
            '1',
            '--max-usd',
            '0.00001',
            '--output',
            path.join(tmpDir, 'out.json'),
            '--runs-dir',
            path.join(tmpDir, 'runs'),
          ],
          {
            runtimeOverride: mock.runtimeOverride,
            anthropicKeyPresent: false,
          },
        ),
      ).rejects.toThrow(/spend cap exceeded/i);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects unpriced models before making paid requests', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gmi-vs-agent-unpriced-'));
    try {
      const mock = createMock4ArmRuntime();
      await expect(
        gmiEval.runGmiVsAgentEvaluation(
          [
            '--limit',
            '1',
            '--primary-judge',
            'gpt-4.1',
            '--output',
            path.join(tmpDir, 'out.json'),
            '--runs-dir',
            path.join(tmpDir, 'runs'),
          ],
          {
            runtimeOverride: mock.runtimeOverride,
            anthropicKeyPresent: false,
          },
        ),
      ).rejects.toThrow(/unpriced model 'gpt-4\.1'/i);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports optional --include-consolidation diagnostic arm without mutating canonical ARM_IDS', async () => {
    expect(gmiEval.ARM_IDS).toEqual([
      'plain_agent_stateless',
      'plain_agent_dense_rag',
      'gmi_light_cognitive',
      'gmi_full_adaptive',
    ]);
    const parsed = gmiEval.parseGmiVsAgentArgs(['--include-consolidation']);
    expect(parsed.arms).toEqual([...gmiEval.ARM_IDS, 'gmi_full_consolidation']);
    const parsedReverse = gmiEval.parseGmiVsAgentArgs([
      '--include-consolidation',
      '--arms',
      'gmi_light_cognitive,gmi_full_adaptive',
    ]);
    expect(parsedReverse.arms).toEqual([
      'gmi_light_cognitive',
      'gmi_full_adaptive',
      'gmi_full_consolidation',
    ]);
    expect(gmiEval.sanitizeReplyForBlindJudge('Reply from gmi_full_consolidation')).toBe(
      'Reply from [REDACTED_ARM]',
    );
    expect(() =>
      gmiEval.assertZeroArmLeakage('Prompt mentions gmi_full_consolidation'),
    ).toThrow(/leaked arm ID 'gmi_full_consolidation'/i);

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gmi-vs-agent-consol-'));
    try {
      const mock = createMock4ArmRuntime();
      const receipt = await gmiEval.runGmiVsAgentEvaluation(
        [
          '--limit',
          '1',
          '--arms',
          'gmi_light_cognitive,gmi_full_adaptive,gmi_full_consolidation',
          '--output',
          path.join(tmpDir, 'out.json'),
          '--runs-dir',
          path.join(tmpDir, 'runs'),
        ],
        {
          runtimeOverride: mock.runtimeOverride,
          anthropicKeyPresent: false,
        },
      );
      expect(Object.keys(receipt.arms)).toEqual([
        'gmi_light_cognitive',
        'gmi_full_adaptive',
        'gmi_full_consolidation',
      ]);
      const consolCfg = mock.builtConfigs.find(
        (c) =>
          c.kind === 'gmi' &&
          typeof c.opts.cognition === 'object' &&
          c.opts.cognition !== null,
      );
      expect(consolCfg?.opts.cognition).toEqual({
        sentiment: true,
        metaprompts: 'all',
        memoryConsolidation: { everyUserTurns: 4 },
      });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces hardened CI workflow guards on .github/workflows/gmi-vs-agent-eval.yml', async () => {
    const wfPath = path.resolve(process.cwd(), '.github/workflows/gmi-vs-agent-eval.yml');
    const yaml = await fs.readFile(wfPath, 'utf8');
    expect(yaml).toContain('workflow_dispatch:');
    expect(yaml).toContain("default: '5.0'");
    expect(yaml).toContain("default: 'results/2026-12/gmi-vs-agent-eval.json'");
    expect(yaml).toContain('agentos_version:');
    expect(yaml).toContain('commit_receipt:');
    expect(yaml).toContain('id: validate');
    expect(yaml).toContain("if: ${{ always() && steps.validate.outcome == 'success' }}");
    // No direct ${{ inputs.* }} interpolation inside run: shell scripts
    const runBlocks = yaml.split(/\n\s*run:\s*\|/);
    for (let i = 1; i < runBlocks.length; i += 1) {
      const block = runBlocks[i].split(/\n\s*- name:/)[0] ?? '';
      expect(block).not.toMatch(/\$\{\{\s*inputs\./);
    }
  });
});
