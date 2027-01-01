import { createRequire } from 'node:module';
import { setImmediate as turn } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { dimensions, embed, fake, requireValue } from './api.mjs';
import { Atlas, outlinesOf, place, titleOf } from './atlas.mjs';
import { investigate, missed, show, tally } from './brief.mjs';
import { identity } from './outline.mjs';
import { checkPremise, preparePages } from './premise.mjs';
import { clip } from './slices.mjs';

const vendor = createRequire(new URL('../agentos/package.json', import.meta.url));
const pinned = vendor('./package.json').dependencies['@framers/agentos'];
requireValue(fake || vendor('@framers/agentos/package.json').version === pinned,
  'Install the pinned AgentOS runtime in vendors/agentos');
const load = name => import(pathToFileURL(vendor.resolve('@framers/agentos/' + name)).href);
export const { BM25Index } = await load('cognition/rag');
const { reciprocalRankFusion } = await load('memory');

let encoder;
export async function warm() {
  if (fake || encoder) return;
  const { LocalCrossEncoderReranker } = await load('cognition/rag/reranking');
  encoder = new LocalCrossEncoderReranker({
    providerId: 'local', maxSequenceLength: 256, batchSize: 8, intraOpNumThreads: 3,
  });
  await encoder.initialize();
}

export async function shutdown() {
  await encoder?.dispose();
}

// Milliseconds spent in each part of the timed queries, printed when the server stops.
const phases = new Map();
function spent(phase, since) {
  if (!phases.has(phase)) phases.set(phase, []);
  phases.get(phase).push(performance.now() - since);
}

export function reportPhases() {
  const report = {};
  for (const [phase, times] of phases) {
    times.sort((a, b) => a - b);
    const round = ms => Math.round(ms * 10) / 10;
    report[phase] = { calls: times.length, mean_ms: round(times.reduce((a, b) => a + b) / times.length),
      median_ms: round(times[times.length >> 1]), max_ms: round(times.at(-1)) };
  }
  console.error(JSON.stringify({ query_phases: report }));
  if (tally.asked || unembedded) console.error(JSON.stringify({ briefs: tally, searched_by_keywords_alone: unembedded }));
}

// Words are numbered once for the whole process, so a session keeps numbers instead of strings.
const wordNumbers = new Map();
function wordNumber(word) {
  if (!wordNumbers.has(word)) wordNumbers.set(word, wordNumbers.size);
  return wordNumbers.get(word);
}

// A large history has about 150,000 slices. One block of memory for each kind of value keeps them
// small, and keeps file reads out of the timed query.
export function prepareSession({ key, id, goal, docs, pages }) {
  requireValue(docs?.length && pages?.length, 'Empty artifact for ' + id);
  const index = new BM25Index();
  const vectors = new Float32Array(docs.length * dimensions);
  const ends = new Uint32Array(docs.length);
  const texts = [];
  let size = 0;
  for (const [i, { text, vector }] of docs.entries()) {
    requireValue(text?.trim(), 'Missing text for ' + id + '/' + i);
    const bytes = Buffer.from(vector, 'base64');
    requireValue(bytes.length === dimensions * 4, 'Bad embedding for ' + id + '/' + i);
    const row = vectors.subarray(i * dimensions, (i + 1) * dimensions);
    bytes.copy(Buffer.from(row.buffer, row.byteOffset, row.byteLength));
    requireValue(row.every(Number.isFinite) && row.some(Boolean), 'Bad embedding for ' + id + '/' + i);
    index.addDocument(String(i), text);
    texts.push(Buffer.from(text));
    size += texts[i].length;
    ends[i] = size;
  }
  const { documents, terms } = index.toJSON();
  // Kept once for each title, because a title cut from a slice holds on to the whole of its text.
  const titles = new Map();
  const title = name => titles.get(name) ?? titles.set(name, name).get(name);
  const rows = terms.map(([word, pairs]) => [wordNumber(word), pairs]).sort((a, b) => a[0] - b[0]);
  const starts = new Uint32Array(rows.length + 1);
  for (const [i, [, pairs]] of rows.entries()) starts[i + 1] = starts[i] + pairs.length;
  const postings = new Uint32Array(starts[rows.length] * 2);
  for (const [i, [, pairs]] of rows.entries()) {
    for (const [j, pair] of pairs.entries()) postings.set(pair, (starts[i] + j) * 2);
  }
  return {
    key, id, goal, count: docs.length, kinds: docs.map(doc => doc.kind), steps: docs.map(doc => doc.step), pageOf: docs.map(doc => doc.page && [place(doc.page), title(titleOf(doc.text) ?? '')]),
    ...preparePages(pages), outlines: outlinesOf(docs),
    // Compared by their words alone, so the keys are made once for all views.
    recorded: pages.map(page => ({ ...page, kind: place(page.kind), lines: (page.lines ?? []).map(([line, after]) => [line, after, identity(line)]) })),
    vectors, text: Buffer.concat(texts), ends, lengths: Uint32Array.from(documents, ([, length]) => length),
    words: Uint32Array.from(rows, ([number]) => number), starts, postings,
    read(position) {
      return { id: id + '/' + position, kind: this.kinds[position], step: this.steps[position],
        text: this.text.toString('utf8', position ? ends[position - 1] : 0, ends[position]) };
    },
  };
}

function find(sorted, value) {
  let low = 0;
  let high = sorted.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (sorted[middle] === value) return middle;
    if (sorted[middle] < value) low = middle + 1;
    else high = middle - 1;
  }
  return -1;
}

// The highest scores first. One pass, because only about a hundred of them are kept.
// Equal scores share a rank. At the cutoff, keep the first ones visited.
function best(scores, depth, above) {
  const top = [];
  for (let n = 0; n < scores.length; n++) {
    const score = scores[n];
    if (score <= above || (top.length === depth && score <= top[depth - 1].score)) continue;
    let at = top.length;
    while (at && top[at - 1].score < score) at--;
    top.splice(at, 0, { n, score });
    if (top.length > depth) top.pop();
  }
  let rank = 0;
  return top.map(({ n, score }, i) => {
    if (!i || score !== top[i - 1].score) rank = i + 1;
    return { n, score, rank };
  });
}

const scorer = new BM25Index();

export class View {
  sessions = new Map();
  atlas = new Atlas(text => scorer.tokenizeText(text));
  size = 0;
  tokens = 0;

  insert(session) {
    if (this.sessions.has(session.key)) return;
    for (const other of this.sessions.values()) {
      requireValue(other.session.id !== session.id, 'Conflicting session versions for ' + session.id);
    }
    this.sessions.set(session.key, { session, base: this.size });
    this.size += session.count;
    for (const length of session.lengths) this.tokens += length;
    this.atlas.insert(session);
  }

  // The scores BM25Index.search gives for the slices of this view, with its tokenizer and constants.
  // Its own search makes a set for each matching slice, too slow for a common word in a large history.
  // The spec compares the two.
  lexical(query, depth) {
    const { k1, b } = scorer;
    const average = this.tokens / this.size || 1;
    const scores = new Float64Array(this.size);
    for (const word of scorer.tokenizeText(query)) {
      const number = wordNumbers.get(word);
      if (number === undefined) continue;
      const found = [];
      let matches = 0;
      for (const { session, base } of this.sessions.values()) {
        const at = find(session.words, number);
        if (at < 0) continue;
        found.push({ session, base, from: session.starts[at], to: session.starts[at + 1] });
        matches += session.starts[at + 1] - session.starts[at];
      }
      const idf = Math.log((this.size - matches + 0.5) / (matches + 0.5) + 1);
      for (const { session: { postings, lengths }, base, from, to } of found) {
        for (let i = from; i < to; i++) {
          const doc = postings[i * 2];
          const count = postings[i * 2 + 1];
          const numerator = count * (k1 + 1);
          const denominator = count + k1 * (1 - b + b * (lengths[doc] / average));
          scores[base + doc] += idf * (numerator / denominator);
        }
      }
    }
    return best(scores, depth, 0);
  }

  // The words of a text that few slices have. "Page" and "click" fit everything.
  rare(text) {
    const most = Math.max(3, 0.03 * this.size);
    return [...new Set(scorer.tokenizeText(text))].filter(word => {
      const number = wordNumbers.get(word);
      if (number === undefined) return false;
      let matches = 0;
      for (const { session } of this.sessions.values()) {
        const at = find(session.words, number);
        if (at >= 0) matches += session.starts[at + 1] - session.starts[at];
        if (matches > most) return false;
      }
      return true;
    });
  }

  dense(vector, depth) {
    const scores = new Float64Array(this.size);
    for (const { session: { vectors, count }, base } of this.sessions.values()) {
      for (let doc = 0, at = 0; doc < count; doc++, at += dimensions) {
        let score = 0;
        for (let i = 0; i < dimensions; i++) score += vectors[at + i] * vector[i];
        scores[base + doc] = score;
      }
    }
    return best(scores, depth, -Infinity);
  }

  locate(n) {
    let holder;
    for (const entry of this.sessions.values()) {
      if (entry.base > n) break;
      holder = entry;
    }
    return { session: holder.session, position: n - holder.base };
  }

  // The slice numbered n in this view. An outline stands for its page, so it becomes the page's record.
  slice(n, loaded) {
    const { session, position } = this.locate(n);
    const page = session.kinds[position] === 'layout' && this.atlas.at(...session.pageOf[position]);
    return page ? this.page(page, loaded) : this.moment(session, position, loaded);
  }

  page(page, loaded) {
    if (!loaded.has(page.id)) keep({ id: page.id, kind: 'page record', page, text: this.atlas.record(page, loaded) + this.beside(page, loaded) }, loaded);
    return loaded.get(page.id);
  }

  // The record of a page shows the outline of one recording. A search can have found another, for a
  // message or a value that only that one shows. Its lines with words of the question are added.
  beside(page, { found, words }) {
    const typical = this.atlas.typical(page);
    const known = new Set(typical?.lines.map(({ line }) => line));
    const fitting = [];
    for (const [i, { session, position, rank }] of (found?.get(page) ?? []).slice(0, 3).entries()) {
      if (typical?.session === session && typical.positions.includes(position)) continue;
      const own = session.read(position).text.split('\n').slice(2).filter(line => !known.has(line));
      // One of the best matches of all is there for what it shows: this order, that saved form.
      if (!i && rank < 10) {
        const values = own.filter(line => /\(= |^row: |^(?!## |table columns: |[a-z]+ (?:"|\(no name\)))/.test(line));
        if (values.length) fitting.push('Session ' + session.id + ', step ' + session.steps[position] + ' showed: ' + clip(values.join(' ; '), 350));
        continue;
      }
      const lines = own
        // The first word of a control says what it is, and is in half of all questions.
        .map(line => ({ line, fit: new Set(scorer.tokenizeText(line.replace(/^[a-z]+ (?=")/, '')).filter(word => words.has(word))).size }))
        .filter(({ fit }) => fit).sort((a, b) => b.fit - a.fit).slice(0, 5);
      if (lines.length) fitting.push('Session ' + session.id + ', step ' + session.steps[position] + ': ' + lines.map(({ line }) => clip(line, 60)).join(' ; '));
    }
    return fitting.length ? '\nFrom other recordings of this page that the search found\n' + fitting.join('\n') : '';
  }

  kind(kind, loaded) {
    return loaded.get(kind.id) ?? keep({ id: kind.id, kind: 'kind of page', text: this.atlas.kindRecord(kind) }, loaded);
  }

  site(site, loaded) {
    return loaded.get(site.id) ?? keep({ id: site.id, kind: 'site record', text: this.atlas.siteRecord(site) }, loaded);
  }

  // One slice of a session, with the id of the page it was recorded on.
  moment(session, position, loaded) {
    const page = session.pageOf[position] && this.atlas.at(...session.pageOf[position]);
    return keep({ ...session.read(position), session: session.id, of: page?.id, goal: session.goal }, loaded);
  }

  // The list of everything one session did.
  steps(id, loaded) {
    for (const { session } of this.sessions.values()) {
      if (session.id === id) return session.kinds.flatMap((kind, position) => kind === 'steps' ? [this.moment(session, position, loaded)] : []);
    }
    return [];
  }

  // Any record by its id.
  record(id, loaded) {
    const [, name, position] = id.match(/^(.+)\/(\d+)$/) ?? [];
    if (!name) {
      const [page, kind, site] = [this.atlas.find(id), this.atlas.findKind(id), this.atlas.findSite(id)];
      return page ? this.page(page, loaded) : kind ? this.kind(kind, loaded) : site ? this.site(site, loaded) : undefined;
    }
    for (const { session } of this.sessions.values()) if (session.id === name && position < session.count) return this.moment(session, Number(position), loaded);
  }

  // Everything one session recorded between two steps.
  span(id, from, to, loaded) {
    const [, name, position] = id.match(/^(.+)\/(\d+)$/) ?? [];
    for (const { session } of this.sessions.values()) {
      if (session.id !== (name ?? id)) continue;
      // Given the id of a record, and no step that the session has: the step of that record.
      if (name && !session.steps.includes(from)) from = to = session.steps[position] ?? from;
      // Two short steps on one page share a slice, which bears the number of the first.
      const begins = {};
      for (const [position, step] of session.steps.entries()) {
        const kind = session.kinds[position];
        if (step <= from && ['page', 'change'].includes(kind)) begins[kind] = Math.max(begins[kind] ?? 0, step);
      }
      return session.steps.flatMap((step, position) =>
        (step >= from && step <= Math.max(from, to)) || step === begins[session.kinds[position]] ? [this.moment(session, position, loaded)] : []);
    }
    return [];
  }
}

// What one query has read: its records by id, the recordings of each page that its searches found,
// and the words that tell them apart.
class Loaded extends Map {
  // For the outline of a page and for what else was seen there, in tokens.
  limit = 3400;
  room = 1300;
  // Every word of the question, and the rare ones of all searches.
  said = new Set();
  found = new Map();
  words = new Set();
}

// One object for each record in a query, so a record found twice is counted once.
function keep(doc, loaded) {
  if (!loaded.has(doc.id)) loaded.set(doc.id, doc);
  return loaded.get(doc.id);
}

function fuse(dense, sparse) {
  const rows = list => list.map(({ n, rank }) => ({ id: String(n), rank }));
  return reciprocalRankFusion(rows(dense), rows(sparse), { denseWeight: 0.5, sparseWeight: 0.5 });
}

function excerpt(text, words) {
  if (text.length <= 740) return text;
  const lower = text.toLowerCase();
  const offsets = words.map(word => lower.indexOf(word)).filter(i => i >= 0);
  const start = Math.max(0, (offsets[0] ?? 0) - 190);
  return text.slice(0, 110) + '\n' + text.slice(start, start + 620);
}

async function rerank(question, docs) {
  const words = [...new Set(question.toLowerCase().match(/[\p{L}\d_-]{3,}/gu))]
    .sort((a, b) => b.length - a.length);
  const documents = docs.map(({ id, text }) => ({ id, content: excerpt(text, words) }));
  if (fake) return documents;
  const { results } = await encoder.rerank({ query: question, documents }, {
    topN: docs.length, params: { maxQueryTokens: 96 },
  });
  requireValue(results?.length === docs.length && results.every(row => Number.isFinite(row.relevanceScore)),
    'Incomplete local cross-encoder response');
  return results;
}

// The searches take turns, and a turn ends with a record nobody found before. Adding the scores up
// instead let the page that matches every search best take all the places. One long session can do
// the same, so each session gets a share and its other records wait until the rest are in.
function takeTurns(lists, count, companions) {
  const pool = new Map();
  const waiting = new Map();
  const perSession = new Map();
  const share = Math.max(3, Math.ceil(count / 8));
  const at = lists.map(() => 0);
  for (let found = true; found && pool.size < count;) {
    found = false;
    for (const [i, list] of lists.entries()) {
      while (at[i] < list.length && pool.size < count) {
        const doc = list[at[i]++]();
        if (pool.has(doc.id)) continue;
        const taken = doc.session ? perSession.get(doc.session) ?? 0 : 0;
        if (taken >= share) {
          waiting.set(doc.id, doc);
          continue;
        }
        if (doc.session) perSession.set(doc.session, taken + 1);
        pool.set(doc.id, doc);
        // A page that is one of many like it brings the record of its kind, and that of its site.
        for (const also of companions(doc)) if (!pool.has(also.id)) pool.set(also.id, also);
        found = true;
        break;
      }
    }
  }
  return [...pool.values(), ...waiting.values()].slice(0, count);
}

// Copies of a page collapse into one record, so each search looks deeper than it returns.
const depth = 240;
let unembedded = 0;
// Queries without vectors or a brief: those in a row, and all that an outage cost.
let streak = 0;
let outages = 0;

async function retrieve(view, loaded, queries, count, budget, { stories = 0, meanwhile = () => {} } = {}) {
  let since = performance.now();
  const answer = embed(queries, budget);
  // A failure is raised where the vectors are awaited, after the work below.
  answer.catch(() => {});
  // Let the request leave, then use the wait for the work that needs no vector.
  await turn();
  const started = performance.now();
  const sparse = queries.map(query => view.lexical(query, depth));
  spent('lexical', started);
  meanwhile();
  // Without the embedding service the keywords still find something.
  const vectors = await answer.catch(error => {
    if (!missed(error)) throw error;
    unembedded++;
    budget.outage = true;
    console.error('Searched by keywords alone:', error.message);
  });
  spent('embedding_with_lexical', since);
  since = performance.now();
  const ranked = sparse.map((words, i) => vectors ? fuse(view.dense(vectors[i], depth), words).map(({ id }) => Number(id)) : words.map(({ n }) => n));
  for (const word of view.rare(queries.join(' '))) loaded.words.add(word);
  for (const list of ranked) for (const [rank, n] of list.entries()) {
    const { session, position } = view.locate(n);
    const page = session.kinds[position] === 'layout' && view.atlas.at(...session.pageOf[position]);
    if (!page) continue;
    if (!loaded.found.has(page)) loaded.found.set(page, []);
    const hits = loaded.found.get(page);
    if (!hits.some(hit => hit.session === session && hit.position === position)) hits.push({ session, position, rank });
  }
  const lists = ranked.map(list => list.map(n => () => view.slice(n, loaded)));
  // A question that compares pages names them. Their records come in by title, whatever else matches.
  for (const found of view.atlas.named(queries.join('\n'))) {
    lists.push(found.map(page => () => view.page(page, loaded)));
  }
  view.atlas.kinds();
  // A moment says little without the steps around it. The sessions found first bring all of theirs.
  const told = new Set();
  const companions = ({ page, session }) => {
    if (page) return [...(page.sibling ? [view.kind(page.sibling, loaded)] : []), ...(page.site.id ? [view.site(page.site, loaded)] : [])];
    if (!session || told.size >= stories || told.has(session)) return [];
    told.add(session);
    return view.steps(session, loaded);
  };
  let pool = takeTurns(lists, count, companions);
  // Without vectors a question can share no word with any record. The pages recorded most often are then the best guess.
  if (!pool.length) pool = [...view.atlas.pages].sort((a, b) => b.sessions.size - a.sessions.size).slice(0, count).map(page => view.page(page, loaded));
  requireValue(pool.length, 'No candidates for query');
  spent('dense_and_fusion', since);
  return pool;
}

const reading = 'Records of earlier sessions on these sites. A page record merges every recording of one page: its fullest outline, ' +
  'then whatever else was seen on it. A control or option it does not list was not seen on that page, unless the record says that it leaves lines out. ' +
  'Other records show one moment of one session.';

const itemLimit = 1200;
const cut = '\n(record cut here)\n\n';

function boundary(text, start, size) {
  let end = start + size;
  const newline = text.lastIndexOf('\n', end - 1);
  if (newline >= start + Math.floor(size * 2 / 3)) return newline + 1;
  if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
  return end;
}

export function pack(docs, notes, limit) {
  const items = [];
  // The harness counts reader tokens after timing query(). Leave it frequent
  // item boundaries so it can trim a long layout without losing the whole page.
  let remaining = Math.floor(limit * 3.2);
  for (const doc of [reading, ...[].concat(notes), ...docs]) {
    if (!doc) continue;
    if (remaining <= cut.length + 1) break;
    let text = (typeof doc === 'object' ? show(doc) : doc) + '\n\n';
    // The harness drops what exceeds its own count of tokens. Then the last record lacks its end, and
    // its length tells.
    if (typeof doc === 'object' && text.length > itemLimit) {
      const title = text.indexOf('\n');
      text = text.slice(0, title) + ', ' + text.length + ' characters' + text.slice(title);
    }
    for (let start = 0; start < text.length;) {
      const space = Math.min(itemLimit, remaining);
      let value = text.slice(start, start + space);
      if (start + space < text.length) {
        // Leave room to mark a partial record even when the next item would barely fit.
        // Keep the final blank line with at least one character of the record.
        const end = boundary(text, start, Math.min(space, text.length - start - 3));
        if (remaining - (end - start) - 13 <= cut.length + 1) {
          value = text.slice(start, boundary(text, start, space - cut.length)).trimEnd() + cut;
          items.push({ type: 'text', value });
          remaining = 0;
          break;
        }
        value = text.slice(start, end);
      }
      items.push({ type: 'text', value });
      remaining -= value.length + 13;
      start += value.length;
    }
  }
  requireValue(items.length, 'No text within the memory budget');
  return items;
}

// A record in fewer characters, cut at the end of a line when one is near. It says that it was cut.
const within = (text, size) => text.length <= size ? text : text.slice(0, boundary(text, 0, size - cut.length)).trimEnd() + cut.trimEnd();

// Every lookup, including the ones the brief's writer asks for, stays in this view.
export async function query(view, config, question, image, budget) {
  requireValue(view.sessions.size && question?.trim(), 'Query needs an inserted session and a question');
  const begun = performance.now();
  budget.outage = false;
  const loaded = new Loaded();
  if (!config.brief) Object.assign(loaded, { limit: 1000, room: 400 });
  loaded.said = view.atlas.words(question);
  let premise;
  const first = await retrieve(view, loaded, [question], config.candidates, budget, { stories: config.brief ? 4 : 0, meanwhile: () => {
    const since = performance.now();
    premise = checkPremise([...view.sessions.values()].map(({ session }) => session), question);
    spent('premise', since);
  } });
  let docs = first;
  let notes = [premise];
  let bare = false;
  if (config.brief) {
    const since = performance.now();
    const { text, cited, others, seen, failed } = await investigate(config.brief, question, image, {
      first, listing: config.brief.rounds ? view.atlas.list() : '', hint: premise,
      search: queries => retrieve(view, loaded, queries, 8 * queries.length, budget),
      pages: ids => ids.flatMap(id => view.record(id, loaded) ?? []),
      record: id => view.record(id, loaded),
      session: (id, from, to) => view.span(id, from, to, loaded),
    }, budget);
    spent('brief', since);
    // Without a brief the reader has the records alone.
    if (text) notes = ['Evidence brief, written by a model that read the records found for this question:\n' + text];
    bare = !text;
    budget.outage ||= failed;
    // The reader has less room than the writer had. Long records share it, so that none is cut away.
    const room = config.maxTokens - Math.ceil((text.length + reading.length) / 3.2);
    const share = Math.max(100, Math.floor(0.9 * room / (cited.length || 1)));
    const size = Math.floor(share * 3.2);
    const fitted = cited.map(doc => {
      if (doc.text.length <= size) return doc;
      if (!doc.page) return { ...doc, text: within(doc.text, size) };
      // What the search matched on the page stays, and the rest of its record gives way.
      const beside = within(view.beside(doc.page, loaded), size >> 1);
      const left = (size - beside.length) / 3.2;
      const record = view.atlas.record(doc.page, { limit: Math.floor(left * 0.6), room: Math.floor(left * 0.15), said: loaded.said });
      return { ...doc, text: within(record, size - beside.length) + beside };
    });
    docs = [...fitted, ...new Set([...others, ...first, ...seen].filter(doc => !cited.includes(doc)))];
  } else {
    const since = performance.now();
    // The cross-encoder is most of this query's time. It orders the head of the pool, and the rest
    // follow as the fusion ranked them.
    const head = await rerank(question, first.slice(0, config.reranked ?? first.length));
    let pages = 0;
    docs = [...head.map(({ id }) => loaded.get(id)), ...first.slice(head.length)].map(doc =>
      // The best page is given whole. Others are shortened, so that several fit.
      doc.page && !pages++ ? { ...doc, text: view.atlas.record(doc.page, { said: loaded.said }) + view.beside(doc.page, loaded) } : doc);
    spent('rerank', since);
  }
  const items = pack(docs, notes, config.maxTokens);
  spent('query', begun);
  // Such a query still has an answer, and the provider may refuse a question or two. Ten in a row mean
  // that something is broken. Twelve lost to outages are a twentieth of a domain. The reader has not been
  // asked by then, so the domain can be run again.
  streak = budget.outage || bare ? streak + 1 : 0;
  if (budget.outage) outages++;
  requireValue(streak < 10, 'Ten queries in a row had no vectors or no brief');
  requireValue(outages < 12, 'Twelve queries lost their vectors or their brief to outages');
  return items;
}
