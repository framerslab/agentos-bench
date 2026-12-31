import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
const data = process.argv[process.argv.indexOf('--data-dir') + 1];
const secretPath = join(data, 'secret');
const env = process.env;
const baseUrl = `http://127.0.0.1:${port}/agentmemory`;

if (process.argv[2] === 'stop') {
  if (env.OPENAI_EMBEDDING_MODEL === 'degraded') process.exit(1);
  const res = await fetch(baseUrl + '/stop', {
    headers: { Authorization: 'Bearer ' + readFileSync(secretPath, 'utf8') },
  });
  if (!res.ok) process.exitCode = 1;
} else if (process.argv[2] !== 'compose') {
  // The real launcher exits successfully while Compose continues serving.
  const namespace = `agentmemory-${port}`;
  const file = join(data, 'compose', 'worker-compose.yaml');
  const child = spawn(process.execPath, [
    process.argv[1], 'compose', '--namespace', namespace, '--up', '--file', file,
    ...process.argv.slice(2),
  ], { detached: true, stdio: 'ignore' });
  mkdirSync(join(env.HOME, '.agentmemory'), { recursive: true });
  writeFileSync(join(env.HOME, '.agentmemory', 'engine-state.json'), JSON.stringify({
    kind: 'compose', restPort: port, namespace, file, composePid: child.pid,
    stateDir: join(data, 'compose-state'),
  }));
  child.unref();
} else {
  const secret = randomUUID();
  const requests = [];
  const memories = [];
  const server = createServer(async (req, res) => {
    const send = (value, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (req.headers.authorization !== 'Bearer ' + secret) return send({}, 401);
    const route = req.url.slice('/agentmemory'.length);
    if (route === '/livez') return send({ status: 'ok' });
    if (route === '/health') {
      const status = env.OPENAI_EMBEDDING_MODEL === 'degraded' ? 'degraded' : 'healthy';
      return send({ status, version: '0.9.40' });
    }
    if (route === '/config/flags') {
      return send({ provider: 'noop', embeddingProvider: 'openai (1536 dims)', flags: [] });
    }
    if (route === '/stop') {
      send({});
      server.close();
      return;
    }
    if (route === '/trace') {
      return send({
        requests, data, home: env.HOME, cwd: process.cwd(),
        provider: env.EMBEDDING_PROVIDER, model: env.OPENAI_EMBEDDING_MODEL,
        inherited: ['AGENTMEMORY_URL', 'OPENAI_API_KEY', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']
          .filter((key) => env[key] && !env[key].startsWith(env.HOME + '/')),
      });
    }
    if (req.method !== 'POST' || req.headers['content-type'] !== 'application/json') return send({}, 400);
    let raw = '';
    for await (const part of req) raw += part;
    const body = JSON.parse(raw);
    requests.push({ route, body });
    if (body.content || body.query) {
      const embedding = await fetch(env.OPENAI_EMBEDDING_BASE_URL + '/embeddings', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + env.OPENAI_EMBEDDING_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: env.OPENAI_EMBEDDING_MODEL, input: [body.content || body.query] }),
      });
      await embedding.json();
    }
    if (route === '/remember') {
      memories.push(body.content);
      return send({ success: true, memory: { id: String(memories.length) } }, 201);
    }
    if (route !== '/smart-search') return send({}, 404);
    if (body.expandIds) {
      return send({
        mode: 'expanded',
        results: body.expandIds.slice(0, 20).reverse().map((obsId) => ({
          obsId, observation: { narrative: memories[Number(obsId) - 1] },
        })),
      });
    }
    return send({
      mode: 'compact',
      results: memories.map((_, i) => ({ obsId: String(i + 1), score: 1 / (i + 1), title: 'short' })),
    });
  });
  mkdirSync(data, { recursive: true });
  writeFileSync(secretPath, secret, { mode: 0o600 });
  server.listen(port, '127.0.0.1');
  setTimeout(() => process.exit(1), 25_000).unref();
}
