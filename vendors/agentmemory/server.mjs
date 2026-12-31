import { execFileSync, spawn } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(
  new URL('./node_modules/@agentmemory/agentmemory/dist/cli.mjs', import.meta.url),
);
const PIN = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
  .dependencies['@agentmemory/agentmemory'];

export function assertAgentmemoryAllowed(allowLocalServer) {
  if (!process.env.CI && !allowLocalServer) {
    throw new Error(
      'agentmemory downloads and runs a native engine. Outside CI, pass --allow-local-server to opt in or exclude agentmemory_rohitg00 with --vendors.',
    );
  }
  if (process.platform === 'win32') {
    throw new Error('agentmemory requires POSIX process groups for isolated shutdown.');
  }
}

function portFree(port) {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

async function pickPorts() {
  for (let i = 0; i < 100; i += 1) {
    const rest = randomInt(12000, 18000);
    const ports = [rest, rest + 2, rest + 6353, rest + 46023];
    if ((await Promise.all(ports.map(portFree))).every(Boolean)) return ports;
  }
  throw new Error('agentmemory could not reserve a loopback port block.');
}

export async function requestAgentmemory({ baseUrl, secret }, route, body, timeoutMs = 60_000) {
  const res = await fetch(baseUrl + route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`agentmemory ${route} returned HTTP ${res.status}.`);
  }
  const result = await res.json().catch(() => null);
  if (!result || result.error || result.success === false) {
    throw new Error(`agentmemory ${route} failed.`);
  }
  return result;
}

// Compose detaches from the launcher and can put its workers in separate process groups.
function composeGroups(home, data, port) {
  const stateFile = path.join(home, '.agentmemory', 'engine-state.json');
  let state;
  try {
    state = JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch {
    return [];
  }
  if (state.kind !== 'compose' || state.restPort !== port ||
      state.namespace !== `agentmemory-${port}` ||
      state.file !== path.join(data, 'compose', 'worker-compose.yaml') ||
      state.stateDir !== path.join(data, 'compose-state')) return [];
  const ps = (...args) => execFileSync('/bin/ps', args, {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000,
  });
  const owned = new Set();
  for (const [pid, marker, location] of [
    [state.composePid, 'compose --namespace', state.file],
    [state.enginePid, '--config', state.stateDir],
  ]) {
    if (!Number.isInteger(pid) || pid <= 1) continue;
    try {
      const command = ps('-ww', '-p', String(pid), '-o', 'command=');
      if (command.includes(marker) && command.includes(state.namespace) && command.includes(location)) {
        owned.add(pid);
      }
    } catch {
      // The launcher may already have reaped this process.
    }
  }
  if (!owned.size) return [];
  let rows;
  try {
    rows = ps('-eo', 'pid=,ppid=,pgid=').trim().split('\n')
      .map((line) => line.trim().split(/\s+/).map(Number));
  } catch {
    return [...owned];
  }
  for (let size = 0; size !== owned.size;) {
    size = owned.size;
    for (const [child, parent] of rows) if (owned.has(parent)) owned.add(child);
  }
  return [...new Set(rows.filter(([child, , group]) => owned.has(child) && owned.has(group))
    .map(([, , group]) => group))];
}

function killGroup(pid) {
  if (!pid) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (err) {
    if (err.code !== 'ESRCH') throw err;
  }
}

export async function startAgentmemoryServer({
  allowLocalServer, embedder, embeddingBaseUrl, embeddingKey, cliPath = CLI, timeoutMs = 120_000,
} = {}) {
  assertAgentmemoryAllowed(allowLocalServer);
  const ports = await pickPorts();
  const [port] = ports;
  const root = mkdtempSync(path.join(tmpdir(), 'locomo-agentmemory-'));
  const home = path.join(root, 'home');
  const data = path.join(root, 'data');
  const baseUrl = `http://127.0.0.1:${port}/agentmemory`;
  const flags = ['--port', String(port), '--data-dir', data];
  const options = {
    cwd: root, detached: true, stdio: 'ignore',
    env: {
      HOME: home, USERPROFILE: home, TMPDIR: root, CI: '1', LANG: 'C.UTF-8',
      PATH: [path.dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin'].join(':'),
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex'),
      AGENTMEMORY_DATA_DIR: data, SNAPSHOT_DIR: path.join(root, 'snapshots'),
      EMBEDDING_PROVIDER: 'openai', OPENAI_EMBEDDING_MODEL: embedder,
      OPENAI_EMBEDDING_BASE_URL: embeddingBaseUrl, OPENAI_EMBEDDING_API_KEY: embeddingKey,
    },
  };
  let launcher;
  let stopCommand;
  let stopping;
  let groups = [];
  function forceStop() {
    try {
      for (const child of [launcher, stopCommand]) {
        if (child?.exitCode === null && !child.signalCode) killGroup(child.pid);
      }
      for (const pid of new Set([...groups, ...composeGroups(home, data, port)])) killGroup(pid);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  const interrupt = () => process.exit(130);
  const terminate = () => process.exit(143);
  async function stop() {
    try {
      groups = composeGroups(home, data, port);
      if (launcher?.pid) {
        stopCommand = spawn(process.execPath, [cliPath, 'stop', ...flags], options);
        await new Promise((resolve) => {
          const timer = setTimeout(() => killGroup(stopCommand.pid), 30_000);
          const done = () => {
            clearTimeout(timer);
            resolve();
          };
          stopCommand.once('close', done);
          stopCommand.once('error', done);
        });
      }
    } finally {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', terminate);
      process.off('exit', forceStop);
      forceStop();
    }
    for (let i = 0; i < 50; i += 1) {
      if ((await Promise.all(ports.map(portFree))).every(Boolean)) return;
      await sleep(100);
    }
    throw new Error('agentmemory shutdown left a runtime port open.');
  }
  const close = () => (stopping ??= stop());
  try {
    mkdirSync(home);
    mkdirSync(data);
    launcher = spawn(process.execPath, [cliPath, ...flags], options);
    let spawnFailed = false;
    launcher.once('error', () => { spawnFailed = true; });
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', terminate);
    process.once('exit', forceStop);
    const deadline = Date.now() + timeoutMs;
    const timeout = () => Math.max(1, Math.min(1500, deadline - Date.now()));
    while (Date.now() < deadline) {
      if (spawnFailed || launcher.signalCode || launcher.exitCode) {
        const reason = launcher.signalCode ?? launcher.exitCode ?? 'error';
        throw new Error(
          `agentmemory startup failed (launcher ${reason}). Check the vendor install and engine download.`,
        );
      }
      let health;
      let secret;
      try {
        secret = readFileSync(path.join(data, 'secret'), 'utf8').trim();
        if (!secret) throw new Error('Waiting for secret');
        await requestAgentmemory({ baseUrl, secret }, '/livez', undefined, timeout());
        health = await requestAgentmemory({ baseUrl, secret }, '/health', undefined, timeout());
      } catch {
        await sleep(200);
        continue;
      }
      if (health.version !== PIN) throw new Error(`agentmemory startup expected version ${PIN}.`);
      if (health.status === 'healthy') {
        const server = { baseUrl, secret, close };
        const config = await requestAgentmemory(server, '/config/flags', undefined, timeout());
        if (!config.embeddingProvider?.startsWith('openai ') || config.provider !== 'noop' ||
            !Array.isArray(config.flags) || config.flags.some((flag) => flag.enabled !== flag.default)) {
          throw new Error('agentmemory startup expected OpenAI embeddings and default feature flags.');
        }
        return server;
      }
      await sleep(200);
    }
    throw new Error(`agentmemory startup timed out after ${timeoutMs}ms waiting for authenticated health.`);
  } catch (err) {
    await close();
    throw err;
  }
}
