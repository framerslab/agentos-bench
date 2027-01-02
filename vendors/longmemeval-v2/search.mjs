import { setImmediate as turn } from 'node:timers/promises';
import { dimensions, embed, fake, requireValue } from './api.mjs';
import { clipByTokens, countBpeTokens } from './atlas.mjs';
import { investigate, missed, tally } from './brief.mjs';
import { checkPremise } from './premise.mjs';
import { BM25Index, loadReranking, pageAtlas } from './runtime.mjs';

export { BM25Index };

let encoder;
let noRerankerWarned = false;
export async function warm() {
  if (fake || encoder) return;
  try {
    const { LocalCrossEncoderReranker } = await loadReranking();
    const candidate = new LocalCrossEncoderReranker({
      providerId: 'local',
      maxSequenceLength: 256,
      batchSize: 12,
      intraOpNumThreads: 3,
    });
    await candidate.initialize();
    encoder = candidate;
  } catch (error) {
    if (process.env.LME_ALLOW_NO_RERANKER !== '1') throw error;
    if (!noRerankerWarned) {
      noRerankerWarned = true;
      console.error(
        'Local cross-encoder skipped via LME_ALLOW_NO_RERANKER=1; using hybrid RRF order:',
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
  const session = pageAtlas.preparePackedSession(artifact, {
    dimensions,
    countTokens: countBpeTokens,
  });
  // slices.mjs caps the lines of a page and not its names. AgentOS takes a capped page for one with missing names, and
  // then reports no missing control in the whole memory. Past the cap only a label made of several parts can be missing.
  for (const page of session.pages) page.complete = true;
  return session;
}

const TABLE_ROW_OMISSION_RE = /\(\d+ more rows\)/;
const NON_TABLE_ROW_OMISSION_RE =
  /\(\d+ more (?:changed|appeared|disappeared)\)|\(\d+ (?:lines|repeats of these lines|more groups) left out(?: here)?\)|(?:; and )?\d+ (?:more|controls), left out here|\|\s*and \d+ more\b|not complete\)/;
// Buttons, fields, tabs and menu items of a row that is left out are kept as lines of their own. Its links are not.
export const PAGE_RECORD_CONTROLS_COMPLETE_KIND =
  'page record (table rows left out, and links in them; all other controls shown)';

function isPageRecordDoc(doc) {
  return (
    typeof doc === 'object' &&
    doc !== null &&
    (doc.kind === 'page record' || doc.kind === PAGE_RECORD_CONTROLS_COMPLETE_KIND)
  );
}

// A long table alone leaves `controlsComplete` true and `complete` false in the record AgentOS returns.
function applyPageRecordCompleteness(doc, { complete, controlsComplete } = doc) {
  const text = doc.text ?? '';
  const rowsOmitted = TABLE_ROW_OMISSION_RE.test(text);
  const allControls =
    controlsComplete ?? complete ?? doc.kind === PAGE_RECORD_CONTROLS_COMPLETE_KIND;
  if (!allControls || NON_TABLE_ROW_OMISSION_RE.test(text) || (complete !== true && !rowsOmitted)) {
    doc.kind = 'page record';
    doc.complete = false;
    doc.controlsComplete = false;
  } else if (rowsOmitted) {
    doc.kind = PAGE_RECORD_CONTROLS_COMPLETE_KIND;
    doc.complete = undefined;
    doc.controlsComplete = true;
  } else {
    doc.kind = 'page record';
    doc.complete = true;
    doc.controlsComplete = true;
  }
  return doc;
}

export class View extends pageAtlas.PackedHybridView {
  constructor(options = {}) {
    super({ countTokens: countBpeTokens, ...options });
  }

  page(page, loaded) {
    const doc = super.page(page, loaded);
    return applyPageRecordCompleteness(doc);
  }

  notes(id, loaded = new pageAtlas.LoadedAtlasQueryState()) {
    for (const { session } of this.sessions.values()) {
      if (session.id === id) {
        return session.kinds.flatMap((kind, position) =>
          kind === 'notes' ? [this.moment(session, position, loaded)] : [],
        );
      }
    }
    return [];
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
  for (const list of ranked) {
    const noteSlices = list.filter(n => {
      const { session, position } = view.locate(n);
      return session.kinds[position] === 'notes';
    });
    if (noteSlices.length) {
      lists.push(noteSlices.map(n => () => view.slice(n, loaded)));
    }
  }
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
    return [...view.notes(session, loaded), ...view.steps(session, loaded)];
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

export function pack(docs, notes, limit, options = {}) {
  const countTokens = options.countTokens ?? countBpeTokens;
  const noteList = notes == null ? [] : Array.isArray(notes) ? notes : [notes];
  let budgetLeft = Math.max(
    0,
    Math.min(Math.floor(limit), Math.floor(limit * safetyFactor)) - templateOverheadTokens,
  );
  for (const note of noteList) {
    const trimmed = note?.trim();
    if (!trimmed) continue;
    if (budgetLeft <= 0) break;
    const chunks = Math.max(1, Math.ceil((trimmed.length + 2) / itemLimit));
    budgetLeft -= countTokens(trimmed + '\n\n') + chunks * perItemOverheadTokens;
  }
  const adjustedDocs = [];
  for (const doc of docs) {
    if (!doc) continue;
    const normalizedDoc = isPageRecordDoc(doc) ? applyPageRecordCompleteness({ ...doc }) : doc;
    const claimsCompleteness =
      typeof normalizedDoc === 'object' &&
      (normalizedDoc.kind === PAGE_RECORD_CONTROLS_COMPLETE_KIND ||
        (normalizedDoc.kind === 'page record' && normalizedDoc.complete === true));
    if (budgetLeft <= 0) {
      adjustedDocs.push(
        claimsCompleteness
          ? { ...normalizedDoc, kind: 'page record', complete: false, controlsComplete: false }
          : normalizedDoc,
      );
      continue;
    }
    if (claimsCompleteness) {
      const candidate = pageAtlas.formatAtlasRecord(normalizedDoc).trim() + '\n\n';
      const chunks = Math.max(1, Math.ceil(candidate.length / itemLimit));
      const needed = countTokens(candidate) + chunks * perItemOverheadTokens;
      if (needed > budgetLeft) {
        adjustedDocs.push({
          ...normalizedDoc,
          kind: 'page record',
          complete: false,
          controlsComplete: false,
        });
        budgetLeft = 0;
        continue;
      }
      budgetLeft -= needed;
      adjustedDocs.push(normalizedDoc);
    } else {
      if (typeof normalizedDoc === 'object') {
        const formatted = pageAtlas.formatAtlasRecord(normalizedDoc).trim() + '\n\n';
        const chunks = Math.max(1, Math.ceil(formatted.length / itemLimit));
        budgetLeft -= countTokens(formatted) + chunks * perItemOverheadTokens;
      } else if (typeof normalizedDoc === 'string' && normalizedDoc.trim()) {
        const formatted = normalizedDoc.trim() + '\n\n';
        const chunks = Math.max(1, Math.ceil(formatted.length / itemLimit));
        budgetLeft -= countTokens(formatted) + chunks * perItemOverheadTokens;
      }
      adjustedDocs.push(normalizedDoc);
    }
  }

  const items = pageAtlas.packMemoryItemsByTokens(adjustedDocs, notes, limit, {
    countTokens,
    safetyFactor,
    templateOverheadTokens,
    perItemOverheadTokens,
    maxItemChars: itemLimit,
    cutMarker: cut,
  });
  for (let i = 0; i < items.length; i += 1) {
    const headerMatch = items[i].value.match(
      /^(\[[^\]]+\] )page record \(table rows left out, and links in them; all other controls shown\)/,
    );
    if (!headerMatch) continue;
    let wasCut = items[i].value.includes(cut.trim());
    for (let j = i + 1; j < items.length && !wasCut; j += 1) {
      if (/^\[[^\]]+\] /.test(items[j].value)) break;
      if (items[j].value.includes(cut.trim())) wasCut = true;
    }
    if (wasCut) {
      items[i] = {
        ...items[i],
        value: items[i].value.replace(
          /^(\[[^\]]+\] )page record \(table rows left out, and links in them; all other controls shown\)/,
          '$1page record (excerpt)',
        ),
      };
    }
  }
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
    const briefSettings =
      Boolean(image) && config.brief.rounds === 0 && (config.brief.readings ?? 1) === 1
        ? { ...config.brief, rounds: 1, lookEffort: config.brief.lookEffort ?? 'none' }
        : config.brief;
    const since = performance.now();
    const { text, cited, others, seen, failed } = await investigate(
      briefSettings,
      question,
      image,
      {
        first,
        listing: briefSettings.rounds ? view.atlas.list() : '',
        hint: premise,
        search: queries => retrieve(view, loaded, queries, 8 * queries.length, budget),
        pages: ids => ids.flatMap(id => view.record(id, loaded) ?? []),
        record: id => view.record(id, loaded),
        // The pages among these records that were shortened, with room for all of their lines.
        whole: ids => ids.flatMap(id => {
          const doc = view.record(id, loaded);
          if (!doc?.page || doc.complete === true) return [];
          const rendered = view.atlas.recordWithMeta(doc.page, { limit: 12000, room: 5000, said: loaded.said });
          return [applyPageRecordCompleteness({ ...doc, text: rendered.text + view.beside(doc.page, loaded) }, rendered)];
        }).slice(0, 4),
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
      const whole = shortened === rendered.text && beside === fullBeside;
      return applyPageRecordCompleteness(
        { ...doc, text: combined },
        whole ? rendered : { complete: false, controlsComplete: false },
      );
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
      return applyPageRecordCompleteness({ ...doc, text: combined }, rendered);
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
