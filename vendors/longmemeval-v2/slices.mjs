import { createHash } from 'node:crypto';
import { encode, decode } from 'gpt-tokenizer';
import { requireValue, dimensions, embeddingModel, fake } from './api.mjs';

export function keyFor(trajectory, model) {
  const { id } = trajectory;
  requireValue(typeof id === 'string' && /^[\w.-]+$/.test(id), 'Invalid trajectory id');
  const digest = createHash('sha256')
    .update(JSON.stringify([2, model, embeddingModel, dimensions, fake, trajectory])).digest('hex');
  return id + '-' + digest;
}

export function clip(text, size) {
  const tokens = encode(text);
  return tokens.length <= size ? text : decode(tokens.slice(0, size));
}

const controls = /^(?:RootWebArea|heading|form|label(?:text)?|legend|field(?:set)?|input|textarea|textbox|searchbox|combobox|listbox|(?:listbox|menulist)?option|menuitem\w*|button|togglebutton|checkbox|radiogroup|radio|switch|slider|spinbutton|tab(?:list|panel)?|columnheader|rowheader|rowgroup|row|gridcell|cell|grid|table|link|status|dialog|group|treeitem|StaticText)\b/i;

function label(line) {
  const match = line.match(/^\S+\s+(['"])(.*?)\1(?=,|\s+\w+=|$)/);
  return match?.[2].replace(/\\u[eEfF][0-9a-fA-F]{3}|[\uE000-\uF8FF]/g, '').trim();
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

export function sliceSession(trajectory) {
  const { id, goal, states, outcome, start_url: startUrl } = trajectory;
  requireValue(states?.length, 'No states for ' + id);
  const layouts = new Set();
  const pages = new Map();
  const blocks = [];
  const changes = [];
  const docs = [];
  const log = [];
  let previous;

  for (const state of states) {
    const step = state.step ?? state.state_index;
    const url = state.url || startUrl || '(unknown URL)';
    const action = state.action || '(start)';
    const thought = state.thought || '';
    const lines = (state.accessibility_tree ?? '').split(/\r?\n/)
      .map(line => line.replace(/^(\s*)\[[\w.-]+\]\s*/, '$1').trimEnd()).filter(Boolean);
    const title = label(lines.find(line => /^\s*RootWebArea\b/i.test(line))?.trim() ?? '') || url;
    const location = title + ' (' + url + ')';
    if (!pages.has(location)) pages.set(location, { title, url, names: new Set(), counts: new Map() });
    const page = pages.get(location);
    const outline = [];
    const novel = [];
    const current = new Map();
    const counts = new Map();

    for (const line of lines) {
      const text = line.trim();
      // Each page remembers how many copies of a line have already been shown together.
      const occurrence = (counts.get(text) ?? 0) + 1;
      counts.set(text, occurrence);
      current.set(occurrence + '/' + text, line);
      if (occurrence > (page.counts.get(text) ?? 0)) {
        novel.push(line);
        page.counts.set(text, occurrence);
      }
      if (!controls.test(text)) continue;
      const name = label(text);
      if (name && !/^RootWebArea\b/i.test(text)) page.names.add(name);
      // Attributes and indentation distinguish defaults and repeated table cells.
      outline.push(line);
    }
    const layout = location + '\n' + outline.join('\n');
    if (outline.length && !layouts.has(layout)) {
      layouts.add(layout);
      docs.push({ kind: 'layout', step, text: 'Step ' + step + ' · ' + layout });
    }
    const event = 'Step ' + step + ' · ' + location + '\nAction: ' + action;
    const newPage = previous?.location !== location;
    blocks.push({ step, newPage, header: event + '\nGoal: ' + (goal || '') +
      '\nThought: ' + thought, lines: novel });
    const delta = [];
    if (!newPage) {
      for (const [key, line] of current) if (delta.length < 60 && !previous.current.has(key)) delta.push('+ ' + line);
      for (const [key, line] of previous.current) if (delta.length < 60 && !current.has(key)) delta.push('- ' + line);
      if (delta.length) changes.push({
        step, header: event + '\nChanges (+ appeared, - disappeared)', lines: delta,
      });
    }
    log.push(event + '\n' + thought + '\n' + (newPage ? novel : delta).slice(0, 10).join('\n'));
    previous = { location, current };
  }
  requireValue([...pages.values()].some(page => page.counts.size), 'No page text for ' + id);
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
