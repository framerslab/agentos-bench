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
budget.rateLimits = { attempts: 5, waitSeconds: 15 };
const pool = new Map();
const views = new Map();

function finalizeView(state) {
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  if (!state.dirty) return;
  state.sessions.finalize();
  state.dirty = false;
}

function scheduleFinalize(state) {
  state.dirty = true;
  if (state.timer) clearTimeout(state.timer);
  state.timer = setTimeout(() => {
    state.timer = null;
    finalizeView(state);
  }, 15);
  state.timer.unref?.();
}

async function open(view, config) {
  const { setting, index } = config;
  requireValue(
    view && !views.has(view) && ['evidence', 'fast', 'balanced', 'accurate'].includes(setting) && index,
    'Invalid view, setting or index directory',
  );
  const defaults = JSON.parse(await readFile(new URL(setting + '.json', import.meta.url), 'utf8'));
  // A tuning run may change these. Everything else belongs to the setting.
  const tuned = structuredClone(defaults);
  const whole = value => Number.isSafeInteger(value) && value > 0;
  for (const key of ['maxTokens', 'candidates', 'reranked']) {
    if (config[key] !== undefined) tuned[key] = config[key];
    requireValue(whole(tuned[key]) || (key === 'reranked' && tuned[key] === undefined), 'Invalid ' + key);
  }
  if (config.briefModel === 'none') delete tuned.brief;
  else if (tuned.brief || config.briefModel) {
    tuned.brief = { rounds: 0, tokens: 40000, limit: 2500, ...tuned.brief };
    for (const [key, name] of Object.entries({ briefModel: 'model', briefEffort: 'effort', briefLook: 'lookEffort', briefTier: 'tier', briefWords: 'words', briefReadings: 'readings', briefRounds: 'rounds', briefTokens: 'tokens', briefLast: 'lastTokens', briefLimit: 'limit' })) {
      if (config[key] !== undefined) tuned.brief[name] = config[key];
    }
    for (const name of ['effort', 'lookEffort']) if (tuned.brief[name] === 'default') delete tuned.brief[name];
    if (tuned.brief.tier === 'standard') delete tuned.brief.tier;
    const { model, rounds, tokens, lastTokens = tokens, limit, tier, words = 220, readings = 1 } = tuned.brief;
    requireValue(typeof model === 'string' && model && Number.isSafeInteger(rounds) && rounds >= 0 && [tokens, lastTokens, limit, words, readings].every(whole) && [undefined, 'fast'].includes(tier) &&
      // Each reading sends the whole prompt at once, and readings that search would share what they find.
      readings <= 5 && (readings === 1 || !rounds),
      'Invalid brief settings');
  }
  // Only settings without a brief model run the local cross-encoder reranker.
  if (!tuned.brief) await warm();
  views.set(view, {
    config: tuned,
    index: resolve(index),
    model: config.notesModel ?? notesModel,
    sessions: new View(),
    dirty: false,
    timer: null,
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
  scheduleFinalize(state);
  return { key };
}

async function handle(command) {
  const { op, view } = command;
  if (op === 'open') return open(view, command.config);
  const state = views.get(view);
  requireValue(state, 'Unknown memory view');
  if (op === 'insert') return insert(state, command);
  if (op === 'finalize') {
    finalizeView(state);
    return { pages: state.sessions.atlas.pages.length, kinds: state.sessions.atlas.kinds().length };
  }
  if (op === 'close') {
    if (state.timer) clearTimeout(state.timer);
    views.delete(view);
    return {};
  }
  if (op === 'query') {
    finalizeView(state);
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
