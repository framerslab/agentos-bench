import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';

// The usage tap lives in the runner. Let the product construct its own embedding
// inputs, but send them through the same metered OpenAI client as the other vendors.
export async function startEmbeddingRelay({ embedder, openaiClient, tap, ingestBucket }) {
  const embeddingKey = randomBytes(32).toString('hex');
  const pending = new Set();
  let failure;
  tap.instrumentObjectOpenAIClients({ embeddings: openaiClient.embeddings });
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/embeddings' ||
        req.headers.authorization !== `Bearer ${embeddingKey}`) {
      res.writeHead(403).end();
      return;
    }
    try {
      let raw = '';
      req.setEncoding('utf8');
      for await (const chunk of req) raw += chunk;
      const { model, input } = JSON.parse(raw);
      if (model !== embedder || !Array.isArray(input) || input.length !== 1 ||
          typeof input[0] !== 'string') throw new Error('Unexpected embedding request.');

      // Identical queries can be in flight together. Claim each bucket once.
      const entry = [...pending].find((item) => item.query === input[0] && !item.claimed);
      if (entry) entry.claimed = true;
      const bucket = entry?.bucket ?? ingestBucket;
      tap.assertWithinCap();
      const result = await tap.runInBucket(bucket, () =>
        openaiClient.embeddings.create({ model, input, encoding_format: 'float' }),
      );
      const vector = result.data?.[0]?.embedding;
      if (result.data.length !== 1 || !Array.isArray(vector) || !vector.length ||
          !vector.every(Number.isFinite) ||
          (model === 'text-embedding-3-small' && vector.length !== 1536)) {
        throw new Error('Unexpected embedding dimensions.');
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (err) {
      failure = err.name === 'SpendCapExceededError' ? err : new Error('agentmemory embedding request failed.');
      res.writeHead(502).end('{}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    embeddingBaseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    embeddingKey,
    async verify(bucket, request, query) {
      const before = bucket.embeddingTokensIn;
      const entry = { query, bucket };
      if (query) pending.add(entry);
      try {
        const result = await request();
        // agentmemory can return HTTP success after silently dropping the vector leg.
        if (failure) throw failure;
        if (bucket.embeddingTokensIn <= before) {
          throw new Error('agentmemory returned without a metered OpenAI embedding.');
        }
        return result;
      } finally {
        pending.delete(entry);
      }
    },
    async close() {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
