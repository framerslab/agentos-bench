const normalize = text => text.normalize('NFKC').toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

export function preparePages(pages) {
  return pages.map(({ title, url, names }) => {
    const heading = normalize(title.split('|')[0]);
    const fullTitle = normalize(title);
    // A shared label must still count on each page that shows it.
    const labels = new Map();
    for (const name of names) {
      const key = normalize(name);
      if (key.length >= 2) labels.set(key, name);
    }
    return { title, url, heading, fullTitle, labels };
  });
}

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
    } else if (/^\s*(?:field|button|tab|module|status)\b/i.test(after) ||
        /\b(?:field|button|tab|module|status)\s+(?:named |called |labeled )$/i.test(before)) {
      names.add(name);
    }
  }
  const plain = question.replace(quoted, ' ');
  const suffix = /\b(?:the|The|click|Click|Select|Open) (\p{Lu}[\p{L}\d_-]*(?: [\p{L}\d_-]+){0,4}?) (field|button|tab|module|status|page|screen|view)\b/gu;
  for (const [, name, role] of plain.matchAll(suffix)) {
    if (/\b(?:the|from|which|can|my|your|on|in|is|to|with|for|using|what|where|how|does|click|select|open)\b/i.test(name)) continue;
    if (['page', 'screen', 'view'].includes(role)) pages.add(normalize(name));
    else names.add(name);
  }
  for (const [, name] of plain.matchAll(/\b(?:field|button|tab|module|status) (?:named|called|labeled) ([A-Z][\w-]*(?: [A-Z][\w-]*){0,4})\b/g)) {
    names.add(name);
  }
  return { names, pages };
}

function pairs(text) {
  const grams = new Set();
  for (let i = 1; i < text.length; i++) grams.add(text.slice(i - 1, i + 1));
  return grams;
}

function closest(pages, target) {
  const query = pairs(target);
  const seen = new Set();
  const best = [];
  for (const page of pages) {
    for (const [key, name] of page.labels) {
      if (key.length > 100 || seen.has(key)) continue;
      seen.add(key);
      const grams = pairs(key);
      let shared = 0;
      for (const gram of grams) if (query.has(gram)) shared++;
      const score = 2 * shared / (query.size + grams.size);
      if (best.length === 2 && score <= best[1].score) continue;
      best.push({ score, label: '“' + name + '” on ' + page.title + ' (' + page.url + ')' });
      best.sort((a, b) => b.score - a.score);
      best.length = Math.min(2, best.length);
    }
  }
  return best.map(item => item.label).join(', ');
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
    const alternatives = closest(pages, key);
    if (alternatives) return 'No page in memory shows “' + name + '”. The closest names are ' + alternatives + '.';
  }
}
