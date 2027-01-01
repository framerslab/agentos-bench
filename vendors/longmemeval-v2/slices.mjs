import { createHash } from 'node:crypto';
import { encode, decode } from 'gpt-tokenizer';
import { requireValue, dimensions, embeddingModel, fake } from './api.mjs';
import { outline, readable } from './outline.mjs';

export function keyFor(trajectory, model) {
  const { id } = trajectory;
  requireValue(typeof id === 'string' && /^[\w.-]+$/.test(id), 'Invalid trajectory id');
  const digest = createHash('sha256')
    .update(JSON.stringify([5, model, embeddingModel, dimensions, fake, trajectory])).digest('hex');
  return id + '-' + digest;
}

export function clip(text, size) {
  const tokens = encode(text);
  return tokens.length <= size ? text : decode(tokens.slice(0, size));
}

// Avoid breaking an action away from its delta. Repeat the source when a block spans slices.
function pack(blocks, kind) {
  const docs = [];
  let pending = '';
  let first;
  const flush = () => {
    if (pending) docs.push({ kind, step: first, text: pending });
    pending = '';
  };
  for (const { step, header, lines, newPage } of blocks) {
    if (newPage) flush();
    const prefix = clip(header, 380);
    let chunk = prefix;
    let size = encode(prefix).length;
    const rest = header.slice(prefix.length);
    for (const line of rest ? [rest, ...lines] : lines) {
      const tokens = encode('\n' + line);
      if (size + tokens.length > 880 && size >= 400) {
        flush();
        docs.push({ kind, step, text: chunk });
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
          docs.push({ kind, step, text: chunk });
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

// Two records of one kind differ in their numbers alone: "Incident 1315884" and "Incident 1315901".
function kindOf(title, url) {
  return (title + ' ' + url.split(/[?#]/)[0]).replace(/[\w-]*\d[\w-]*/g, '#').toLowerCase();
}

function address(url) {
  try {
    url = decodeURIComponent(url);
  } catch {
    // A page can have a stray percent sign in its address. The raw form is still usable.
  }
  return url.length > 150 ? url.slice(0, 150) + '…' : url;
}

// Only complete lines at their original positions count as covered. Later rows can be identical.
function layoutDocs(step, location, lines, covered) {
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
    return { kind: 'layout', step, group: createHash('sha256').update(layout).digest('hex'),
      text: 'Step ' + step + ' · ' + layout };
  });
}

function changesBetween(before, after) {
  const added = [];
  const removed = [];
  for (const [key, line] of after) if (!before.has(key)) added.push('+ ' + line);
  for (const [key, line] of before) if (!after.has(key)) removed.push('- ' + line);
  // Share the 60 lines equally, then use any room left by the shorter side.
  const positive = Math.max(30, 60 - removed.length);
  const negative = Math.max(30, 60 - added.length);
  const lines = [...added.slice(0, positive), ...removed.slice(0, negative)];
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
    const { title: heading, lines, names, elements } = outline(state.accessibility_tree ?? '');
    const title = heading || url;
    const location = title + ' (' + url + ')';
    const pageKey = JSON.stringify([heading, rawUrl]);
    const action = state.action ? readable(state.action, previous?.elements, elements) : '(start)';
    // The recorded reasoning also mentions element ids, which name nothing outside that page.
    const thought = (state.thought || '').replace(/\s*\(?\bbid\b\s*[=:]?\s*['"]?[\w.-]+['"]?\)?/gi, '');
    if (!pages.has(pageKey)) pages.set(pageKey, { title, url, names: new Set(), shown: new Map() });
    const page = pages.get(pageKey);
    for (const name of names) page.names.add(name);

    const kind = kindOf(title, rawUrl);
    const shapes = kinds.get(kind) ?? new Set();

    // Keep a full outline when this kind of page is new, or has gained a fair part of new controls.
    const shape = lines.filter(line => !line.startsWith('row: ')).map(line => line.replace(/ \(= .*\)$/, '').replace(/\d+/g, '#'));
    const fresh = shape.filter(line => !shapes.has(line)).length;
    const outlined = new Set();
    if (lines.length && (!kinds.has(kind) || fresh >= Math.max(6, shape.length * 0.12))) {
      docs.push(...layoutDocs(step, location, lines, outlined));
      for (const line of shape) shapes.add(line);
      kinds.set(kind, shapes);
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
    const newPage = previous?.pageKey !== pageKey;
    blocks.push({ step, newPage, header: event + '\nGoal: ' + clip(goal || '', 60) + plan, lines: novel });
    const delta = newPage ? [] : changesBetween(previous.current, current);
    if (delta.length) changes.push({
      step, header: event + '\nChanges (+ appeared, - disappeared)', lines: delta,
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
    pages: [...pages.values()].map(({ title, url, names }) =>
      ({ title, url, names: [...names] })),
    journal: 'Goal: ' + goal + '\nOutcome: ' + outcome + '\n' +
      log.map(event => clip(event, Math.max(80, Math.floor(18000 / log.length)))).join('\n'),
  };
}
