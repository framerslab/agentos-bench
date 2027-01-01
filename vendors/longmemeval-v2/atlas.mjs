// Many sessions record the same page. Each stored copy is a different moment of it: another list
// open, another filter set. Searching the copies fills the evidence with one page and crowds out
// the others a question needs. The atlas keeps one record for each page, merged from every session
// in the view, so the record can also say what was never seen there.
import { encode } from 'gpt-tokenizer';
import { controlOf, identity, stateIn, unnumbered } from './outline.mjs';
import { clip, shorter } from './slices.mjs';

const mostListed = 240;
// The number of a record, as a word of a title: inc0010123, 000000148. A member can be called skipper136.
const numbered = /\d{5}|^[a-z]{2,4}\d{4,}$/;
// What stands between the parts of a title.
const between = / [|/·-] /;
// A word without its plural, so that "the berth page" finds Berths.
const singular = word => word.length > 3 ? word.replace(/(?<=[^s])s$/, '') : word;

// Words that say what sort of thing a page is, and not which one.
const sort = /^(?:form|page|table|grid|list|listing|view|screen|dialog|record|section|detail|website|site|portal|new|same|other|another|specific|regular|generic|following|own)$/;
const entry = /^(?:textbox|searchbox|textarea|combobox|listbox|spinbutton|checkbox|radio|switch) /;

// The same system can answer under several host names of one domain. A path of four parts or more is
// then one page, while two shops can both have /orders/list.
export const place = kind => kind?.replace(/^(?:[^./:]+\.)+(?=[^./:]+\.[a-z]+\/[^/]+\/[^/]+\/[^/]+\/)/, '');

// The pages a question names, one by one: "the Berths, Crews and Permits grids", "the forms
// (permit/invoice)", "the new berth form", a quoted name, a Capitalised Name. Offered choices and the
// sentence on how to write the answer name no page to look up.
function namesIn(question) {
  const text = question.split(/\n\s*(?:action space|\(?[A-H][.)]\s)/i)[0].replace(/[^.?!\n]*\\boxed[^.?!\n]*[.?!]?/g, ' ');
  const names = [];
  const members = (phrase, kind, last) => {
    const parts = phrase.split(/[,/]|\b(?:and|or|vs|versus|with|to)\b|&/i).map(part => part.trim()).filter(Boolean);
    for (const part of parts.slice(-last)) names.push({ text: part.split(/\s+/).slice(-4).join(' '), kind, listed: parts.length > 1 });
  };
  for (const [, before, noun, inside] of text.matchAll(/([^.?!\n(]{2,90}?)\b(forms?|pages?|tables?|grids?|lists?|views?|screens?|reports?|logs?|editors?|dialogs?|dashboards?)\b(?:\s*\(([^)\n]{3,120})\))?/gi)) {
    members(before, noun, 5);
    // "the Crews, Berths and Lists grids": a capital letter makes a name of the last word too.
    if (/^\p{Lu}/u.test(noun) && before.trim()) names.push({ text: noun, listed: true });
    if (inside) members(inside, noun, 9);
  }
  // A capitalised name can also be a control, so it has to fit a page closely.
  for (const [name] of text.matchAll(/(?<=[\p{Ll},"“`]\s?)\p{Lu}[\p{L}\d]+(?:\s+\p{Lu}[\p{L}\d]+)*/gu)) names.push({ text: name, least: 0.6 });
  return names;
}

// A slice starts with its step, the title of its page and the address.
export const titleOf = text => text.match(/^Step \S+ · (.*?) \((?:\w+:|\(unknown)/)?.[1];

// The outlines a session stored. The parts of one are slices of the same step.
export function outlinesOf(docs) {
  const found = new Map();
  for (const [position, { kind, step, page: of, text }] of docs.entries()) {
    if (kind !== 'layout') continue;
    const page = place(of);
    const key = step + ' ' + page;
    if (!found.has(key)) found.set(key, { kind: page, title: titleOf(text) ?? '', step, positions: [], lines: [], keys: new Set() });
    const outline = found.get(key);
    outline.positions.push(position);
    // Done once for each session and outside the timed query. Each part repeats the step, the
    // address and a caption, which the record of the page has of its own.
    for (const line of text.slice(text.indexOf('top to bottom:\n') + 15).split('\n')) {
      outline.lines.push({ line, key: identity(line), size: encode(line).length + 1 });
      outline.keys.add(identity(line));
    }
  }
  return [...found.values()];
}

const siteOf = kind => kind.split('/')[0];

// What several pages show as one control, without a number or a state that only some of them show.
function inCommon(lines) {
  const different = [...new Set(lines)];
  if (different.length === 1) return different[0];
  const names = new Set(different.map(controlOf));
  const [state, ...others] = new Set(different.map(stateIn));
  const name = names.size === 1 ? [...names][0] : unnumbered(different[0]);
  const note = others.length ? ' (not in the same state on all)' : state ? ' (' + state + ' on all)' : '';
  // A long list of options is cut at its end, so the state stands before it.
  const options = name.search(/ has \d+ options?: /);
  return options < 0 ? name + note : name.slice(0, options) + note + name.slice(options);
}

// A long page in fewer lines. The buttons under each of fifty posts are written three times, and what
// is still too long loses its middle, because a sidebar stands at the end.
function shorten(lines, limit) {
  const times = new Map();
  const kept = lines.filter(({ line }) => {
    times.set(line, (times.get(line) ?? 0) + 1);
    return times.get(line) <= 3 || line.startsWith('row: ');
  });
  const note = kept.length < lines.length ? ['(' + (lines.length - kept.length) + ' repeats of these lines left out)'] : [];
  const take = (from, step, room) => {
    let count = 0;
    for (let i = from; i >= 0 && i < kept.length && room >= kept[i].size; i += step, count++) room -= kept[i].size;
    return count;
  };
  const whole = kept.reduce((sum, { size }) => sum + size, 0) <= limit;
  // At least one line, even when the first is longer than all the room.
  const head = whole ? kept.length : Math.max(1, take(0, 1, limit * 0.65));
  const tail = Math.min(kept.length - head, take(kept.length - 1, -1, limit * 0.35));
  const parts = [kept.slice(0, head), kept.slice(kept.length - tail)];
  const [first, last] = parts.map(part => part.map(({ line, size }) => size > limit ? shorter(line, limit) : line));
  return {
    text: [...first, ...(whole ? [] : ['(' + (kept.length - head - tail) + ' lines left out here)']), ...last, ...note].join('\n'),
    keys: parts.flat().map(({ key }) => key),
  };
}

// Which fields of a form have to be filled, so that nobody has to count them in a long outline.
function demands(lines) {
  const names = { required: [], icon: [], fixed: [] };
  let fields = 0;
  for (const line of lines) {
    const [, name, label, rest] = line.match(/^(?:textbox|searchbox|textarea|combobox|listbox|spinbutton) "([^"]*)"(?: labelled "([^"]*)")?(.*)$/) ?? [];
    if (!name || /^search/i.test(name)) continue;
    fields++;
    if (/[(,] ?required[,)]/.test(rest) || /\*\s*$/.test(label ?? '')) names.required.push(label ?? name);
    else if (/marked with an icon/.test(rest)) names.icon.push(name);
    if (/[(,] ?(?:read only|disabled)[,)]/.test(rest)) names.fixed.push(name);
  }
  if (fields < 3) return '';
  const list = (all, most = 24) => all.slice(0, most).join(', ') + (all.length > most ? ' …' : '');
  // A star or an icon before the name is how most forms mark a field that has to be filled.
  const count = names => names.length + ' (' + list(names) + ')';
  return '\nFields in the outline: ' + fields + '. Required: ' +
    (names.required.length ? count(names.required) + (names.icon.length ? ', and by the icon before the name ' + count(names.icon) : '') :
      names.icon.length ? count(names.icon) + ', by the icon before the name' : 'none marked so') +
    (names.fixed.length ? '. Read only or disabled: ' + count(names.fixed) : '') + '.';
}

export class Atlas {
  // By address, and by address and title. Which of the two is a page is settled when it is asked for.
  addresses = new Map();
  // On how many addresses each part of a title or an address stands, and each title as a whole.
  common = new Map();
  whole = new Map();

  constructor(tokenize) {
    this.words = text => new Set(tokenize(text).map(singular));
  }

  // Called for each inserted session, outside the timed query.
  insert(session) {
    this.settled = undefined;
    for (const entry of session.recorded) {
      if (!this.addresses.has(entry.kind)) this.addresses.set(entry.kind, { whole: this.blank(entry), titled: new Map() });
      const address = this.addresses.get(entry.kind);
      const name = this.nameOf(entry.title);
      if (!address.titled.has(name)) {
        address.titled.set(name, this.blank(entry));
        this.whole.set(name, (this.whole.get(name) ?? 0) + 1);
      }
      this.merge(address.whole, entry, session, this.common);
      this.merge(address.titled.get(name), entry, session);
    }
    for (const outline of session.outlines) {
      const address = this.addresses.get(outline.kind);
      for (const page of address ? [address.whole, address.titled.get(this.nameOf(outline.title))] : []) page?.outlines.push({ session, ...outline });
    }
  }

  blank({ kind, url }) {
    return { kind, url, titles: new Map(), parts: new Map(), sessions: new Set(), records: 0, lines: new Map(), outlines: [] };
  }

  merge(page, { kind, title, lines, beyond = 0 }, session, common) {
    page.beyond = Math.max(page.beyond ?? 0, beyond);
    if (!page.titles.has(title)) {
      const address = kind.split(/[/?]/).slice(1).filter(Boolean);
      for (const part of [...title.split(between), ...(address.length ? address.slice(-2) : ['home'])]) {
        const key = this.nameOf(part);
        if (!key) continue;
        if (!page.parts.has(key)) {
          page.parts.set(key, { words: new Set(key.split(' ')), titles: 0 });
          common?.set(key, (common.get(key) ?? 0) + 1);
        }
        page.parts.get(key).titles++;
      }
    }
    page.titles.set(title, (page.titles.get(title) ?? 0) + 1);
    page.sessions.add(session.id);
    page.records++;
    for (const [line, after, key] of lines) {
      const seen = page.lines.get(key);
      if (!seen) page.lines.set(key, { line, after, last: session.id, sessions: 1, states: new Set([stateIn(line)]) });
      else {
        seen.states.add(stateIn(line));
        if (seen.last !== session.id) seen.sessions++;
        seen.last = session.id;
        // Once it was there on arrival, no action is needed to see it, and that is how it looks.
        if (!after && seen.after) Object.assign(seen, { after: null, line });
      }
    }
  }

  // One address can hold many records of one form, such as every incident, or many pages, such as
  // every item of a catalogue. The titles tell: records share the name of their form.
  get pages() {
    if (this.settled) return this.settled;
    this.settled = [];
    for (const address of this.addresses.values()) {
      const { whole, titled } = address;
      const own = [...titled.values()].map(({ titles }) => new Set([...titles.keys()].flatMap(title => this.telling(title)).flatMap(part => part.split(' ')))).filter(words => words.size);
      const times = new Map();
      for (const words of own) for (const word of words) times.set(word, (times.get(word) ?? 0) + 1);
      address.split = own.length > 1 && Math.max(...times.values()) < 0.8 * own.length;
      this.settled.push(...(address.split ? titled.values() : [whole]));
    }
    // What nearly every page of a site shows is its frame: the header, the menu, the footer. It is kept once.
    const sites = new Map();
    for (const [i, page] of this.settled.entries()) {
      page.id = 'P' + (i + 1);
      const name = siteOf(page.kind);
      if (!sites.has(name)) sites.set(name, { name, pages: [], times: new Map() });
      page.site = sites.get(name);
      page.site.pages.push(page);
      for (const [key, { after }] of page.lines) if (!after) page.site.times.set(key, (page.site.times.get(key) ?? 0) + 1);
    }
    this.sites = [];
    for (const site of sites.values()) {
      // A sidebar that most pages have is still part of each page. The header stands on nearly all.
      site.frame = new Set(site.pages.length < 12 ? [] : [...site.times].flatMap(([key, times]) => times > 0.85 * site.pages.length && !key.includes('(no name)') ? [key] : []));
      if (site.frame.size) this.sites.push(Object.assign(site, { id: 'S' + (this.sites.length + 1) }));
    }
    for (const page of this.settled) {
      const shows = [...page.site.frame].filter(key => page.lines.has(key) && !page.lines.get(key).after).length;
      page.framed = shows > 0.6 * page.site.frame.size;
    }
    return this.settled;
  }

  // Left out of a page's record, because the site's record has it. A page that shows little of the
  // header, such as a checkout, keeps what it shows.
  inFrame(page, key) {
    return page.framed && page.site.frame.has(key);
  }

  findSite(id) {
    return this.pages && this.sites.find(site => site.id === id);
  }

  // What of its site's header a page did not show.
  lacking({ site, lines }) {
    const missing = [...site.frame].filter(key => !lines.has(key) || lines.get(key).after);
    return missing.length ? ', of which it lacks ' + missing.slice(0, 6).join(' and ') + (missing.length > 6 ? ' and ' + (missing.length - 6) + ' more' : '') : '';
  }

  siteRecord({ id, name, pages, frame }) {
    // In the order of the page that shows most of it.
    const has = page => [...frame].filter(key => page.lines.has(key)).length;
    const fullest = pages.reduce((best, page) => has(page) > has(best) ? page : best);
    const order = [...fullest.lines.keys()].filter(key => frame.has(key));
    const keys = [...order, ...[...frame].filter(key => !order.includes(key))];
    const lineOf = key => inCommon(pages.flatMap(page => page.lines.has(key) && !page.lines.get(key).after ? [page.lines.get(key).line] : []));
    return 'Site ' + id + ' · ' + name + ', ' + pages.length + ' recorded pages\nNearly all of them show this header, menu and footer. The page records leave it out.\n' +
      keys.map(key => shorter(lineOf(key), 120)).join('\n');
  }

  // The page a slice was recorded on.
  at(kind, title) {
    const address = this.pages && this.addresses.get(kind);
    return address?.split ? address.titled.get(this.nameOf(title)) : address?.whole;
  }

  find(id) {
    return this.pages.find(page => page.id === id);
  }

  findKind(id) {
    return this.kinds().find(kind => kind.id === id);
  }

  // A part of a title that many pages share is the name of the site, or of a page still loading.
  sitewide(key) {
    return this.common.get(key) > Math.max(4, 0.2 * this.addresses.size);
  }

  // The parts of a title that tell its page from others. A title that several addresses share, like
  // the one a site shows while it loads, tells nothing.
  telling(title) {
    return this.whole.get(this.nameOf(title)) > 4 ? [] : title.split(between).map(part => this.nameOf(part)).filter(part => part && !this.sitewide(part));
  }

  // How many fields a page has on arrival. A list shows its filter and search boxes later or not at
  // all, so the form behind it has several times as many.
  fields({ lines }) {
    let count = 0;
    for (const { line, after } of lines.values()) if (!after && /^(?:textbox|searchbox|textarea|combobox) "(?!search)/i.test(line)) count++;
    return count;
  }

  // A title without the number of its record. A short number stays, as in the name of a model. Nothing
  // else tells two pages apart when their titles are numbers, so then those stay too.
  nameOf(part) {
    const words = [...this.words(part)];
    const named = words.filter(word => !numbered.test(word));
    return (named.length ? named : words).join(' ');
  }

  // For each page a question names, the recorded pages that fit the name best.
  named(question) {
    const lists = [];
    const taken = new Set();
    const said = this.words(question);
    // "the shop's admin" and "the shop" can be two sites. A page whose site name the question does
    // not give in full belongs to the other one.
    const site = new Map();
    for (const page of this.pages) {
      const names = [...page.parts].filter(([key]) => this.sitewide(key));
      site.set(page, !names.length ? 0 : names.some(([, { words }]) => [...words].every(word => said.has(word))) ? 0.25 : -0.15);
    }
    for (const { text, kind = '', listed, least = 0.3 } of namesIn(question)) {
      const all = [...this.words(text)].filter(word => !numbered.test(word));
      const own = all.filter(word => !sort.test(word));
      // Among other names, a word such as Lists is a name as well.
      const asked = own.length || !listed ? own : all;
      const key = asked.join(' ');
      if (!asked.length || asked.length > 5 || taken.has(key)) continue;
      taken.add(key);
      const form = /form|editor/i.test(kind + text);
      const list = /table|grid|list|log/i.test(kind + text);
      const fits = [];
      for (const page of this.pages) {
        let best = 0;
        for (const [key, { words, titles }] of page.parts) {
          // A site's own name stands on every page. A word in one title of many names a record, not the page.
          if (this.sitewide(key) || titles < 0.2 * page.titles.size) continue;
          const shared = asked.filter(word => words.has(word)).length;
          best = Math.max(best, shared / (asked.length + words.size - shared));
        }
        if (best >= least) fits.push({ page, best: best + site.get(page) });
      }
      const top = Math.max(...fits.map(({ best }) => best));
      const close = fits.filter(({ best }) => best >= top - 0.2);
      // The same words name a list and the form behind it.
      for (const fit of close) fit.suits = form ? this.fields(fit.page) : list ? -this.fields(fit.page) : 0;
      close.sort((a, b) => b.suits - a.suits || b.best - a.best || b.page.sessions.size - a.page.sessions.size);
      if (close.length) lists.push(close.slice(0, 2).map(({ page }) => page));
    }
    return lists.slice(0, 8);
  }

  // Pages of one kind with addresses of their own: every profile, every product, every board.
  // They share most controls, and the few that only some of them have tell who is looking.
  kinds() {
    if (this.family?.pages === this.pages) return this.family.list;
    const folders = new Map();
    for (const page of this.pages) {
      // Pages that share an address are siblings to begin with.
      const folder = this.addresses.get(page.kind).split ? page.kind : page.kind.replace(/\/$/, '').replace(/[^/]*$/, '');
      if (!folders.has(folder)) folders.set(folder, []);
      folders.get(folder).push(page);
    }
    const list = [];
    for (const page of this.pages) page.sibling = undefined;
    for (const [folder, pages] of folders) {
      if (pages.length < 2) continue;
      const times = new Map();
      const arrivals = pages.map(page => [page, [...page.lines].flatMap(([key, { after }]) => after || this.inFrame(page, key) ? [] : [key])]);
      for (const [, keys] of arrivals) for (const key of keys) times.set(key, (times.get(key) ?? 0) + 1);
      // Each board lists its own posts. Only controls that siblings share can show that they are alike.
      const controls = new Map(arrivals.map(([page, keys]) => [page, new Set(keys.filter(key => times.get(key) > 1))]));
      // A link that only a few of them share is content, such as two boards quoting one newspaper.
      const makeup = new Map([...controls].map(([page, keys]) => [page, new Set([...keys].filter(key => !key.startsWith('link ') || times.get(key) >= 0.5 * pages.length))]));
      let rest = pages.filter(page => makeup.get(page).size >= 4).sort((a, b) => makeup.get(b).size - makeup.get(a).size);
      while (rest.length >= 2) {
        const [first] = rest;
        const mine = makeup.get(first);
        const alike = rest.filter(page => {
          const other = makeup.get(page);
          let shared = 0;
          for (const key of other) if (mine.has(key)) shared++;
          return shared >= 4 && shared >= 0.5 * Math.min(mine.size, other.size) && shared >= 0.25 * Math.max(mine.size, other.size);
        });
        if (alike.length >= 2) {
          const kind = { id: 'K' + (list.length + 1), folder, pages: alike.sort((a, b) => b.sessions.size - a.sessions.size), controls };
          for (const page of alike) page.sibling = kind;
          list.push(kind);
        }
        rest = rest.filter(page => page !== first && !alike.includes(page));
      }
      // When most of a folder is of one kind, so is the rest, such as a board with no posts yet.
      const main = list.find(kind => kind.folder === folder && kind.pages.length >= Math.max(3, 0.6 * pages.length));
      for (const page of main ? pages : []) if (!page.sibling) {
        page.sibling = main;
        main.pages.push(page);
      }
    }
    this.family = { pages: this.pages, list };
    return list;
  }

  kindRecord({ id, folder, pages, controls }) {
    const count = new Map();
    for (const page of pages) for (const [key, { line, after }] of page.lines) {
      if (this.inFrame(page, key) || !(controls.get(page).has(key) || /^(?:button|tab|menuitem|link) "[^"]{2,28}"/.test(key) || entry.test(key))) continue;
      if (!count.has(key)) count.set(key, { there: new Map(), later: new Map() });
      count.get(key)[after ? 'later' : 'there'].set(page, line);
    }
    // Controls that the same pages have are listed together.
    const groups = new Map();
    for (const { there, later } of count.values()) {
      const who = [there, later].map(having => [...having.keys()].map(page => page.id).join(' ')).join('|');
      if (!groups.has(who)) groups.set(who, { having: [...there.keys()], later: [...later.keys()], lines: [] });
      groups.get(who).lines.push(shorter(inCommon([...there.size ? there.values() : later.values()]), 60));
    }
    // Links are mostly content. What a page lets people do comes first.
    for (const { lines } of groups.values()) lines.sort((a, b) => a.startsWith('link ') - b.startsWith('link '));
    const all = [...groups.values()].filter(({ having }) => having.length === pages.length).flatMap(({ lines }) => lines);
    const some = [...groups.values()].filter(({ having }) => having.length < pages.length).sort((a, b) => b.having.length - a.having.length);
    const listed = (lines, most) => lines.slice(0, most).join(' ; ') + (lines.length > most ? ' ; and ' + (lines.length - most) + ' more' : '');
    const ids = (list, most) => list.slice(0, most).map(page => page.id).join(', ') + (list.length > most ? ' …' : '');
    return 'Kind ' + id + ' · ' + pages.length + ' pages of one kind under ' + folder + '\n' +
      pages.slice(0, 24).map(page => page.id + ' ' + clip(this.title(page), 16)).join('\n') + (pages.length > 24 ? '\nand ' + (pages.length - 24) + ' more' : '') +
      '\nOn all of them: ' + (listed(all, 40) || 'nothing in common') +
      some.slice(0, 30).map(({ having, later, lines }) => '\nOnly ' + [
        ...(having.length ? ['on ' + ids(having, 12) + ' (' + having.length + ' of ' + pages.length + ')'] : []),
        ...(later.length ? ['after an action on ' + ids(later, 6)] : [])].join(', and ') + ': ' + listed(lines, having.length > 1 ? 14 : 9)).join('') +
      (some.length > 30 ? '\n(' + (some.length - 30) + ' more groups left out here)' : '');
  }

  // A form's title often starts with the record it shows. What its titles end with names the form.
  title({ titles }) {
    let all = [...titles].sort((a, b) => b[1] - a[1]).map(([title]) => title);
    const telling = all.filter(title => this.telling(title).length);
    if (telling.length) all = telling;
    if (all.length === 1) return all[0];
    const parts = all.map(title => title.split(/ (?=[|/·] )/));
    let shared = 0;
    while (parts.every(part => shared < part.length && part.at(-1 - shared) === parts[0].at(-1 - shared))) shared++;
    const ending = shared ? parts[0].slice(-shared).join(' ').replace(/^[|/·] /, '') : '';
    // A site's own name at the end says nothing about the page.
    return shared > 1 || (shared && parts.some(part => part.length === 1)) ? ending + ', for example "' + clip(all[0], 30) + '"'
      : all.slice(0, 2).map(title => clip(title, 30)).join(' or ') + (all.length > 2 ? ' and others' : '');
  }

  // The outline that shows most of what is there on arrival. One with a menu open would bury the page.
  typical(page) {
    if (this.chosen?.pages !== this.pages) this.chosen = { pages: this.pages, of: new Map() };
    if (!this.chosen.of.has(page)) this.chosen.of.set(page, this.choose(page));
    return this.chosen.of.get(page);
  }

  choose({ outlines, lines }) {
    let best;
    for (const outline of outlines) {
      let score = 0;
      for (const key of outline.keys) {
        const seen = lines.get(key);
        score += !seen ? 0 : seen.after ? -0.25 : seen.sessions;
      }
      if (!best || score > best.score) best = { ...outline, score };
    }
    return best;
  }

  // The merged record: a typical outline, then everything else ever seen on the page.
  record(page, { limit = 3400, room = 1300, said = new Set() } = {}) {
    const outline = this.typical(page);
    const lines = outline?.lines ?? [];
    const met = new Set();
    const own = lines.filter(({ key }) => {
      // A tab can have the name of a menu entry. Of lines that read the same, the first is the header's.
      if (!this.inFrame(page, key) || met.has(key)) return true;
      met.add(key);
      return false;
    });
    const short = shorten(own, limit);
    const shown = new Set(short.keys);
    for (const [key, { after }] of page.lines) if (!after && this.inFrame(page, key)) shown.add(key);
    // One address can show two states: an empty form and a saved record, an owner's view and a
    // visitor's. Name what the other state has and lacks.
    let state = '';
    if (outline && page.outlines.length > 1) {
      const onArrival = key => page.lines.has(key) && !page.lines.get(key).after && !this.inFrame(page, key);
      let other;
      for (const candidate of page.outlines) {
        const has = [...candidate.keys].filter(key => onArrival(key) && !outline.keys.has(key));
        if (has.length >= 4 && (!other || has.length > other.has.length)) other = { candidate, has };
      }
      if (other) {
        const lacks = [...outline.keys].filter(key => onArrival(key) && !other.candidate.keys.has(key));
        const most = limit < 1500 ? 6 : 18;
        const lines = keys => keys.slice(0, most).map(key => shorter(page.lines.get(key).line, 45)).join(' ; ') + (keys.length > most ? ' ; and ' + (keys.length - most) + ' more' : '');
        state = '\nAnother state of this page (session ' + other.candidate.session.id + ', step ' + other.candidate.step + ')\nalso has: ' + lines(other.has) +
          (lacks.length ? '\ndoes not have: ' + lines(lacks) : '');
        for (const key of other.has) shown.add(key);
      }
    }
    // A field can be open on a new record and locked on a saved one.
    const turning = [...page.lines.values()].filter(({ line, states }) => states.size > 1 && /^(?:textbox|searchbox|textarea|combobox|listbox|spinbutton|checkbox|radio|switch|button) "/.test(line))
      .map(({ line, states }) => controlOf(line).replace(/ has \d+ options?: .*$/, '') + ' ' + [...states].map(state => state || 'neither').sort().join(' or '));
    if (turning.length) state += '\nNot in the same state in all recordings: ' + turning.slice(0, 12).join(' ; ') + (turning.length > 12 ? ' ; and ' + (turning.length - 12) + ' more, left out here' : '');
    // What an action brought up belongs together: the entries of a menu, the fields of a tab.
    const groups = new Map();
    for (const [key, { line, after, sessions }] of page.lines) {
      if (shown.has(key)) continue;
      const when = after ? 'After ' + clip(after, 40) : outline?.keys.has(key) ? 'Left out of the outline' : 'At other times';
      if (!groups.has(when)) groups.set(when, { sessions: 0, lines: [] });
      const group = groups.get(when);
      group.sessions = Math.max(group.sessions, sessions);
      group.lines.push({ line, sessions });
    }
    // The menu or the dialog that the question names comes first and at length.
    for (const [when, group] of groups) {
      const name = [...this.words(when.match(/"([^"]+)"/)?.[1] ?? '')];
      group.asked = name.length > 0 && name.every(word => said.has(word));
    }
    const extras = [];
    let unnamed = 0;
    let left = room * 3.2;
    // A question names a menu or two. On a list, every filter shares a word with it.
    let named = 3;
    for (const [when, { lines, asked }] of [...groups].sort((a, b) => b[1].asked - a[1].asked || b[1].sessions - a[1].sessions)) {
      const parts = [];
      if (asked && named-- > 0) left += room * 1.6;
      // In page order, so that "the fourth" and "below" can be read off.
      for (const { line } of lines) {
        const part = shorter(line, 70);
        if (parts.length >= (asked ? 150 : 30) || left < part.length) continue;
        parts.push(part);
        left -= part.length + 3;
      }
      // What does not fit is counted under its action, so that nobody takes it for missing.
      const more = lines.length - parts.length;
      if (parts.length || extras.length < 24) extras.push(when + ': ' + (parts.length ? parts.join(' ; ') + (more ? ' ; and ' + more + ' more, left out here' : '') : more + ' controls, left out here'));
      else unnamed += lines.length;
    }
    if (unnamed) extras.push('After other actions: ' + unnamed + ' controls, left out here');
    if (page.beyond) extras.push('(a session showed at least ' + page.beyond + ' more controls than are kept for a page, so this list is not complete)');
    const { id, url, sessions, records } = page;
    return 'Page ' + id + ' · ' + this.title(page) + ' (' + url + ')\nRecorded in ' + sessions.size + (sessions.size === 1 ? ' session' : ' sessions') +
      (records > sessions.size ? ', ' + records + ' addresses of this kind' : '') + '.' +
      demands(own.map(({ line }) => line)) + (outline ? '\nOutline, top to bottom (session ' + outline.session.id + ', step ' + outline.step + (own.length < lines.length ? ', without the header and menu of ' + page.site.id + this.lacking(page) : '') + '):\n' + short.text : '') +
      state + (extras.length ? '\nAlso seen on this page\n' + extras.join('\n') : '');
  }

  // Every page by name, the ones most sessions recorded first.
  list() {
    const kinds = this.kinds().map(({ id, folder, pages }) => id + ' | ' + pages.length + ' pages of one kind, such as ' + clip(this.title(pages[0]), 20) + ' | ' + pages.slice(0, 12).map(({ id }) => id).join(' ') + (pages.length > 12 ? ' …' : '') + ' |');
    const sites = this.sites.map(({ id, name, pages }) => id + ' | header, menu and footer of ' + name + ' | on most of its ' + pages.length + ' pages |');
    const all = [...this.pages].sort((a, b) => b.sessions.size - a.sessions.size);
    const rows = all.slice(0, mostListed).map(page =>
      page.id + ' | ' + clip(this.title(page), 45) + ' | ' + clip(page.kind, 40) + ' | ' + page.sessions.size);
    if (all.length > rows.length) rows.push('(' + (all.length - rows.length) + ' more pages, each in few sessions. Search finds them.)');
    return [...sites, ...kinds, ...rows].join('\n');
  }
}
