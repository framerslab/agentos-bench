import { createHash } from 'node:crypto';
import { encode, decode } from 'gpt-tokenizer';
import { requireValue, dimensions, embeddingModel, fake } from './api.mjs';
import { outline, readable } from './outline.mjs';

export function keyFor(trajectory, model) {
  const { id } = trajectory;
  requireValue(typeof id === 'string' && /^[\w.-]+$/.test(id), 'Invalid trajectory id');
  const digest = createHash('sha256')
    .update(JSON.stringify([3, model, embeddingModel, dimensions, fake, trajectory])).digest('hex');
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

// A long table shows its shape in a few rows. The page slices hold all of them.
function shortTables(lines) {
  const kept = [];
  let rows = 0;
  for (const [i, line] of lines.entries()) {
    rows = line.startsWith('row: ') ? rows + 1 : 0;
    if (rows <= 8) kept.push(line);
    else if (!lines[i + 1]?.startsWith('row: ')) kept.push('(' + (rows - 8) + ' more rows)');
  }
  return kept;
}

function layoutDocs(step, location, kind, lines) {
  const parts = [[]];
  let size = 0;
  for (const line of shortTables(lines).map(line => clip(line, 900))) {
    const tokens = encode(line).length + 1;
    if (size + tokens > 3000) {
      parts.push([]);
      size = 0;
    }
    parts.at(-1).push(line);
    size += tokens;
  }
  return parts.map((part, i) => ({
    kind: 'layout', step, group: kind + ' ' + i, text: 'Step ' + step + ' · ' + location + '\nEverything on this page' +
      (parts.length > 1 ? ', part ' + (i + 1) + ' of ' + parts.length : '') + ', top to bottom:\n' + part.join('\n'),
  }));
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
    const url = address(state.url || startUrl || '(unknown URL)');
    const { title: heading, lines, names, elements } = outline(state.accessibility_tree ?? '');
    const title = heading || url;
    const location = title + ' (' + url + ')';
    const action = state.action ? readable(state.action, previous?.elements, elements) : '(start)';
    // The recorded reasoning also mentions element ids, which name nothing outside that page.
    const thought = (state.thought || '').replace(/\s*\(?\bbid\b\s*[=:]?\s*['"]?[\w.-]+['"]?\)?/gi, '');
    if (!pages.has(location)) pages.set(location, { title, url, names: new Set() });
    for (const name of names) pages.get(location).names.add(name);

    const kind = kindOf(title, url);
    if (!kinds.has(kind)) kinds.set(kind, { counts: new Map(), shapes: new Set() });
    const { counts: shown, shapes } = kinds.get(kind);

    // Keep a full outline when this kind of page is new, or has gained a fair part of new controls.
    const shape = lines.filter(line => !line.startsWith('row: ')).map(line => line.replace(/ \(= .*\)$/, '').replace(/\d+/g, '#'));
    const fresh = shape.filter(line => !shapes.has(line)).length;
    let outlined = new Set();
    if (lines.length && (!shapes.size || fresh >= Math.max(6, shape.length * 0.12))) {
      docs.push(...layoutDocs(step, location, kind, lines));
      for (const line of shape) shapes.add(line);
      // The page slice of this step keeps what the outline left out, such as the later rows of a table.
      outlined = new Set(shortTables(lines));
    }

    const novel = [];
    const current = new Map();
    const counts = new Map();
    for (const line of lines) {
      // Each kind of page remembers how many copies of a line were already shown together.
      const occurrence = (counts.get(line) ?? 0) + 1;
      counts.set(line, occurrence);
      current.set(occurrence + '/' + line, line);
      if (occurrence > (shown.get(line) ?? 0)) {
        if (!outlined.has(line)) novel.push(line);
        shown.set(line, occurrence);
      }
    }
    const event = 'Step ' + step + ' · ' + location + '\nAction: ' + action;
    const newPage = previous?.location !== location;
    blocks.push({ step, newPage, header: event + '\nGoal: ' + clip(goal || '', 60) +
      '\nThought: ' + thought, lines: novel });
    const delta = [];
    if (!newPage) {
      for (const [key, line] of current) if (delta.length < 60 && !previous.current.has(key)) delta.push('+ ' + line);
      for (const [key, line] of previous.current) if (delta.length < 60 && !current.has(key)) delta.push('- ' + line);
      if (delta.length) changes.push({
        step, header: event + '\nChanges (+ appeared, - disappeared)', lines: delta,
      });
    }
    steps.push(step + '. ' + clip(action, 90) + (newPage ? ' → ' + title : ''));
    log.push(event + '\n' + thought + '\n' + (newPage ? novel : delta).slice(0, 10).join('\n'));
    previous = { location, current, elements };
  }
  requireValue([...kinds.values()].some(({ counts }) => counts.size), 'No page text for ' + id);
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
