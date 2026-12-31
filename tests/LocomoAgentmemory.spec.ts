import { existsSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error - plain ESM module outside tsconfig rootDir
import * as runner from '../vendors/run-locomo-vendors.mjs';
// @ts-expect-error - plain ESM module outside tsconfig rootDir
import { startAgentmemoryServer } from '../vendors/agentmemory/server.mjs';

const vendorId = 'agentmemory_rohitg00';
const cliPath = fileURLToPath(new URL('./fixtures/agentmemory-cli.mjs', import.meta.url));
const args = runner.parseLocomoVendorArgs([
  '--vendors', vendorId, '--allow-local-server', '--top-k', '2',
]);

function fixture(cli = cliPath) {
  const servers: Array<{ baseUrl: string; secret: string }> = [];
  const ledger = { add: vi.fn(), assertWithinCap: vi.fn() };
  const tap = runner.createLocomoUsageTap(ledger, args.embedder);
  const create = vi.fn(async () => ({
    data: [{ index: 0, embedding: Array(1536).fill(0.1) }],
    usage: { prompt_tokens: 7 },
  }));
  const startServer = async (options: object) => {
    const server = await startAgentmemoryServer({ ...options, cliPath: cli, timeoutMs: 5000 });
    servers.push(server);
    return server;
  };
  const open = (id: number, topK = 2) => runner.createAndIngestConversationStore({
    vendorId, args: { ...args, topK }, convIdx: id, runNonce: 'test', tap,
    loaders: { agentmemory: { startServer } },
    openaiClient: { embeddings: { create } },
    conv: {
      conversationId: String(id),
      qaCases: [{ question: 'held out', expected: 'private answer', evidence: ['D1:1'] }],
      sessions: [
        { date: '8 May 2023', turns: [
          { content: `Caroline: Hello ${id}`, diaId: 'D1:1' },
          { content: '   ' },
        ] },
        { date: '9 May 2023', turns: [
          { role: 'assistant', content: 'assistant: Mel: Nice to see you' },
          { content: 'Caroline: Likewise' },
          ...Array.from({ length: topK - 2 }, (_, i) => ({ content: `Mel: Extra turn ${i}` })),
        ] },
      ],
    },
  });
  return { servers, open, create, ledger, tap };
}

describe('LoCoMo agentmemory (rohitg00)', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('selects the fifth vendor and records the native search and defaults', () => {
    expect(runner.parseLocomoVendorArgs([]).vendors).toContain(vendorId);
    expect(args.vendors).toEqual([vendorId]);
    expect(() => runner.parseLocomoVendorArgs(['--vendors', vendorId, '--top-k', '101']))
      .toThrow(/100/);
    expect(runner.tokenizeValidatedExtraCliArgs(`--vendors ${vendorId}`)).toEqual(['--vendors', vendorId]);
    const config = runner.buildCheckpointEvidenceConfig({ vendorId, args });
    expect(config.agentmemory).toMatchObject({
      ingest: 'POST /agentmemory/remember',
      search: 'POST /agentmemory/smart-search',
      embeddingProvider: 'openai',
      embeddingModel: 'text-embedding-3-small',
      defaults: { bm25Weight: 0.4, vectorWeight: 0.6, graphWeight: 0.3, rerank: false },
    });
  });

  it('keeps the native download opt-in outside CI', async () => {
    vi.stubEnv('CI', undefined);
    await expect(startAgentmemoryServer({ cliPath })).rejects.toThrow(/--allow-local-server/);
  });

  it('rejects startup failure before producing a store or any score', async () => {
    const { open, create } = fixture(cliPath + '.missing');
    await expect(open(1)).rejects.toThrow(/agentmemory.*start/i);
    expect(create).not.toHaveBeenCalled();
  });

  it('times out on unhealthy startup and frees the ports even when CLI stop fails', async () => {
    await expect(startAgentmemoryServer({
      cliPath, allowLocalServer: true, embedder: 'degraded', timeoutMs: 1800,
    })).rejects.toThrow(/startup timed out/);
  });

  it('isolates dated turns, expands only the top K in rank order and stops detached servers', async () => {
    for (const key of ['AGENTMEMORY_URL', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'OPENAI_API_KEY']) {
      vi.stubEnv(key, 'must-not-inherit');
    }
    const { open, servers, tap, ledger } = fixture();
    const homes = new Set<string>();
    for (const id of [1, 2]) {
      const store = await open(id);
      const { baseUrl, secret } = servers[id - 1];
      let home = '';
      let data = '';
      try {
        const bucket = tap.newBucket();
        const hits = await store.retrieve('Who was there?', bucket);
        const trace = await (await fetch(baseUrl + '/trace', {
          headers: { Authorization: 'Bearer ' + secret },
        })).json();
        ({ home, data } = trace);
        expect(home).not.toEqual(os.homedir());
        expect(path.dirname(home)).toBe(path.dirname(data));
        expect(realpathSync(path.dirname(home))).toEqual(realpathSync(trace.cwd));
        homes.add(home);
        expect(trace).toMatchObject({ inherited: [], provider: 'openai', model: args.embedder });
        const first = `[8 May 2023] Caroline: Hello ${id}`;
        const second = '[9 May 2023] Mel: Nice to see you';
        expect(trace.requests).toEqual([
          { route: '/remember', body: { content: first } },
          { route: '/remember', body: { content: second } },
          { route: '/remember', body: { content: '[9 May 2023] Caroline: Likewise' } },
          { route: '/smart-search', body: { query: 'Who was there?', limit: 2 } },
          { route: '/smart-search', body: { expandIds: ['1', '2'] } },
        ]);
        expect(hits).toEqual([{ content: first, score: 1 }, { content: second, score: 0.5 }]);
        expect(store.ingestTokens.embeddingIn).toBe(21);
        expect(bucket.embeddingTokensIn).toBe(7);
      } finally {
        await store.close();
      }
      expect(existsSync(home)).toBe(false);
      expect(existsSync(data)).toBe(false);
      await expect(fetch(baseUrl + '/livez')).rejects.toThrow();
    }
    expect(homes.size).toBe(2);
    expect(ledger.add).toHaveBeenCalledTimes(8);
  });

  it('expands beyond the 20-hit response limit and meters concurrent searches separately', async () => {
    const { open, tap } = fixture();
    const store = await open(1, 21);
    try {
      const buckets = [tap.newBucket(), tap.newBucket()];
      const results = await Promise.all(buckets.map((bucket, i) => store.retrieve(`Query ${i}`, bucket)));
      for (const hits of results) {
        expect(hits).toHaveLength(21);
        expect(hits[20].content).toBe('[9 May 2023] Mel: Extra turn 17');
      }
      expect(buckets.map((bucket) => bucket.embeddingTokensIn)).toEqual([7, 7]);
    } finally {
      await store.close();
    }
  });

  it('rejects a silent embedding fallback and closes the incomplete store', async () => {
    const { open, create, servers } = fixture();
    create.mockRejectedValueOnce(new Error('unavailable'));
    await expect(open(1)).rejects.toThrow(/embedding/i);
    await expect(fetch(servers[0].baseUrl + '/livez')).rejects.toThrow();
  });
});
