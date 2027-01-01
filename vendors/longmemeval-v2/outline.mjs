// A recorded page is an accessibility tree with one element a line:
//   \t\t[72] combobox 'Impact' value='3 - Low', clickable, visible, required
// Most of that text repeats itself. A button's label comes back as text inside it, a list has a
// line for each option, and every line carries attributes that say nothing about the page. This
// writes the same page in fewer words: each control, text and table row once, in page order.

const escapes = { n: ' ', r: ' ', t: ' ' };
const privateUse = /[\uE000-\uF8FF\u200B-\u200F\u2060\uFEFF]/g;

function clean(text) {
  return text
    .replace(/\\(?:u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|(.))/gs, (_, u, x, c) =>
      u || x ? String.fromCharCode(parseInt(u ?? x, 16)) : escapes[c] ?? c)
    .replace(privateUse, '').replace(/\s+/g, ' ').trim();
}

const element = /^(\s*)(?:\[([\w.-]+)\]\s*)?([A-Za-z][\w-]*)(?:\s+(['"])((?:\\.|(?!\4).)*)\4)?(.*)$/;
const attribute = /([A-Za-z]\w*)=(?:(['"])((?:\\.|(?!\2).)*)\2|(\w+))|(?<=,\s*)([A-Za-z]\w*)(?=,|$)/g;

function parse(tree) {
  const root = { role: 'root', name: '', has: {}, children: [], depth: -1 };
  const path = [root];
  for (const line of tree.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = line.match(element);
    if (!match) {
      // A name can contain a line break. Keep its second half as part of the same element.
      path.at(-1).name = (path.at(-1).name + ' ' + clean(line)).trim();
      continue;
    }
    const [, indent, id, role, , name = '', rest] = match;
    const has = {};
    for (const [, key, , quoted, bare, flag] of rest.matchAll(attribute)) {
      has[flag ?? key] = flag ? true : quoted === undefined ? bare : clean(quoted);
    }
    const node = { id, role, name: clean(name), has, children: [], depth: indent.length };
    while (path.at(-1).depth >= node.depth) path.pop();
    path.at(-1).children.push(node);
    path.push(node);
  }
  return root;
}

const option = /^(?:listbox|menulist)?option$/i;
const cell = /^(?:gridcell|cell|columnheader|rowheader|LayoutTableCell)$/;
const chooser = /^(?:combobox|listbox|menulist|MenuListPopup)$/i;
const control = /^(?:link|button|togglebutton|textbox|textarea|input|searchbox|combobox|listbox|checkbox|radio|switch|slider|spinbutton|tab|menuitem\w*|treeitem|option|heading|disclosuretriangle|progressbar|meter)$/i;
const area = /^(?:navigation|main|banner|contentinfo|complementary|dialog|alertdialog|alert|form|search|region|toolbar|tablist|tabpanel|menu|menubar|article|feed|group|radiogroup|table|grid|treegrid|figure|status)$/;
const areaNames = { banner: 'page header', contentinfo: 'page footer', complementary: 'sidebar' };

const mostOptions = 80;
const labelMark = '\u0000';
const key = text => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

function* walk(node) {
  for (const child of node.children) {
    yield child;
    yield* walk(child);
  }
}

function textsOf(node) {
  const texts = [];
  for (const child of walk(node)) if (child.role === 'StaticText' && child.name) texts.push(child.name);
  return texts;
}

function states({ role, name, has }, showValue = true) {
  const notes = [];
  if (showValue && has.value !== undefined && has.value !== '' && has.value !== name) notes.push('= ' + has.value);
  for (const flag of ['checked', 'pressed', 'selected', 'expanded', 'required', 'disabled', 'readonly', 'invalid']) {
    const value = String(has[flag] ?? '').toLowerCase();
    if (value === 'true' || value === 'mixed') notes.push(flag === 'expanded' ? 'open' : value === 'mixed' ? flag + ' in part' : flag);
    else if (value === 'false' && ['checkbox', 'radio', 'switch'].includes(role) && flag === 'checked') notes.push('not checked');
  }
  if (has.hasPopup && !chooser.test(role) && String(has.expanded).toLowerCase() !== 'true') notes.push('has a menu');
  return notes.length ? ' (' + notes.join(', ') + ')' : '';
}

function quote(name) {
  return '"' + name.replaceAll('"', "'") + '"';
}

// The words of a control: its name, then any visible text the name does not already contain.
function describe(node) {
  const texts = textsOf(node);
  const name = node.name || texts.join(' ');
  const known = key(name + ' ' + (node.has.value ?? ''));
  const extra = node.name ? texts.filter(text => key(text) && !known.includes(key(text))) : [];
  const options = chooser.test(node.role)
    ? [...walk(node)].filter(child => option.test(child.role) && child.name) : [];
  const chosen = options.some(({ has }) => String(has.selected).toLowerCase() === 'true');
  let line = node.role.toLowerCase() + ' ' + (name ? quote(name) : '(no name)') + states(node, !chosen);
  if (extra.length) line += ' shows ' + quote(extra.join(' '));
  if (options.length) {
    line += ' options: ' + options.slice(0, mostOptions).map(({ name, has }) =>
      String(has.selected).toLowerCase() === 'true' ? '[' + name + ']' : name).join(' | ');
    if (options.length > mostOptions) line += ' | and ' + (options.length - mostOptions) + ' more';
  }
  return line;
}

// Text and controls in one line, for table cells and sentences that contain links.
function inline(node) {
  if (node.role === 'StaticText') return node.name;
  if (control.test(node.role)) return describe(node);
  const inner = node.children.map(inline).filter(Boolean).join(' ');
  return node.name && !key(inner).includes(key(node.name)) ? (node.name + ' ' + inner).trim() : inner || node.name;
}

function hasControls(node) {
  return [...walk(node)].some(child => control.test(child.role));
}

function render(node, lines) {
  let sentence = [];
  const flush = () => {
    const text = sentence.join(' ').replace(/\s+([,.;:!?])/g, '$1').trim();
    sentence = [];
    if (key(text)) lines.push(text);
  };
  for (const child of node.children) {
    if (child.role === 'StaticText') {
      if (child.name) sentence.push(child.name);
      continue;
    }
    if (/^(?:strong|emphasis|time|superscript|subscript|mark|code|abbr|LineBreak)$/i.test(child.role)) {
      const text = inline(child);
      if (text) sentence.push(text);
      continue;
    }
    flush();
    if (option.test(child.role) && chooser.test(node.role)) continue;
    if (/^(?:LabelText|Legend)$/.test(child.role)) {
      const text = textsOf(child).join(' ');
      if (key(text)) lines.push(labelMark + text);
      const inner = [];
      render({ role: child.role, children: child.children.filter(({ role }) => role !== 'StaticText') }, inner);
      for (const line of inner) if (key(line) !== key(text)) lines.push(line);
      continue;
    }
    if (/^paragraph$/i.test(child.role)) {
      const text = inline(child).replace(/\s+([,.;:!?])/g, '$1');
      if (key(text)) lines.push(text);
    } else if (/^(?:row|LayoutTableRow)$/.test(child.role)) {
      const cells = child.children.filter(inner => cell.test(inner.role));
      const words = (cells.length ? cells : child.children).map(inner => {
        const text = hasControls(inner) ? inner.children.map(inline).filter(Boolean).join(' ') || inner.name : inner.name || inline(inner);
        return (text || '-') + (inner.role === 'columnheader' && inner.has.sort ? ' (sorted ' + inner.has.sort + ')' : '');
      });
      // A row can have a name of its own that none of its cells repeats.
      const spaced = text => ' ' + text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim() + ' ';
      const named = child.name && !spaced(words.join(' ')).includes(spaced(child.name)) ? child.name + ' | ' : '';
      if (hasControls(child) && words.join(' | ').length > 500) {
        render(child, lines);
      } else if (words.some(text => text !== '-')) {
        lines.push((cells.length && cells.every(({ role }) => role === 'columnheader') ? 'table columns: ' : 'row: ') + named + words.join(' | '));
      }
    } else if (control.test(child.role)) {
      lines.push(describe(child));
      // A tree item or a menu item can hold further controls. A button's text is already written.
      for (const inner of child.children) {
        if (hasControls(inner) || control.test(inner.role)) {
          const nested = [];
          render({ role: child.role, children: [inner] }, nested);
          const outer = key(describe(child));
          for (const line of nested) {
            const named = line.match(/^[a-z]+ "([^"]*)"$/)?.[1];
            if (!outer.includes(key(named ?? line))) lines.push(line);
          }
        }
      }
    } else if (/^image$/i.test(child.role)) {
      if (child.name) lines.push('image ' + quote(child.name));
      render(child, lines);
    } else {
      const role = child.role.toLowerCase();
      if (area.test(child.role) && (child.name || /^(?:navigation|main|banner|contentinfo|complementary|dialog|alertdialog|tablist)$/.test(child.role))) {
        lines.push('## ' + (areaNames[role] ?? role) + (child.name ? ' ' + quote(child.name) : ''));
      } else if (child.name && !area.test(child.role) && !/^RootWebArea$|^Iframe$/i.test(child.role)) {
        if (!key(textsOf(child).join(' ')).includes(key(child.name))) lines.push(child.name);
      }
      render(child, lines);
    }
  }
  flush();
}

// An empty area says nothing, and a label is written again in the name of the control it belongs to.
function tidy(lines) {
  const kept = [];
  for (const [i, line] of lines.entries()) {
    const next = lines[i + 1];
    if (line.startsWith('## ') && (!next || next.startsWith('## ')) &&
        !/^## (?:dialog|alertdialog|alert|form|article|tablist) "/.test(line)) continue;
    if (line.startsWith(labelMark)) {
      const words = line.slice(1).toLowerCase().match(/[\p{L}\p{N}]+/gu);
      const near = [1, 2, 3, 4, -1].map(step => lines[i + step]).filter(other => /^[a-z]+ "/.test(other ?? ''));
      if (near.some(other => words.every(word => other.toLowerCase().includes(word)))) continue;
      kept.push(line.slice(1));
    } else if (line !== kept.at(-1) || line.startsWith('row: ')) {
      // Two equal rows are two records. Other repeats are the same thing written twice.
      const nameOf = other => other?.match(/^[a-z]+ "([^"]*)"/)?.[1] ?? '';
      const text = !nameOf(line) && !/^(?:## |row: |table columns: |[a-z]+ \(no name\))/.test(line);
      if (text && (key(nameOf(next)).includes(key(line)) || key(nameOf(lines[i - 1])) === key(line))) continue;
      kept.push(line);
    }
  }
  return kept;
}

// The page as lines, its title, the name of everything on it, and what each element id stands for.
export function outline(tree) {
  const root = parse(tree);
  const names = new Set();
  const elements = new Map();
  let title = '';
  for (const node of walk(root)) {
    if (/^RootWebArea$/i.test(node.role)) title ||= node.name;
    else if (node.name && node.name.length <= 160) names.add(node.name);
    if (node.id) elements.set(node.id, node);
  }
  const lines = [];
  render(root, lines);
  return { title, lines: tidy(lines), names, elements };
}

// An action names its element by an id that means nothing later: click('b78') becomes
// click button "Manage Attachments". The id belongs to the page the action was taken on, so that
// page's elements come first.
export function readable(action, ...pages) {
  const match = action.trim().match(/^(\w+)\(\s*(?:bid\s*=\s*)?(['"])([\w.-]+)\2\s*,?\s*([\s\S]*)\)$/);
  const node = match && pages.map(elements => elements?.get(match[3])).find(Boolean);
  if (!node) return action.trim();
  const name = node.name || textsOf(node).join(' ');
  const rest = match[4].trim();
  return match[1] + ' ' + node.role.toLowerCase() + ' ' + (name ? quote(name.slice(0, 160)) : '(no name)') + (rest ? ' with ' + rest : '');
}
