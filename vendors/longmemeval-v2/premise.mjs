const normalize = text => text.normalize('NFKC').toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

export function preparePages(records) {
  const distinct = new Map();
  const byPair = new Map();
  const pages = records.map(({ title, url, names }) => {
    const heading = normalize(title.split('|')[0]);
    const fullTitle = normalize(title);
    // A shared label must still count on each page that shows it.
    const labels = new Set();
    for (const name of names) {
      const key = normalize(name);
      if (key.length < 2) continue;
      labels.add(key);
      if (key.length > 100 || distinct.has(key)) continue;
      // Index each label once so a query visits only names that share a pair.
      const grams = pairs(key);
      const entry = { key, name, title, url, size: grams.size, order: distinct.size };
      distinct.set(key, entry);
      for (const gram of grams) {
        if (!byPair.has(gram)) byPair.set(gram, []);
        byPair.get(gram).push(entry);
      }
    }
    return { title, url, heading, fullTitle, labels };
  });
  const first = distinct.values();
  return { pages, byPair, fallback: [first.next().value, first.next().value].filter(Boolean) };
}

// The words a question uses for a control it names.
const controls = 'field|button|tab|module|status|link|option|menu|checkbox|column|dropdown';
const named = {
  after: new RegExp('^\\s*(?:' + controls + ')\\b', 'i'),
  before: new RegExp('\\b(?:' + controls + ')\\s+(?:named |called |labeled )$', 'i'),
  called: new RegExp('\\b(?:' + controls + ') (?:named|called|labeled) ([A-Z][\\w-]*(?: [A-Z][\\w-]*){0,4})\\b', 'g'),
};

function candidates(question) {
  const names = new Set();
  const pages = new Set();
  // Fragments, choices and examples do not assert the presence of a control.
  if (/\b(?:substring\w*|contain(?:s|ing)?|(?:start|begin|end)(?:s|ing)? with|prefix|suffix|such as|for example|e\.g|example|hypothetical|suppose|imagine)\b/i.test(question)
      || /^\s*(?:\([A-Z]\)|[A-Z][.)])\s+/im.test(question)) return { names, pages };

  const quoted = /["“\x60]([^"”\x60\n]{2,80})["”\x60]|(?<!\w)['‘]([^'’\n]{2,80})['’](?!\w)/gu;
  for (const hit of question.matchAll(quoted)) {
    const name = hit[1] ?? hit[2];
    const after = question.slice(hit.index + hit[0].length);
    const before = question.slice(0, hit.index);
    if (/^\s*(?:page|screen|view)\b/i.test(after) || /\b(?:page|screen|view) (?:named )?$/i.test(before)) {
      pages.add(normalize(name));
    } else if (named.after.test(after) ||
        named.before.test(before)) {
      names.add(name);
    }
  }
  const plain = question.replace(quoted, ' ');
  const suffix = new RegExp('\\b(?:the|The|click|Click|Select|Open) (\\p{Lu}[\\p{L}\\d_-]*(?: [\\p{L}\\d_-]+){0,4}?) (' + controls + '|page|screen|view)\\b', 'gu');
  for (const [, name, role] of plain.matchAll(suffix)) {
    if (/\b(?:the|from|which|can|my|your|on|in|is|to|with|for|using|what|where|how|does|click|select|open)\b/i.test(name)) continue;
    if (['page', 'screen', 'view'].includes(role)) pages.add(normalize(name));
    else names.add(name);
  }
  for (const [, name] of plain.matchAll(named.called)) {
    names.add(name);
  }
  return { names, pages };
}

function pairs(text) {
  const grams = new Set();
  for (let i = 1; i < text.length; i++) grams.add(text.slice(i - 1, i + 1));
  return grams;
}

function closest(sessions, target) {
  const query = pairs(target);
  const best = [];
  for (const [session, { byPair, fallback }] of sessions.entries()) {
    const counts = new Map(fallback.map(entry => [entry, 0]));
    for (const gram of query) {
      for (const entry of byPair.get(gram) ?? []) counts.set(entry, (counts.get(entry) ?? 0) + 1);
    }
    for (const [entry, shared] of counts) {
      const score = 2 * shared / (query.size + entry.size);
      if (best.length === 2 && score < best[1].score) continue;
      if (best.some(hit => hit.entry.key === entry.key)) continue;
      best.push({ score, session, entry });
      best.sort((a, b) => b.score - a.score || a.session - b.session || a.entry.order - b.entry.order);
      best.length = Math.min(2, best.length);
    }
  }
  return best.map(({ entry }) => '“' + entry.name + '” on ' + entry.title + ' (' + entry.url + ')').join(', ');
}

export function checkPremise(sessions, question) {
  const { names, pages: targets } = candidates(question);
  if (!names.size || targets.size > 1) return;
  const pages = sessions.flatMap(session => session.pages);
  const local = pages.filter(page => targets.has(page.heading) || targets.has(page.fullTitle));
  if (targets.size && !local.length) return;
  for (const name of names) {
    const key = normalize(name);
    if (key.length < 3 || !/\p{L}/u.test(key)) continue;
    const contains = page => page.labels.has(key);
    if (local.some(contains)) continue;
    const found = pages.find(contains);
    if (found && !local.length) continue;
    if (found) {
      return local[0].title + ' does not show “' + name + '” in memory. It appears on ' +
        found.title + ' (' + found.url + ').';
    }
    const alternatives = closest(sessions, key);
    if (alternatives) return 'No page in memory shows “' + name + '”. The closest names are ' + alternatives + '.';
  }
}
