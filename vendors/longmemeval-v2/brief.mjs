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
- When no record states the answer in words, compare two moments, connect a setting with what it affects, or rule out what a record contradicts. The result is established when the records determine it, not when it is the best guess. Say which part is your inference.
- People name a control by what it does, by its icon, or by the hint it shows. Match it by what it does before you say that it is missing.
- A list, menu, or form that was recorded whole and lacks a thing shows that the thing is not there. In an excerpt, require both boundaries of the relevant section and no omission within it. A finished procedure shows which steps were enough, not which were on offer. A page or step that no record shows proves nothing.
- Check whether a different name, message, or example value changes what the records establish. What the person reports seeing may not have been recorded: neither deny it nor explain it without a record.
- When something does not work, set the steps of a session where it worked beside those of one where it did not. Treat differing steps as possible explanations unless the records establish a cause.

`;

const verdict = `3. Final line, one of these two:
   - "Supported answer: <answer>" only when the cited records establish or strongly support one answer. Give it in the form the question asks for, with exact labels. When a complete page, form, list, or step sequence contradicts what the question rests on, that is the answer: say what that recorded page or list does not have and what it has instead, and do not answer as if it held. When the cited records strongly support one answer but do not show one link, add "(indirect evidence: <that link>)" after it.
   - "Unresolved: <what the records show and what evidence is missing>" in every other case: the page or step is not recorded, an "(excerpt)" leaves out the needed part, or the evidence is weak, conflicting, or fits more than one answer. Never fill a gap with a guess or from general knowledge.`;

const instructions = ({ rounds, words = 220 }) => {
  const text = buildSupportAnalysisInstructions({ rounds: Boolean(rounds), maxWords: words });
  const rules = text.indexOf("Verification rules\n");
  const last = text.indexOf("3. Final line:");
  requireValue(rules > 0 && last > rules, "The instructions of AgentOS are not the ones these rules were written for");
  return text.slice(0, rules) + reading + text.slice(rules, last) + verdict;
};

const reminder =
  'Do not reply only in the target answer format of the question. Write ## Support Analysis: list the observed facts with [record_id] citations and exact verbatim double-quoted labels or values, state any contradiction of what the question takes for granted, and end with "Supported answer: <answer>" only when the cited records establish or strongly support one answer, or with "Unresolved: <what is shown and what is missing>" in every other case.';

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
  return { text, cited: citedIn(text, seen, look), seen, messages };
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
