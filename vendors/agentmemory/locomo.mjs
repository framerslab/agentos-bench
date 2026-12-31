import { startEmbeddingRelay } from './embeddings.mjs';
import { assertAgentmemoryAllowed, requestAgentmemory } from './server.mjs';

export function agentmemoryConfig(args) {
  return {
    ingest: 'POST /agentmemory/remember',
    search: 'POST /agentmemory/smart-search',
    readiness: ['GET /agentmemory/livez', 'GET /agentmemory/health', 'GET /agentmemory/config/flags'],
    isolation: 'Fresh home, data directory and loopback server per conversation',
    embeddingProvider: 'openai',
    embeddingModel: args.embedder.replace(/^openai[:/]/i, ''),
    embeddingTransport: 'EMBEDDING_PROVIDER and OPENAI_EMBEDDING_MODEL via a metered loopback OPENAI_EMBEDDING_BASE_URL',
    input: 'One dated speaker turn per write. Only the current query goes to search.',
    limit: args.topK,
    retrieval: 'Native weighted reciprocal rank fusion. Expand each top-K ID for the full dated turn in original rank order.',
    timing: 'Ingestion excludes native engine download and startup.',
    defaultsSource: 'Source 03e50c64. Runtime provider and feature flags checked via /config/flags.',
    defaults: {
      stateBackend: 'file',
      memoryType: 'fact',
      targetLayer: 'all',
      includeLessons: true,
      bm25Weight: 0.4,
      vectorWeight: 0.6,
      graphWeight: 0.3,
      rrfK: 60,
      agreementBonus: 0.05,
      rerank: false,
      llmProvider: 'noop',
      autoCompress: false,
      consolidation: false,
      graphAutoExtract: true,
      graphExtraction: false,
      injectContext: false,
    },
  };
}

async function expandHits(server, hits) {
  const excerpts = [];
  // smart-search accepts 100 ranked hits but expands at most 20 per request.
  for (let offset = 0; offset < hits.length; offset += 20) {
    const batch = hits.slice(offset, offset + 20);
    const expandIds = batch.map((hit) => hit.obsId);
    if (expandIds.some((id) => typeof id !== 'string' || !id)) {
      throw new Error('agentmemory returned a hit without an observation ID.');
    }
    const expanded = await requestAgentmemory(server, '/smart-search', { expandIds });
    if (expanded.mode !== 'expanded' || !Array.isArray(expanded.results)) {
      throw new Error('Invalid agentmemory expansion response.');
    }
    const byId = new Map(expanded.results.map((row) => [row.obsId, row.observation?.narrative]));
    for (const hit of batch) {
      const content = byId.get(hit.obsId);
      if (typeof content !== 'string' || !content.trim()) {
        throw new Error('agentmemory did not expand a ranked memory.');
      }
      excerpts.push({ content, score: Number.isFinite(hit.score) ? hit.score : null });
    }
  }
  return excerpts;
}

export async function createAgentmemoryStore({
  sessions, args, formatTurn, openaiClient, tap, startServer,
}) {
  assertAgentmemoryAllowed(args.allowLocalServer);
  const embedder = agentmemoryConfig(args).embeddingModel;
  const ingestBucket = tap.newBucket();
  const relay = await startEmbeddingRelay({ embedder, openaiClient, tap, ingestBucket });
  let server;
  async function close() {
    try {
      await server?.close();
    } finally {
      await relay.close();
    }
  }
  try {
    server = await startServer({
      allowLocalServer: args.allowLocalServer, embedder,
      embeddingBaseUrl: relay.embeddingBaseUrl, embeddingKey: relay.embeddingKey,
    });
    const start = performance.now();
    for (const session of sessions) {
      const prefix = session.date ? `[${session.date}] ` : '';
      for (const turn of session.turns) {
        const content = formatTurn(turn, prefix);
        if (!content) continue;
        const saved = await relay.verify(ingestBucket, () =>
          requestAgentmemory(server, '/remember', { content }),
        );
        if (saved.success !== true) throw new Error('agentmemory did not confirm the write.');
      }
    }
    return {
      ingestLatencyMs: performance.now() - start,
      ingestUsd: ingestBucket.usd,
      ingestTokens: { embeddingIn: ingestBucket.embeddingTokensIn, chatIn: 0, chatOut: 0 },
      async retrieve(query, bucket = tap.newBucket()) {
        const result = await relay.verify(
          bucket,
          () => requestAgentmemory(server, '/smart-search', { query, limit: args.topK }),
          query.trim(),
        );
        if (result.mode !== 'compact' || !Array.isArray(result.results)) {
          throw new Error('Invalid agentmemory search response.');
        }
        return expandHits(server, result.results.slice(0, args.topK));
      },
      close,
    };
  } catch (err) {
    await close();
    throw err;
  }
}
