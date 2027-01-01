import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { gunzipSync } from 'node:zlib';
import { Budget, fake, notesModel, requireValue } from './api.mjs';
import { keyFor } from './slices.mjs';

// Reserve stdout for the protocol even during SDK and model initialization.
console.log = console.info = console.debug = console.error;
const { View, prepareSession, query, reportPhases, shutdown, warm } = await import('./search.mjs');
const budget = new Budget(fake ? 0 : Number(process.env.LME_MAX_USD));
budget.rateLimits = { attempts: 3, waitSeconds: 8 };
const pool = new Map();
const views = new Map();

async function open(view, config) {
  const { setting, index } = config;
  requireValue(view && !views.has(view) && ['fast', 'balanced', 'accurate'].includes(setting) && index,
    'Invalid view, setting or index directory');
  const defaults = JSON.parse(await readFile(new URL(setting + '.json', import.meta.url), 'utf8'));
  // A tuning run may change these. Everything else belongs to the setting.
  const tuned = { ...defaults };
  for (const key of ['maxTokens', 'candidates', 'rounds', 'reranked']) {
    if (config[key] !== undefined) tuned[key] = config[key];
    requireValue(tuned[key] === undefined ? key === 'reranked' : Number.isSafeInteger(tuned[key]) && tuned[key] > 0,
      'Invalid ' + key);
  }
  // A tuning run may also swap the model that writes the evidence brief, or leave the brief out.
  if (config.briefModel === 'none') delete tuned.brief;
  else if (tuned.brief || config.briefModel) {
    tuned.brief = { tokens: 32000, limit: 700, ...tuned.brief };
    for (const [key, name] of [['briefModel', 'model'], ['briefEffort', 'effort'], ['briefTokens', 'tokens'], ['briefLimit', 'limit']]) {
      if (config[key] !== undefined) tuned.brief[name] = config[key];
    }
    const { model, effort, tokens, limit } = tuned.brief;
    requireValue(typeof model === 'string' && model && (effort === undefined || typeof effort === 'string') &&
      Number.isSafeInteger(tokens) && tokens > 0 && Number.isSafeInteger(limit) && limit > 0, 'Invalid brief settings');
  }
  await warm();
  views.set(view, {
    config: tuned, index: resolve(index),
    model: config.notesModel ?? notesModel, sessions: new View(),
  });
}

async function insert(state, { trajectory, key: cached }) {
  const key = trajectory ? keyFor(trajectory, state.model) : cached;
  requireValue(typeof key === 'string' && /^[\w.-]+-[a-f0-9]{64}$/.test(key), 'Invalid session key');
  const path = resolve(state.index, key + '.json.gz');
  if (!pool.has(path)) {
    requireValue(trajectory, 'Unknown session reference ' + key);
    const artifact = JSON.parse(gunzipSync(await readFile(path)));
    requireValue(artifact.id === trajectory.id && artifact.key === key, 'Mismatched artifact ' + path);
    pool.set(path, prepareSession(artifact));
  }
  state.sessions.insert(pool.get(path));
  return { key };
}

async function handle(command) {
  const { op, view } = command;
  if (op === 'open') return open(view, command.config);
  const state = views.get(view);
  requireValue(state, 'Unknown memory view');
  if (op === 'insert') return insert(state, command);
  if (op === 'close') return views.delete(view);
  if (op === 'query') {
    // All controller and embedding calls share the time left before the bridge closes at 180 s.
    budget.querySignal = AbortSignal.timeout(165_000);
    const items = await query(state.sessions, state.config, command.question, command.image, budget);
    return { items };
  }
  throw new Error('Unknown command ' + op);
}

try {
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    try {
      const result = await handle(JSON.parse(line));
      process.stdout.write(JSON.stringify({ ok: true, ...result }) + '\n');
    } catch (error) {
      process.stdout.write(JSON.stringify({ ok: false, error: error.message }) + '\n');
      process.exitCode = 1;
      break;
    }
  }
} finally {
  if (!fake) budget.report();
  reportPhases();
  await shutdown();
}
