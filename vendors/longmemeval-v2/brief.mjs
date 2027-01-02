import { appendFile, readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { request, requireValue } from './api.mjs';
import { pageAtlas } from './runtime.mjs';

const {
  buildSupportAnalysisInstructions,
  isUnresolvedAnalysis,
  extractSupportedAnswer,
  extractCitedRecords,
  verifyCitedQuotes,
  formatAtlasRecord,
} = pageAtlas;

// AgentOS asks for cited ids, exact quotes and an open status where the evidence does not carry an answer. These rules
// say how an answer follows from records that do not state it in words, and when a list is complete.
const reading = `How to read the records
- Compare recorded moments, rule out alternatives, and connect settings with their observed effects. Explain how the cited facts support an inference.
- People may name a control by its function, icon, or hint. Check these before concluding it is missing.
- Infer absence only from a complete record of the relevant list, tab row, form, menu, or procedure, within the recorded state. In an "(excerpt)", both boundaries must be clear and no omission notice may affect it.
- If that complete record contradicts an assumption, say what is absent and what is present instead. If completeness is uncertain, leave absence unresolved.
- Check whether differences in names, messages, or example values matter. Distinguish what someone reports from what the records confirm.
- Compare successful and failed sessions. Treat differing steps as possible explanations unless the records establish a cause.

`;

const verdict = `3. Final line, one of these two:
   - "Supported answer: <answer>" only when the cited records directly establish or strongly support it, alone or together. Use the form requested. If the records establish that an assumption is wrong, that is the answer: explain what they establish instead. Keep the claim within the scope of the evidence.
   - "Unresolved: <what the records show and what evidence is missing>" when the evidence is missing, incomplete, conflicting, or too weak to support an answer. Never guess.`;

const instructions = ({ rounds, words = 220 }) => {
  const text = buildSupportAnalysisInstructions({ rounds: Boolean(rounds), maxWords: words });
  const rules = text.indexOf("Verification rules\n");
  const last = text.indexOf("3. Final line:");
  requireValue(rules > 0 && last > rules, "The instructions of AgentOS are not the ones these rules were written for");
  return text.slice(0, rules) + reading + text.slice(rules, last) + verdict;
};

const reminder =
  'Do not reply only in the target answer format of the question. Write ## Support Analysis: list the observed facts with [record_id] citations and exact verbatim double-quoted labels or values, state any contradiction of what the question takes for granted, and end with "Supported answer: <answer>" when the records establish or strongly support it, or with "Unresolved: <what is shown and what is missing>" when the evidence is insufficient.';

const compare =
  'Several independent analyses of the records appear above. Group those reaching the same substantive verdict, check every claim against the cited records above, and discard any claim that a record contradicts or fails to establish. Do not reply only in the target answer format of the question. Write the final ## Support Analysis with [record_id] citations and exact verbatim double-quoted labels, ending with "Supported answer: <answer>" only when established by the records or "Unresolved: <what is shown and what is missing>" otherwise.';

const gather =
  'Look up what is missing. When all needed records are open, reply with the word ready. The analysis comes after that.';

const list = (description, item, most) => ({
  type: 'array',
  description,
  items: { type: 'string', description: item },
  minItems: 1,
  maxItems: most,
});

const tool = (name, description, properties) => ({
  type: 'function',
  function: {
    name,
    description,
    parameters: {
      type: 'object',
      properties,
      required: Object.keys(properties),
      additionalProperties: false,
    },
  },
});

const tools = [
  tool('open_pages', 'Read the merged records of pages from the page list.', {
    pages: list('Page ids', 'For example P7', 8),
  }),
  tool('search', 'Find records by their words and meaning.', {
    queries: list('One short search for each thing needed', 'Words as the site would show them', 6),
  }),
  tool(
    'open_session',
    'Read what one session recorded from one step to another. A step is the number after the word Step in a record, and not the one in its id.',
    {
      session: { type: 'string', description: 'The part of a record id before the slash' },
      from: { type: 'integer', description: 'First step' },
      to: { type: 'integer', description: 'Last step' },
    },
  ),
];

async function picture(image) {
  if (!image) return [];
  const mime = { '.jpg': 'jpeg', '.jpeg': 'jpeg', '.png': 'png', '.webp': 'webp' }[
    extname(image).toLowerCase()
  ];
  requireValue(mime, 'Unsupported query image format');
  const bytes = await readFile(image);
  requireValue(bytes.length, 'Empty query image');
  return [
    {
      type: 'image_url',
      image_url: { url: 'data:image/' + mime + ';base64,' + bytes.toString('base64') },
    },
  ];
}

export const show = doc => formatAtlasRecord(doc);

function write(docs, seen, room, { above = seen, order } = {}) {
  const parts = [];
  const again = [];
  const unshown = [];
  let left = room * 3.2;
  for (const doc of docs) {
    if (above.has(doc.id)) {
      again.push(doc.id);
      continue;
    }
    const text = show(doc);
    if (text.length > left) {
      unshown.push(doc.id);
      continue;
    }
    seen.set(doc.id, doc);
    parts.push(text);
    left -= text.length;
  }
  const notes = [
    ...(again.length ? ['Already shown above: ' + again.join(', ')] : []),
    ...(unshown.length ? ['Found too, not shown for lack of room: ' + unshown.slice(0, 20).join(', ')] : []),
  ];
  return (order ? order(parts) : parts).concat(notes).join('\n\n') || 'No further record fits or matches.';
}

const texts = (value, most) =>
  [value]
    .flat()
    .filter(item => ['string', 'number'].includes(typeof item))
    .map(item => String(item).trim())
    .filter(Boolean)
    .slice(0, most);

export const missed = error =>
  Boolean(error.outage) || ['TimeoutError', 'AbortError'].includes(error.name);

export const tally = {
  asked: 0,
  refused: 0,
  unfinished: 0,
  weighed: 0,
  unweighed: 0,
  without: 0,
  unverifiedQuotes: 0,
  again: 0,
  settled: 0,
};

function correspond({ model, limit, tier }, budget, trace) {
  return async (messages, effort, extra) => {
    const body = {
      model,
      max_completion_tokens: limit,
      ...(effort ? { reasoning_effort: effort } : {}),
      ...(tier ? { service_tier: tier } : {}),
      messages,
      ...extra,
    };
    try {
      const { message, finish_reason: finish } =
        (await request('chat/completions', body, budget)).choices?.[0] ?? {};
      if (message?.refusal) {
        tally.refused++;
        trace.push({ name: 'refused' });
        return;
      }
      if (finish !== 'length') return message;
      tally.unfinished++;
      trace.push({ name: 'unfinished' });
    } catch (error) {
      const refused = error.status === 400 && !error.param;
      if (!refused && !missed(error)) throw error;
      console.error(refused ? 'Brief request refused:' : 'Brief request failed:', error.message);
      if (refused) tally.refused++;
      trace.push({ name: refused ? 'refused' : 'failed' });
    }
  };
}

const unbox = text =>
  text.replace(/\\(?:boxed|text|textbf|mathrm|mathbf)\{((?:[^{}]|\{[^{}]*\})*)\}/g, '$1');
const textOf = message =>
  unbox(unbox(typeof message?.content === 'string' ? message.content : ''))
    .replace(/\\(?=[ ,;%&$#_])/g, '')
    .trim();

function auditQuotes(rawText, seen, trace, look) {
  if (!rawText) return '';
  // A cited page may have been named in a header or a list only. Without its record every quote of that line is rejected.
  const known = new Map([...seen, ...citedIn(rawText, seen, look).map(doc => [doc.id, doc])]);
  const records = [...known.values()].map(doc => ({ id: doc.id, text: show(doc) }));
  const checked = verifyCitedQuotes(rawText, records, {
    stripUnverified: true,
    unverifiedAnnotation: ' (unverified quote)',
  });
  if (checked.unverifiedQuotes.length) {
    tally.unverifiedQuotes += checked.unverifiedQuotes.length;
    trace.push({
      name: 'unverified_quotes',
      quotes: checked.unverifiedQuotes.map(entry => entry.quote),
    });
  }
  return checked.verifiedText;
}

function citedIn(text, seen, look) {
  return extractCitedRecords(text, seen, id => look.record(id));
}

async function read(settings, question, shown, look, send, trace, order) {
  const { effort, lookEffort = effort, rounds, tokens, lastTokens = tokens } = settings;
  const thinksLater = rounds > 0 && lookEffort !== effort;
  const seen = new Map();
  const opening = rounds ? Math.floor(tokens / 2) : tokens;
  const each = rounds ? Math.floor((tokens - opening) / rounds) : 0;
  const ask = (records, last) => [
    {
      role: 'system',
      content: instructions({ ...settings, rounds: last === gather || !thinksLater ? rounds : 0 }),
    },
    {
      role: 'user',
      content: [
        {
          type: 'text',
          text:
            records +
            (look.hint ? '\n\nAn automatic check of names found: ' + look.hint : '') +
            '\n\nThe question\n' +
            question +
            '\n\n' +
            last,
        },
        ...shown,
      ],
    },
  ];
  let messages = ask(
    (look.listing ? 'Page list (id | title | address | sessions that recorded it)\n' + look.listing + '\n\n' : '') +
      'Records found for the question as it stands\n\n' +
      write(look.first, seen, opening, { order }),
    thinksLater ? gather : reminder,
  );
  const wanted = [];
  let text = '';
  for (let round = 0; round < rounds; round++) {
    const message = await send(messages, lookEffort, { tools, tool_choice: 'auto' });
    const calls = message?.tool_calls ?? [];
    if (!calls.length) {
      if (!thinksLater) text = textOf(message);
      break;
    }
    messages.push({ role: 'assistant', content: message.content ?? null, tool_calls: calls });
    const share = Math.floor(each / calls.length);
    for (const { id, function: { name, arguments: raw } } of calls) {
      let args;
      try {
        args = JSON.parse(raw);
      } catch {
        args = {};
      }
      trace.push({ name, ...args });
      const [queries, pages, [session]] = [
        texts(args?.queries, 6),
        texts(args?.pages, 8),
        texts(args?.session, 1),
      ];
      let result;
      if (name === 'search' && queries.length) result = await look.search(queries);
      else if (name === 'open_pages' && pages.length) result = look.pages(pages);
      else if (name === 'open_session' && session) {
        result = look.session(session, Number(args.from) || 0, Number(args.to) || 0);
      }
      wanted.push(...(result ?? []));
      messages.push({
        role: 'tool',
        tool_call_id: id,
        content: result ? write(result, seen, share) : 'Unknown request. Use the tools as described.',
      });
    }
  }
  if (!text) {
    if (thinksLater) {
      messages = ask(
        'Records, the ones looked up for the question first\n\n' +
          write(new Set([...wanted, ...look.first]), seen, lastTokens, { above: new Set() }),
        reminder,
      );
    } else if (rounds) {
      messages.push({ role: 'user', content: reminder });
    }
    text = textOf(await send(messages, effort));
  }
  text = auditQuotes(text, seen, trace, look);
  const cited = citedIn(text, seen, look);
  const first = { text, cited, seen, messages };
  if (!settings.again || rounds || !text || !isUnresolvedAnalysis(text)) return first;
  try {
    return (await lookAgain(settings, question, first, look, ask, send, trace, order)) ?? first;
  } catch (error) {
    if (!missed(error)) throw error;
    return first;
  }
}

const linesOf = doc => doc.text.split('\n').map(line => line.trim()).filter(Boolean);
const plain = words => words.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
const whole = doc => doc.complete === true || doc.controlsComplete === true;

// An open analysis says what is missing. The records are searched for that, and the shortened pages it cites are read
// with more room. Only records with lines that the first request did not hold count as found, and without any the
// analysis stays open. The same request is then made with the cited records as they were, the found ones and the rest.
// Its answer counts only when it rests on a found record: it quotes a new line of one, or cites a page that is complete
// now and was not before. So a second request never stands for a second draw on the same evidence.
async function lookAgain({ tokens, effort }, question, first, look, ask, send, trace, order) {
  const gap = first.text.slice(first.text.toLowerCase().lastIndexOf('unresolved:') + 11).replace(/\s+/g, ' ').trim();
  const held = new Map([...first.seen.values()].map(doc => [doc.id, doc]));
  const old = new Set([...held.values()].flatMap(linesOf));
  const candidates = [...look.whole(first.cited.map(({ id }) => id)), ...(await look.search([gap.slice(-600) || question]))];
  const found = new Map();
  for (const doc of candidates) {
    const fresh = linesOf(doc).filter(line => !old.has(line));
    const nowWhole = Boolean(doc.page) && whole(doc) && !(held.has(doc.id) && whole(held.get(doc.id)));
    if ((fresh.length || nowWhole) && !found.has(doc.id)) found.set(doc.id, { doc, fresh: plain(fresh.join('\n')), nowWhole });
  }
  trace.push({ name: 'again', gap, found: [...found.keys()] });
  if (!found.size) return undefined;
  const records = new Map();
  const add = doc => records.has(doc.id) || records.set(doc.id, doc);
  for (const doc of first.cited) add(found.get(doc.id)?.doc ?? doc);
  for (const { doc } of found.values()) add(doc);
  for (const doc of look.first) add(doc);
  const known = new Map();
  const shown = write(records.values(), known, tokens, { above: new Set(), order });
  // What the first analysis cited has to be in front of the second one too.
  if (first.cited.some(({ id }) => !known.has(id))) return undefined;
  tally.again++;
  const messages = ask('Records found for the question as it stands\n\n' + shown, reminder);
  const text = auditQuotes(textOf(await send(messages, effort)), known, trace, look);
  if (!text || isUnresolvedAnalysis(text)) return undefined;
  const cited = citedIn(text, known, look);
  const quotes = [...text.matchAll(/["“]([^"“”\n]{3,})["”]/g)].map(([, words]) => plain(words));
  const rests = cited.some(({ id }) => {
    const hit = found.get(id);
    return hit && (hit.nowWhole || quotes.some(words => hit.fresh.includes(words)));
  });
  trace.push({ name: 'again_rests_on_found', rests });
  if (!rests) return undefined;
  tally.settled++;
  return { text, cited, seen: known, messages };
}

const orders = [
  undefined,
  records => [...records].reverse(),
  records => [...records.slice(records.length >> 1), ...records.slice(0, records.length >> 1)],
];

function gist(text) {
  const verdict = extractSupportedAnswer(text, false).replace(/\(([A-Z])\)/g, '$1').trim();
  const [found, letters] =
    verdict.match(
      /^\W*(?:[Oo]ptions? |[Cc]hoices? )?([A-Z](?:(?:\s*[,/&]\s*(?:and )?|\s+and\s+)[A-Z])*)(?=\s*(?:[^\w\s]|$))/,
    ) ?? [];
  if (letters && !/\b(?:or|and|nor)\s+[A-Z]\b/.test(verdict.slice(found.length))) {
    return [...new Set(letters.match(/[A-Z]/g))].sort().join(' ');
  }
  const [, claim] = verdict.match(/^\W*(true|false)\b/i) ?? [];
  if (claim && !/\b(?:or|nor)\b/i.test(verdict)) return claim.toLowerCase();
  return (
    verdict.toLowerCase().match(/(?<![\p{L}\p{N}])-?\d+(?:[.,]\d+)*(?!\p{L})|[\p{L}\p{N}]+/gu) ?? []
  ).join(' ');
}

export async function investigate(settings, question, image, look, budget) {
  const { effort, readings = 1 } = settings;
  const trace = [];
  const send = correspond(settings, budget, trace);
  const shown = await picture(image);
  tally.asked++;
  const all = await Promise.all(
    Array.from({ length: readings }, (_, i) =>
      read(settings, question, shown, look, send, trace, orders[i % orders.length]),
    ),
  );
  const seen = new Map(all.flatMap(reading => [...reading.seen]));
  const briefs = all.filter(({ text }) => text);
  const firm = briefs.filter(({ text }) => !isUnresolvedAnalysis(text));
  const shared = firm.find(
    one => firm.filter(other => gist(one.text) === gist(other.text)).length > readings / 2,
  );
  let { text, cited } = shared ?? { text: '', cited: [] };
  const others = briefs.flatMap(brief => brief.cited);
  if (!shared && briefs.length === 1) {
    [{ text, cited }] = briefs;
  } else if (!shared && briefs.length) {
    const compareSeen = new Map(seen);
    const messages = [
      { role: 'system', content: instructions({ ...settings, rounds: 0 }) },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text:
              'Records that the briefs below cite\n\n' +
              write(new Set(others), compareSeen, 16000, { above: new Set() }) +
              briefs.map((brief, i) => '\n\nBrief ' + (i + 1) + '\n' + brief.text).join('') +
              '\n\nThe question\n' +
              question +
              '\n\n' +
              compare,
          },
          ...shown,
        ],
      },
    ];
    trace.push({
      name: 'weigh',
      between: briefs.map(brief => extractSupportedAnswer(brief.text, false) || 'unresolved'),
    });
    tally.weighed++;
    text = auditQuotes(textOf(await send(messages, effort)), compareSeen, trace, look);
    cited = citedIn(text, compareSeen, look);
    if (!text) {
      tally.unweighed++;
      ({ text, cited } = firm[0] ?? briefs[0]);
    }
  }
  if (!text) tally.without++;
  if (process.env.LME_TRACE_FILE) {
    appendFile(
      process.env.LME_TRACE_FILE,
      JSON.stringify({
        question,
        trace,
        brief: text,
        cited: cited.map(({ id }) => id),
        read: [...seen.keys()],
      }) + '\n',
    ).catch(error => console.error('Trace not written:', error.message));
  }
  return {
    text,
    cited,
    others,
    seen: [...seen.values()],
    failed: !text && trace.some(({ name }) => name === 'failed'),
  };
}
