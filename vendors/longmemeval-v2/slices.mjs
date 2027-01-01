import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { encode, decode } from 'gpt-tokenizer';
import { requireValue, dimensions, embeddingModel, fake } from './api.mjs';

const vendorPackage = new URL('../agentos/package.json', import.meta.url);
const runtimeResolver = createRequire(
  existsSync(fileURLToPath(vendorPackage)) ? vendorPackage : import.meta.url,
);
let hasVendorPageAtlas = false;
try {
  runtimeResolver.resolve('@framers/agentos/memory/page-atlas');
  hasVendorPageAtlas = true;
} catch {
  hasVendorPageAtlas = false;
}

const outlineHelpers =
  hasVendorPageAtlas ||
  process.env.LME_REQUIRE_VENDOR === '1' ||
  process.env.AGENTOS_STANDALONE_BUNDLE === '1'
    ? (await import('./runtime.mjs')).pageAtlas
    : await import('./outline.mjs');

export const {
  controlOf,
  identity,
  outline,
  readable,
  stateIn,
  stateOf,
  withoutValue,
} = outlineHelpers;
export const outlineAccessibilityTree = outlineHelpers.outlineAccessibilityTree ?? outline;
export const readableAction = outlineHelpers.readableAction ?? readable;
export const unnumbered = outlineHelpers.unnumbered;
export const place = outlineHelpers.place;

export function keyFor(trajectory, model) {
  const { id } = trajectory;
  requireValue(typeof id === 'string' && /^[\w.-]+$/.test(id), 'Invalid trajectory id');
  const digest = createHash('sha256')
    .update(JSON.stringify([12, model, embeddingModel, dimensions, fake, trajectory])).digest('hex');
  return id + '-' + digest;
}

export function clip(text, size) {
  const tokens = encode(text);
  return tokens.length <= size ? text : decode(tokens.slice(0, size));
}

// The same, and it says so.
export function shorter(text, size) {
  const short = clip(text, size);
  return short.length < text.length ? short + ' … (cut)' : text;
}

// Avoid breaking an action away from its delta. Repeat the source when a block spans slices.
function pack(blocks, kind) {
  const docs = [];
  let pending = '';
  let first;
  let page;
  const flush = () => {
    if (pending) docs.push({ kind, step: first, page, text: pending });
    pending = '';
  };
  for (const { step, header, lines, newPage, kind: of } of blocks) {
    if (newPage || of !== page) flush();
    page = of;
    const prefix = clip(header, 380);
    let chunk = prefix;
    let size = encode(prefix).length;
    const rest = header.slice(prefix.length);
    for (const line of rest ? [rest, ...lines] : lines) {
      const tokens = encode('\n' + line);
      if (size + tokens.length > 880 && size >= 400) {
        flush();
        docs.push({ kind, step, page, text: chunk });
        chunk = prefix;
        size = encode(prefix).length;
      }
      if (tokens.length + size <= 880) {
        chunk += '\n' + line;
        size += tokens.length;
        continue;
      }
      for (let i = 0; i < tokens.length;) {
        const take = Math.min(880 - size, tokens.length - i);
        chunk += decode(tokens.slice(i, i + take));
        i += take;
        size += take;
        if (i < tokens.length) {
          flush();
          docs.push({ kind, step, page, text: chunk });
          chunk = prefix + '\n';
          size = encode(chunk).length;
        }
      }
    }
    if (pending && encode(pending).length + size > 890) flush();
    if (!pending) first = step;
    pending += (pending ? '\n\n' : '') + chunk;
    if (kind === 'change' || encode(pending).length >= 480) flush();
  }
  flush();
  return docs;
}

// One page, whatever record it shows: the address without its numbers and its query. The title
// cannot tell, because a form's title often starts with the name of the record.
function kindOf(title, url) {
  const [, host, rest] = address(url).match(/^\w+:\/\/([^/?#]*)(.*)$/s) ?? [];
  if (!host) return title.toLowerCase();
  // Some sites write a table's filter, its order or a session key into the path. That is the state
  // of a page and not another page.
  const path = rest.split(/[?#]/)[0].replace(/\/{2,}/g, '/').replace(/\/(?:filter|sort|dir|limit|form_key|key|internal_\w+)\/.*$/i, '/')
    .replace(/[\w-]*\d[\w-]*/g, '#').replace(/\/index\/?$/i, '/');
  // Some sites name the page in the query instead.
  const view = rest.match(/[?&](?:id|page|view|action)=([a-z_-]+)(?=&|$)/i)?.[1];
  // Two ports are two sites. Two numbered hosts are two copies of one.
  return (host.replace(/(?<=[a-z])\d+/gi, '#') + path + (view ? '?' + view : '')).toLowerCase();
}

function address(url) {
  try {
    url = decodeURIComponent(url);
  } catch {
    // A page can have a stray percent sign in its address. The raw form is still usable.
  }
  return url.length > 150 ? url.slice(0, 150) + '…' : url;
}

// A control, a heading, an area or a table's columns: what a page offers, apart from its content.
const offered = /^(?:## |table columns: |[a-z]+ (?:"|\(no name\)))/;

// Only complete lines at their original positions count as covered. Later rows can be identical.
function layoutDocs(step, location, page, lines, covered) {
  const parts = [[]];
  let size = 0;
  let rows = 0;
  for (const [i, original] of lines.entries()) {
    rows = original.startsWith('row: ') ? rows + 1 : 0;
    if (rows > 8 && lines[i + 1]?.startsWith('row: ')) continue;
    const line = rows > 8 ? '(' + (rows - 8) + ' more rows)' : clip(original, 900);
    if (line === original) covered.add(i);
    const tokens = encode(line).length + 1;
    if (size + tokens > 3000) {
      parts.push([]);
      size = 0;
    }
    parts.at(-1).push(line);
    size += tokens;
  }
  return parts.map((part, i) => {
    const layout = location + '\nPage layout' +
      (parts.length > 1 ? ', part ' + (i + 1) + ' of ' + parts.length : '') + ', top to bottom:\n' + part.join('\n');
    return { kind: 'layout', step, page, text: 'Step ' + step + ' · ' + layout };
  });
}

// A control that only took another value is one change, not one thing gone and another come.
function changesBetween(before, after) {
  const gone = new Map();
  for (const [key, line] of before) {
    if (after.has(key)) continue;
    const control = controlOf(line);
    if (!gone.has(control)) gone.set(control, []);
    gone.get(control).push(line);
  }
  const turned = [];
  const added = [];
  for (const [key, line] of after) {
    if (before.has(key)) continue;
    const was = offered.test(line) && gone.get(controlOf(line))?.shift();
    if (was) turned.push('~ ' + line + ', before: ' + stateOf(was));
    else added.push('+ ' + line);
  }
  const removed = [...gone.values()].flat().map(line => '- ' + line);
  // Share what is left of 60 lines equally, then use any room left by the shorter side.
  const room = 60 - Math.min(turned.length, 30);
  const positive = Math.max(room >> 1, room - removed.length);
  const negative = Math.max(room >> 1, room - added.length);
  const lines = [...turned.slice(0, 30), ...added.slice(0, positive), ...removed.slice(0, negative)];
  if (turned.length > 30) lines.push('(' + (turned.length - 30) + ' more changed)');
  if (added.length > positive) lines.push('(' + (added.length - positive) + ' more appeared)');
  if (removed.length > negative) lines.push('(' + (removed.length - negative) + ' more disappeared)');
  return lines;
}

export function sliceSession(trajectory) {
  const { id, goal, states, outcome, start_url: startUrl } = trajectory;
  requireValue(states?.length, 'No states for ' + id);
  const pages = new Map();
  const kinds = new Map();
  const blocks = [];
  const changes = [];
  const docs = [];
  const steps = [];
  const log = [];
  let previous;

  for (const state of states) {
    const step = state.step ?? state.state_index;
    const rawUrl = state.url || startUrl || '(unknown URL)';
    const url = address(rawUrl);
    const { title: heading, lines, held, names, elements } = outline(state.accessibility_tree ?? state.text ?? '');
    const title = heading || url;
    const location = title + ' (' + url + ')';
    const pageKey = JSON.stringify([heading, rawUrl]);
    const action = state.action ? readable(state.action, previous?.elements, elements) : '(start)';
    // The recorded reasoning also mentions element ids, which name nothing outside that page.
    const thought = (state.thought || state.thoughts || '').replace(/\s*\(?\bbid\b\s*[=:]?\s*['"]?[\w.-]+['"]?\)?/gi, '');
    const kind = kindOf(title, rawUrl);
    if (!pages.has(pageKey)) pages.set(pageKey, { title, url, kind, names: new Set(), shown: new Map(), lines: new Map(), beyond: new Set() });
    const page = pages.get(pageKey);
    for (const name of names) page.names.add(name);
    // What the page offered, and which action brought it up when it was not there on arrival.
    const newPage = previous?.pageKey !== pageKey;
    for (const line of [...lines.filter(line => offered.test(line)), ...held]) {
      // Once for each state, because a field can be open on a new record and locked on a saved one.
      const control = identity(line) + ' ' + stateIn(line);
      if (page.lines.has(control)) continue;
      // Waiting and scrolling bring up what the page shows by itself.
      if (page.lines.size < 400) page.lines.set(control, [withoutValue(line), newPage || /^(?:noop|scroll)/.test(action) ? null : action]);
      else page.beyond.add(control);
    }

    // Keep a full outline when this kind of page is new, or has gained a fair part of new controls.
    // Another title at the same address can be another page, so there a few are enough.
    const known = kinds.get(kind) ?? { shapes: new Set(), titles: new Set() };
    const called = title.replace(/\d+/g, '#');
    const shape = lines.filter(line => !line.startsWith('row: ')).map(identity);
    const fresh = shape.filter(line => !known.shapes.has(line)).length;
    const outlined = new Set();
    if (lines.length && (!kinds.has(kind) || fresh >= (known.titles.has(called) ? Math.max(6, shape.length * 0.12) : 4))) {
      docs.push(...layoutDocs(step, location, kind, lines, outlined));
      for (const line of shape) known.shapes.add(line);
      known.titles.add(called);
      kinds.set(kind, known);
    }

    const novel = [];
    const current = new Map();
    const counts = new Map();
    for (const [i, line] of lines.entries()) {
      // Counts belong to the actual record, even when another record uses the same layout.
      const occurrence = (counts.get(line) ?? 0) + 1;
      counts.set(line, occurrence);
      current.set(occurrence + '/' + line, line);
      if (occurrence > (page.shown.get(line) ?? 0)) {
        if (!outlined.has(i)) novel.push(line);
        page.shown.set(line, occurrence);
      }
    }
    const event = 'Step ' + step + ' · ' + location + '\nArrived by: ' + action;
    const plan = thought ? '\nPlan for the next step: ' + thought : '';
    if (outlined.size) novel.push('(the rest of what this page showed is in the outline of this step)');
    blocks.push({ step, newPage, kind, header: event + plan, lines: novel });
    const delta = newPage ? [] : changesBetween(previous.current, current);
    if (delta.length) changes.push({
      step, kind, header: event + '\nChanges (~ took another state, + appeared, - disappeared)', lines: delta,
    });
    steps.push(step + '. ' + clip(action, 90) + (newPage ? ' → ' + title : ''));
    // The notes model needs observed evidence even when the layout covered the entire page.
    log.push(event + plan + '\n' + (delta.length ? delta : lines).slice(0, 10).join('\n'));
    previous = { pageKey, current, elements };
  }
  requireValue(kinds.size, 'No page text for ' + id);
  docs.push({ kind: 'steps', step: 0, text: clip('Goal: ' + goal + '\nOutcome: ' + outcome +
    '\nEvery step of this session, with the page it led to:\n' + steps.join('\n'), 3500) });
  docs.push(...pack(blocks, 'page'), ...pack(changes, 'change'));
  docs.sort((a, b) => a.step - b.step);
  return {
    docs,
    goal: clip(goal || '', 120),
    pages: [...pages.values()].map(({ title, url, kind, names, lines, beyond }) =>
      ({ title, url, kind, names: [...names], lines: [...lines.values()], ...(beyond.size ? { beyond: beyond.size } : {}) })),
    journal: 'Goal: ' + goal + '\nOutcome: ' + outcome + '\n' +
      log.map(event => clip(event, Math.max(80, Math.floor(18000 / log.length)))).join('\n'),
  };
}
