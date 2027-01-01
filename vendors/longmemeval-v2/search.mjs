import { setImmediate as turn } from 'node:timers/promises';
import { dimensions, embed, fake, requireValue } from './api.mjs';
import { clipByTokens, countBpeTokens } from './atlas.mjs';
import { investigate, missed, tally } from './brief.mjs';
import { checkPremise } from './premise.mjs';
import { BM25Index, loadReranking, pageAtlas } from './runtime.mjs';

export { BM25Index };

let encoder;
let standaloneRerankWarned = false;
export async function warm() {
  if (fake || encoder) return;
  try {
    const { LocalCrossEncoderReranker } = await loadReranking();
    const candidate = new LocalCrossEncoderReranker({
      providerId: 'local',
      maxSequenceLength: 256,
      batchSize: 8,
      intraOpNumThreads: 3,
    });
    await candidate.initialize();
    encoder = candidate;
  } catch (error) {
    if (process.env.AGENTOS_STANDALONE_BUNDLE !== '1') throw error;
    if (!standaloneRerankWarned) {
      standaloneRerankWarned = true;
      console.error(
        'Local cross-encoder unavailable in standalone bundle without host @huggingface/transformers; using hybrid RRF order:',
        error?.message ?? String(error),
      );
    }
  }
}

export async function shutdown() {
  await encoder?.dispose();
}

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
    report[phase] = {
      calls: times.length,
      mean_ms: round(times.reduce((a, b) => a + b) / times.length),
      median_ms: round(times[times.length >> 1]),
      max_ms: round(times.at(-1)),
    };
  }
  console.error(JSON.stringify({ query_phases: report }));
  if (tally.asked || unembedded) {
    console.error(JSON.stringify({ briefs: tally, searched_by_keywords_alone: unembedded }));
  }
}

export function prepareSession(artifact) {
  return pageAtlas.preparePackedSession(artifact, {
    dimensions,
    countTokens: countBpeTokens,
  });
}

const INDEX_OMISSION_RE =
  /\(\d+ more (?:rows|changed|appeared|disappeared)\)|\(\d+ (?:lines|repeats of these lines|more groups) left out here\)|; and \d+ more, left out here|not complete\)/;

export class View extends pageAtlas.PackedHybridView {
  constructor(options = {}) {
    super({ countTokens: countBpeTokens, ...options });
  }

  page(page, loaded) {
    const doc = super.page(page, loaded);
    if (doc.complete && INDEX_OMISSION_RE.test(doc.text)) {
      doc.complete = false;
    }
    return doc;
  }
}

function excerpt(text, words) {
  if (text.length <= 740) return text;
  const lower = text.toLowerCase();
  const offsets = words.map(word => lower.indexOf(word)).filter(i => i >= 0);
  const start = Math.max(0, (offsets[0] ?? 0) - 190);
  return text.slice(0, 110) + '\n' + text.slice(start, start + 620);
}

async function rerank(question, docs) {
  const words = [...new Set(question.toLowerCase().match(/[\p{L}\d_-]{3,}/gu) ?? [])].sort(
    (a, b) => b.length - a.length,
  );
  const documents = docs.map(({ id, text }) => ({ id, content: excerpt(text, words) }));
  if (fake || !encoder) return documents;
  const { results } = await encoder.rerank(
    { query: question, documents },
    { topN: docs.length, params: { maxQueryTokens: 96 } },
  );
  requireValue(
    results?.length === docs.length && results.every(row => Number.isFinite(row.relevanceScore)),
    'Incomplete local cross-encoder response',
  );
  return results;
}

const depth = 240;
let unembedded = 0;
let streak = 0;
let outages = 0;

async function retrieve(
  view,
  loaded,
  queries,
  count,
  budget,
  { stories = 0, meanwhile = () => {} } = {},
) {
  let since = performance.now();
  const answer = embed(queries, budget);
  answer.catch(() => {});
  await turn();
  const started = performance.now();
  const sparse = queries.map(q => view.lexical(q, depth));
  spent('lexical', started);
  meanwhile();
  const vectors = await answer.catch(error => {
    if (!missed(error)) throw error;
    unembedded++;
    budget.outage = true;
    console.error('Searched by keywords alone:', error.message);
  });
  spent('embedding_with_lexical', since);
  since = performance.now();
  const ranked = sparse.map((words, i) =>
    vectors ? view.fuse(view.dense(vectors[i], depth), words).map(({ id }) => Number(id)) : words.map(({ n }) => n),
  );
  for (const word of view.rare(queries.join(' '))) loaded.words.add(word);
  for (const list of ranked) {
    for (const [rank, n] of list.entries()) {
      const { session, position } = view.locate(n);
      const pageRef = session.pageOf[position];
      const page =
        session.kinds[position] === 'layout' && pageRef
          ? view.atlas.at(pageRef[0], pageRef[1])
          : undefined;
      if (!page) continue;
      if (!loaded.found.has(page)) loaded.found.set(page, []);
      const hits = loaded.found.get(page);
      if (!hits.some(hit => hit.session === session && hit.position === position)) {
        hits.push({ session, position, rank });
      }
    }
  }
  const lists = ranked.map(list => list.map(n => () => view.slice(n, loaded)));
  for (const found of view.atlas.named(queries.join('\n'))) {
    lists.push(found.map(page => () => view.page(page, loaded)));
  }
  view.atlas.kinds();
  const told = new Set();
  const companions = ({ page, session }) => {
    if (page) {
      return [
        ...(page.sibling ? [view.kind(page.sibling, loaded)] : []),
        ...(page.site.id ? [view.site(page.site, loaded)] : []),
      ];
    }
    if (!session || told.size >= stories || told.has(session)) return [];
    told.add(session);
    return view.steps(session, loaded);
  };
  let pool = pageAtlas.takeTurns(lists, count, companions);
  if (!pool.length) {
    pool = [...view.atlas.pages]
      .sort((a, b) => b.sessions.size - a.sessions.size)
      .slice(0, count)
      .map(page => view.page(page, loaded));
  }
  requireValue(pool.length, 'No candidates for query');
  spent('dense_and_fusion', since);
  return pool;
}

const itemLimit = 1200;
const cut = '\n(record cut here)\n\n';
const safetyFactor = 0.90;
const templateOverheadTokens = 24;
const perItemOverheadTokens = 4;

function withinTokens(text, maxTokens) {
  if (!text || countBpeTokens(text) <= maxTokens) return text;
  const cutNotice = cut.trimEnd();
  const target = Math.max(1, maxTokens - countBpeTokens(cutNotice) - 1);
  let prefix = clipByTokens(text, target, countBpeTokens);
  const newline = prefix.lastIndexOf('\n');
  if (newline >= Math.floor((prefix.length * 2) / 3)) {
    const aligned = prefix.slice(0, newline);
    if (aligned.trim()) prefix = aligned;
  }
  return prefix.trimEnd() + cutNotice;
}

export function pack(docs, notes, limit) {
  const noteList = notes == null ? [] : Array.isArray(notes) ? notes : [notes];
  let budgetLeft = Math.max(
    0,
    Math.min(Math.floor(limit), Math.floor(limit * safetyFactor)) - templateOverheadTokens,
  );
  for (const note of noteList) {
    const trimmed = note?.trim();
    if (!trimmed) continue;
    const chunks = Math.max(1, Math.ceil((trimmed.length + 2) / itemLimit));
    budgetLeft -= countBpeTokens(trimmed + '\n\n') + chunks * perItemOverheadTokens;
  }
  const adjustedDocs = [];
  for (const doc of docs) {
    if (!doc) continue;
    const normalizedDoc =
      typeof doc === 'object' &&
      doc.kind === 'page record' &&
      doc.complete === true &&
      INDEX_OMISSION_RE.test(doc.text ?? '')
        ? { ...doc, complete: false }
        : doc;
    if (
      typeof normalizedDoc === 'object' &&
      normalizedDoc.kind === 'page record' &&
      normalizedDoc.complete === true
    ) {
      const candidate = pageAtlas.formatAtlasRecord(normalizedDoc).trim() + '\n\n';
      const chunks = Math.max(1, Math.ceil(candidate.length / itemLimit));
      const needed = countBpeTokens(candidate) + chunks * perItemOverheadTokens;
      if (needed > budgetLeft) {
        adjustedDocs.push({ ...normalizedDoc, complete: false });
        budgetLeft = 0;
        continue;
      }
      budgetLeft -= needed;
      adjustedDocs.push(normalizedDoc);
    } else {
      if (typeof normalizedDoc === 'object') {
        const formatted = pageAtlas.formatAtlasRecord(normalizedDoc).trim() + '\n\n';
        const chunks = Math.max(1, Math.ceil(formatted.length / itemLimit));
        budgetLeft -= countBpeTokens(formatted) + chunks * perItemOverheadTokens;
      } else if (typeof normalizedDoc === 'string' && normalizedDoc.trim()) {
        const formatted = normalizedDoc.trim() + '\n\n';
        const chunks = Math.max(1, Math.ceil(formatted.length / itemLimit));
        budgetLeft -= countBpeTokens(formatted) + chunks * perItemOverheadTokens;
      }
      adjustedDocs.push(normalizedDoc);
    }
  }

  const items = pageAtlas.packMemoryItemsByTokens(adjustedDocs, notes, limit, {
    countTokens: countBpeTokens,
    safetyFactor,
    templateOverheadTokens,
    perItemOverheadTokens,
    maxItemChars: itemLimit,
    cutMarker: cut,
  });
  requireValue(items.length, 'No text within the memory budget');
  return items;
}

export async function query(view, config, question, image, budget) {
  requireValue(view.sessions.size && question?.trim(), 'Query needs an inserted session and a question');
  const begun = performance.now();
  budget.outage = false;
  const loaded = new pageAtlas.LoadedAtlasQueryState(
    config.brief ? undefined : { limit: 1000, room: 400 },
  );
  loaded.said = view.atlas.words(question);
  let premise;
  const first = await retrieve(view, loaded, [question], config.candidates, budget, {
    stories: config.brief ? 4 : 0,
    meanwhile: () => {
      const since = performance.now();
      premise = checkPremise(
        [...view.sessions.values()].map(({ session }) => session),
        question,
      );
      spent('premise', since);
    },
  });
  let docs = first;
  let notes = [premise];
  let bare = false;
  if (config.brief) {
    const since = performance.now();
    const { text, cited, others, seen, failed } = await investigate(
      config.brief,
      question,
      image,
      {
        first,
        listing: config.brief.rounds ? view.atlas.list() : '',
        hint: premise,
        search: queries => retrieve(view, loaded, queries, 8 * queries.length, budget),
        pages: ids => ids.flatMap(id => view.record(id, loaded) ?? []),
        record: id => view.record(id, loaded),
        session: (id, from, to) => view.span(id, from, to, loaded),
      },
      budget,
    );
    spent('brief', since);
    if (text) {
      const body = text.replace(/^[\s*_#>-]*Support Analysis[^\n]*\n+/i, '').trim();
      notes = ['## Support Analysis\n' + body];
    }
    bare = !text;
    budget.outage ||= failed;

    const noteTokens = notes
      .filter(Boolean)
      .reduce((sum, note) => sum + countBpeTokens(note) + 8, 0);
    const room = Math.max(
      120,
      Math.floor(config.maxTokens * safetyFactor) - templateOverheadTokens - noteTokens,
    );
    const share = Math.max(80, Math.floor((0.9 * room) / (cited.length || 1)));
    const fitted = cited.map(doc => {
      if (countBpeTokens(doc.text) <= share) return doc;
      if (!doc.page) return { ...doc, text: withinTokens(doc.text, share) };
      const fullBeside = view.beside(doc.page, loaded);
      const beside = withinTokens(fullBeside, Math.max(40, share >> 1));
      const left = Math.max(60, share - countBpeTokens(beside));
      const rendered = view.atlas.recordWithMeta(doc.page, {
        limit: Math.max(40, Math.floor(left * 0.65)),
        room: Math.max(20, Math.floor(left * 0.2)),
        said: loaded.said,
      });
      const shortened = withinTokens(rendered.text, left);
      const combined = shortened + beside;
      const complete =
        rendered.complete &&
        shortened === rendered.text &&
        beside === fullBeside &&
        !INDEX_OMISSION_RE.test(combined);
      return { ...doc, complete, text: combined };
    });
    docs = [...fitted, ...new Set([...others, ...first, ...seen].filter(doc => !cited.includes(doc)))];
  } else {
    const since = performance.now();
    const head = await rerank(question, first.slice(0, config.reranked ?? first.length));
    let pages = 0;
    docs = [...head.map(({ id }) => loaded.get(id)), ...first.slice(head.length)].map(doc => {
      if (!doc.page || pages++) return doc;
      const rendered = view.atlas.recordWithMeta(doc.page, { said: loaded.said });
      const combined = rendered.text + view.beside(doc.page, loaded);
      return {
        ...doc,
        complete: rendered.complete && !INDEX_OMISSION_RE.test(combined),
        text: combined,
      };
    });
    spent('rerank', since);
  }
  const items = pack(docs, notes, config.maxTokens);
  spent('query', begun);
  streak = budget.outage || bare ? streak + 1 : 0;
  if (budget.outage) outages++;
  requireValue(streak < 10, 'Ten queries in a row had no vectors or no brief');
  requireValue(outages < 12, 'Twelve queries lost their vectors or their brief to outages');
  return items;
}
