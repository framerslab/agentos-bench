/**
 * @file StackedGraphRagAblation.spec.ts
 * @description Unit and workflow security tests for the 4-arm Hybrid Recall vs.
 * Stacked GraphRAG matched ablation runner (`vendors/run-stacked-graphrag-ablation.mjs`).
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error - plain ESM module outside tsconfig rootDir
import * as ablation from '../vendors/run-stacked-graphrag-ablation.mjs';

describe('Stacked GraphRAG vs Hybrid Recall 4-arm ablation runner', () => {
  it('evaluates all 4 matched arms, deduplicates shared embeddings while accounting per-arm logical cost, and computes paired McNemar stats', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'stacked-graphrag-test-'));
    const outPath = path.join(tmpDir, 'ablation.json');
    let embedCalls = 0;

    try {
      const conversations = [
        {
          conversationId: 'conv-1',
          sessions: [
            {
              sessionId: 'session_1',
              date: '1:00 pm on 8 May, 2023',
              turns: [
                { role: 'user', content: 'Maya: I took over Project Orion today.', diaId: 'D1:1' },
                { role: 'user', content: 'Liam: Orion is migrating to Postgres 17 next month.', diaId: 'D1:2' },
              ],
            },
          ],
          qaCases: [
            {
              id: 'conv-1-qa-0',
              conversationId: 'conv-1',
              type: 'multi-hop',
              rubricType: 'multi-session',
              category: 1,
              question: 'Which database version is Maya migrating her project to?',
              expected: 'Postgres 17',
              evidence: ['D1:1', 'D1:2'],
              abstention: false,
            },
            {
              id: 'conv-1-qa-1',
              conversationId: 'conv-1',
              type: 'single-hop',
              rubricType: 'multi-session',
              category: 4,
              question: 'Which project did Maya take over?',
              expected: 'Project Orion',
              evidence: ['D1:1'],
              abstention: false,
            },
          ],
        },
      ];

      const receipt = await ablation.runStackedGraphRagAblation(
        ['--per-category', '2', '--output', outPath, '--max-usd', '1.0'],
        {
          conversations,
          agentosRuntime: {},
          agentosVersion: '0.27.8',
          rawEmbedBatchFn: async (texts: string[]) => {
            embedCalls += 1;
            return {
              embeddings: texts.map((_, i) => [1, i + 0.1, 0.5]),
              tokensIn: texts.length * 10,
            };
          },
          createArmStore: async ({
            armId,
            spec,
            armEmbedder,
            armAccounting,
          }: {
            armId: string;
            spec: { enableGraphRag: boolean; retrieval: string };
            armEmbedder: { generateEmbeddings: (arg: { texts: string[] }) => Promise<unknown> };
            armAccounting: { totalIngestMs: number };
          }) => {
            await armEmbedder.generateEmbeddings({ texts: ['Maya: Project Orion', 'Liam: Postgres 17'] });
            if (spec.enableGraphRag) {
              await armEmbedder.generateEmbeddings({ texts: ['Entity Maya -> Project Orion -> Postgres 17'] });
            }
            armAccounting.totalIngestMs += 12;
            return {
              async retrieveBlock(q: string) {
                await armEmbedder.generateEmbeddings({ texts: [q] });
                const hasMultiHop = spec.enableGraphRag || armId === 'unified_hybrid_stacked_graphrag';
                const hasExact = spec.retrieval === 'hybrid';
                return {
                  contextText: [
                    'Maya took over Project Orion.',
                    ...(hasMultiHop || hasExact ? ['Orion is migrating to Postgres 17.'] : []),
                  ].join('\n'),
                  capture: {
                    legs: [
                      { leg: 'dense', ran: true, candidates: 2, ms: 3 },
                      ...(spec.enableGraphRag ? [{ leg: 'graph_rag', ran: true, candidates: 2, ms: 5 }] : []),
                    ],
                    timings: { totalMs: spec.enableGraphRag ? 8 : 3 },
                  },
                };
              },
              async close() {},
            };
          },
          chatCallFn: async ({ system, user }: { system?: string; user: string }) => {
            if (system) {
              // Reader call
              const hasPg = system.includes('Postgres 17');
              const ans = user.includes('database')
                ? hasPg
                  ? 'Postgres 17'
                  : 'Not mentioned'
                : 'Project Orion';
              return { text: ans, tokensIn: 80, tokensOut: 12 };
            }
            // Judge call (positional buildJudgePrompt includes Question, Ground Truth Answer, Model Response)
            expect(user).not.toContain('Question: undefined');
            const hit =
              (user.includes('Model Response: Postgres 17') && user.includes('Ground Truth Answer: Postgres 17')) ||
              (user.includes('Model Response: Project Orion') && user.includes('Ground Truth Answer: Project Orion'));
            return { text: hit ? 'YES' : 'NO', tokensIn: 90, tokensOut: 4 };
          },
        },
      );

      expect(Object.keys(receipt.arms)).toEqual([...ablation.ABLATION_ARM_IDS]);
      // Shared embedding cache deduplicates identical chunks/queries across the 4 arms
      expect(embedCalls).toBe(4);
      expect(receipt.arms.unified_hybrid_stacked_graphrag.strictJudge.accuracyPct).toBe(100);
      expect(receipt.arms.dense_only.strictJudge.accuracyPct).toBe(50);
      expect(
        receipt.arms.unified_hybrid_stacked_graphrag.cost.logicalEmbeddingTokensIn,
      ).toBeGreaterThan(receipt.arms.hybrid_local_rerank.cost.logicalEmbeddingTokensIn);
      expect(receipt.pairedComparisons.unifiedVsDenseOnly.mcnemarExactTwoSidedP).toBeLessThanOrEqual(1);

      const wfYaml = await fs.readFile(
        path.resolve(process.cwd(), '.github/workflows/stacked-graphrag-ablation.yml'),
        'utf8',
      );
      expect(wfYaml).toContain('workflow_dispatch:');
      const runBlocks = wfYaml.split(/\n\s*run:\s*\|/);
      for (let i = 1; i < runBlocks.length; i += 1) {
        const block = runBlocks[i].split(/\n\s*- name:/)[0] ?? '';
        expect(block).not.toMatch(/\$\{\{\s*inputs\./);
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
