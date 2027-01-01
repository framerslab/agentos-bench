import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { expect, it } from 'vitest';

const vendor = resolve('vendors/longmemeval-v2');
const installed = existsSync(resolve('vendors/agentos/node_modules/@framers/agentos/package.json'));
if (!installed) console.warn('Skipping LongMemEval-V2 server checks because vendors/agentos is not installed');
const serverTest = it.skipIf(!installed);
const env = { ...process.env, LME_FAKE: '1', OPENAI_API_KEY: '', LME_SPEND_FILE: '' };

function session(id: string, title: string, field: string) {
  return {
    id, goal: 'Check the panel', outcome: 'success',
    states: [{
      step: 0, url: 'https://example.test/' + id,
      accessibility_tree: `RootWebArea '${title}'\n  [42] textbox '${field}'`,
    }],
  };
}

serverTest('retrieves only inserted evidence, including when checking a named control', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lme-'));
  const wind = session('wind', 'Observatory', 'Vane pitch');
  const sea = session('sea', 'Harbour', 'Tide offset');
  sea.states[0].accessibility_tree += ", required, value='3'\n  row 'One'\n    gridcell 'Pale'\n  row 'Two'\n    gridcell 'Pale'";
  const hidden = session('private', 'Vault', 'Vane pitch override CANARY');
  const input = join(dir, 'sessions.jsonl');
  try {
    writeFileSync(input, [wind, sea, hidden].map(row => JSON.stringify(row)).join('\n'));
    execFileSync(process.execPath, [
      join(vendor, 'build-index.mjs'), '--input', input, '--index', dir,
      '--notes-model', 'none', '--max-usd', '0',
    ], { env });
    const config = { index: dir, setting: 'fast', notesModel: 'none' };
    const commands = [
      { op: 'open', view: 'a', config },
      { op: 'open', view: 'b', config: { ...config, maxTokens: 200 } },
      { op: 'insert', view: 'b', trajectory: hidden },
      { op: 'insert', view: 'a', trajectory: sea },
      { op: 'insert', view: 'a', trajectory: wind },
      { op: 'query', view: 'a', question: 'Where is the "Vane pitch" field?' },
      { op: 'query', view: 'b', question: 'Where is CANARY?' },
      { op: 'query', view: 'a', question: 'Where is the `Vane pitch override` field?' },
      { op: 'query', view: 'a', question: 'Is the Tide offset field on the Observatory page?' },
      { op: 'query', view: 'a', question: 'Where is the "Tide offset" field?' },
      { op: 'query', view: 'a', question: 'Which labels contain the substring "Van"?' },
      { op: 'query', view: 'a', question: 'Which one?\nA. The "Amber" button\nB. The "Ivory" field' },
      { op: 'query', view: 'a', question: 'Which one?\n(A) The Amber button\n(B) The Ivory field' },
      { op: 'query', view: 'a', question: 'Enter a value such as "Ivory" in the "Tide offset" field.' },
      { op: 'query', view: 'a', question: 'Where is the "Vane" field?' },
      { op: 'query', view: 'a', question: 'Which field starts with "Van"?' },
      { op: 'query', view: 'a', question: 'Which button ends with "ory"?' },
      { op: 'query', view: 'a', question: 'Try "Ivory" as a value.' },
      { op: 'close', view: 'b' },
      { op: 'close', view: 'a' },
    ];
    const stdout = execFileSync(process.execPath, [join(vendor, 'server.mjs')], {
      env, encoding: 'utf8', input: commands.map(row => JSON.stringify(row)).join('\n') + '\n',
    });
    const replies = stdout.trim().split('\n').map(line => {
      const reply = JSON.parse(line);
      expect(reply.ok).toBe(true);
      return { items: reply.items?.map((item: { type: string, value: string }) => {
        expect(item.type).toBe('text');
        return item.value;
      }) as string[] };
    });
    expect(replies).toHaveLength(commands.length);
    // Every reply opens with the note on how to read the records. A premise line comes second.
    const firstRecord = (items: string[]) => items.find(item => item.startsWith('['));
    const real = replies[5].items;
    expect(real[0]).toBe('Records of earlier sessions on these sites. A layout lists the controls recorded on one page in page order. Long tables and long option lists are cut short where the record says so. Steps are the actions of one session in order.\n\n');
    expect(real.every(item => item.endsWith('\n\n'))).toBe(true);
    expect(replies[7].items[1]).toMatch(/\n\n$/);
    expect(firstRecord(real)).toContain('Vane pitch');
    expect(real.join('\n')).not.toMatch(/no page|does not show|CANARY|Vault|\[42\]/i);
    expect(replies[6].items.join('\n')).toContain('CANARY');
    expect(replies[6].items.join('').length).toBeLessThanOrEqual(640);
    expect(replies[6].items.join('\n')).not.toMatch(/Observatory|Harbour/);
    expect(replies[7].items[1]).toMatch(/No page in memory shows .*Vane pitch override.*Vane pitch.*Observatory/);
    expect(replies[7].items.join('\n')).not.toMatch(/CANARY|Vault/);
    expect(replies[8].items[1]).toMatch(/Observatory.*does not show.*Tide offset.*Harbour/);
    expect(firstRecord(replies[9].items)).toContain('Tide offset');
    const layout = replies[9].items.find(item => item.startsWith('[layout') && item.includes('Harbour'));
    expect(layout).toContain('textbox "Tide offset" (= 3, required)');
    expect(layout).not.toContain('[42]');
    expect(layout?.match(/^row: (One|Two) \| Pale$/gm)).toHaveLength(2);
    for (const reply of replies.slice(10, 14)) {
      expect(reply.items.join('\n')).not.toMatch(/no page|does not show/i);
    }
    expect(replies[14].items[1]).toMatch(/No page in memory shows .*Vane”/);
    for (const reply of replies.slice(15, 18)) {
      expect(reply.items.join('\n')).not.toMatch(/no page|does not show/i);
    }

    const changed = { ...wind, goal: 'New goal under the same id' };
    const missing = spawnSync(process.execPath, [join(vendor, 'server.mjs')], {
      env, encoding: 'utf8',
      input: [commands[0], { op: 'insert', view: 'a', trajectory: changed }]
        .map(row => JSON.stringify(row)).join('\n') + '\n',
    });
    expect(missing.status).toBe(1);
    expect(missing.stdout).toMatch(/ENOENT.*wind-/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('indexes repeated cells on each page and limits changes to the same location', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lme-pages-'));
  try {
    const row = session('port', 'Pier', 'Height');
    const first = row.states[0];
    first.accessibility_tree += "\n  row 'A'\n    cell 'Blue'\n  row 'B'\n    cell 'Blue'";
    const next = { ...first, step: 1, url: first.url + '/new' };
    row.states.push(next, { ...next, step: 2, accessibility_tree: next.accessibility_tree +
      Array.from({ length: 80 }, (_, i) => "\n  option 'Dock " + i + "'").join('') });
    const input = join(dir, 'sessions.jsonl');
    writeFileSync(input, JSON.stringify(row));
    execFileSync(process.execPath, [join(vendor, 'build-index.mjs'), '--input', input,
      '--index', dir, '--notes-model', 'none', '--max-usd', '0'], { env });
    const file = readdirSync(dir).find(name => name.endsWith('.json.gz'))!;
    const { docs }: { docs: { kind: string, step: number, text: string }[] } =
      JSON.parse(gunzipSync(readFileSync(join(dir, file))).toString());
    const changes = docs.filter(doc => doc.kind === 'change');
    expect(changes.map(doc => doc.step)).toEqual([2]);
    expect(changes[0].text.match(/^\+ /gm)).toHaveLength(60);
    expect(changes[0].text).toContain('(20 more appeared)');
    // Each page keeps both rows, though their cells read the same.
    for (const step of [0, 1]) {
      const layout = docs.find(doc => doc.kind === 'layout' && doc.step === step);
      expect(layout?.text.match(/^row: [AB] \| Blue$/gm)).toHaveLength(2);
    }
    expect(docs.filter(doc => doc.kind === 'layout')).toHaveLength(3);
    expect(docs.find(doc => doc.kind === 'steps')?.text).toContain('Every step of this session');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('keeps page evidence outside the layout and in the notes journal', () => {
  execFileSync(process.execPath, ['--input-type=module', '-e', String.raw`
    import assert from 'node:assert/strict';
    const { sliceSession } = await import(process.argv[1]);
    const states = [11, 12, 13].map((n, step) => ({
      step, url: 'https://example.test/' + n,
      accessibility_tree: "RootWebArea 'Dock " + n + "'\n  textbox 'Depth' value='3'" +
        "\n  row ''\n    cell 'Blue'".repeat(9) +
        (step ? '' : "\n  paragraph '" + ' wave'.repeat(1400) + " tailmark'"),
    }));
    const { docs, journal } = sliceSession({ id: 'docks', states, goal: 'Inspect', outcome: 'done' });
    const pages = step => docs.filter(doc => doc.kind === 'page' && doc.step === step)
      .map(doc => doc.text).join('\n');
    assert.equal(docs.filter(doc => doc.kind === 'layout').length, 1);
    assert.equal(pages(0).match(/^row: Blue$/gm)?.length, 1);
    assert.match(pages(0), /tailmark/);
    assert.match(journal.split('Step 1')[0], /textbox "Depth" \(= 3\)/);
    for (const step of [1, 2]) {
      assert.equal(pages(step).match(/^row: Blue$/gm)?.length, 9);
      assert.match(pages(step), /textbox "Depth" \(= 3\)/);
    }
  `, pathToFileURL(join(vendor, 'slices.mjs')).href], { env });
});

it('bounds mixed retries and only refunds confirmed refusals', () => {
  execFileSync(process.execPath, ['--input-type=module', '-e', String.raw`
    import assert from 'node:assert/strict';
    import timers from 'node:timers/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const waits = [];
    let now = 0;
    Date.now = () => now;
    timers.setTimeout = async ms => { waits.push(ms); now += ms; };
    syncBuiltinESMExports();
    const { Budget, request, embed, dimensions, embeddingModel } = await import(process.argv[1]);
    const budget = new Budget(1);
    const body = { model: embeddingModel, input: ['probe'] };
    let calls = 0;
    globalThis.fetch = async () => {
      assert.ok(++calls <= 10);
      return new Response(null, { status: calls <= 5 ? 429 : 500, headers: { 'retry-after': '60' } });
    };
    const call = options => request('embeddings', body, budget, options);
    await assert.rejects(call(), /HTTP 500/);
    assert.equal(calls, 6);
    const retained = budget.reserved;
    assert.ok(retained > 0);
    calls = waits.length = 0;
    await assert.rejects(call({ retry: false }), /HTTP 429/);
    assert.equal(budget.reserved, retained);
    budget.rateLimits = { attempts: 3, waitSeconds: 8 };
    budget.querySignal = AbortSignal.timeout(165_000);
    calls = 0;
    await assert.rejects(call(), /HTTP 429/);
    assert.equal(calls, 3);
    assert.deepEqual(waits, [8000, 8000]);
    assert.equal(budget.reserved, retained);
    globalThis.fetch = async () => Response.json({
      usage: { prompt_tokens: 1 }, data: [{ index: 0, embedding: Array(dimensions).fill(1) }],
    });
    process.env.LME_EMBED_TPM = '7';
    waits.length = 0;
    await embed(['x'], budget, 5);
    await embed(['ab'], budget);
    assert.deepEqual(waits, []);
    await embed(['abc'], budget);
    assert.deepEqual(waits, [60050]);
  `, pathToFileURL(join(vendor, 'api.mjs')).href], {
    env: { ...env, LME_FAKE: '0', OPENAI_API_KEY: 'stub' }, timeout: 5000,
  });
});

it('keeps a clipped batch note after a bad row and checks earlier spending before the next call', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lme-batch-'));
  try {
    const input = join(dir, 'sessions.jsonl');
    const stub = join(dir, 'requests.mjs');
    const spend = join(dir, 'spend.json');
    writeFileSync(input, [session('east', 'Hall', 'Bell'), session('west', 'Loft', 'Horn')]
      .map(row => JSON.stringify(row)).join('\n'));
    writeFileSync(stub, String.raw`
      let keys;
      globalThis.fetch = async (url, options) => {
        if (url.endsWith('/files')) {
          const rows = await options.body.get('file').text();
          keys = rows.trim().split('\n').map(line => JSON.parse(line).custom_id);
          return Response.json({ id: 'input' });
        }
        if (url.endsWith('/batches')) return Response.json({ id: 'job' });
        if (url.endsWith('/batches/job')) return Response.json({
          status: 'completed', output_file_id: 'output', request_counts: { failed: 1 },
        });
        if (url.endsWith('/files/output/content')) {
          const body = { usage: { prompt_tokens: 12, completion_tokens: 8 },
            choices: [{ finish_reason: 'length', message: { content: 'Partial note' } }] };
          return new Response([
            JSON.stringify({ custom_id: keys[0], error: { code: 'failed' } }),
            JSON.stringify({ custom_id: keys[1], response: { status_code: 200, body } }),
          ].join('\n'));
        }
        return new Response('Unexpected request', { status: 400 });
      };
    `);
    const build = (...flags: string[]) => spawnSync(process.execPath, [
      '--import', stub, join(vendor, 'build-index.mjs'), '--input', input,
      '--index', dir, '--max-usd', '1', ...flags,
    ], { encoding: 'utf8', env: { ...env, LME_FAKE: '0', OPENAI_API_KEY: 'stub', LME_SPEND_FILE: spend } });
    const batch = build('--batch');
    expect(batch.status).toBe(1);
    expect(batch.stderr).toContain('Failed session ids for next run: east');
    expect(existsSync(join(dir, 'notes.pending.json'))).toBe(false);
    const notes = readdirSync(dir).filter(file => file.endsWith('.note'));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/^west-/);
    expect(readFileSync(join(dir, notes[0]), 'utf8')).toBe('Partial note');
    expect(Number(readFileSync(spend, 'utf8'))).toBeGreaterThan(0);
    writeFileSync(spend, '1000000000');
    const stopped = build('--notes-model', 'none');
    expect(stopped.status).toBe(1);
    expect(stopped.stderr).toContain('Run budget exhausted before text-embedding-3-small');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

serverTest('scores packed sessions as the AgentOS keyword index does', () => {
  const report = execFileSync(process.execPath, ['--input-type=module', '-e', String.raw`
    import assert from 'node:assert/strict';
    const { BM25Index, View, prepareSession, pack } = await import(process.argv[1]);
    let seed = 7;
    const next = n => (seed = (seed * 48271) % 2147483647) % n;
    const words = 'amber basalt cedar delta ember fjord glade harbor inlet jetty kelp lagoon'.split(' ');
    const library = new BM25Index();
    const view = new View();
    const ids = [];
    const rows = [];
    for (const id of ['north', 'south', 'east']) {
      const docs = Array.from({ length: 40 }, (_, i) => {
        const vector = Float32Array.from({ length: 256 }, () => next(2000) / 1000 - 1);
        const text = Array.from({ length: 1 + next(30) }, () => words[next(1 + next(words.length))]).join(' ');
        library.addDocument(id + '/' + i, text);
        ids.push(id + '/' + i);
        rows.push(vector);
        return { kind: 'page', text, vector: Buffer.from(vector.buffer).toString('base64') };
      });
      view.insert(prepareSession({ key: id, id, docs, pages: [{ title: id, url: id, names: [] }] }));
    }
    prepareSession({ key: 'other', id: 'other', pages: [{ title: 'Other', names: [] }],
      docs: [{ kind: 'page', text: 'amber unknown', vector: Buffer.from(rows[0].buffer).toString('base64') }] });
    for (const query of ['amber', 'Cedar, cedar and kelp', 'fjord unknown lagoon', 'unknown']) {
      const expected = new Map(library.search(query, 1000).map(({ id, score }) => [id, score]));
      const actual = view.lexical(query, 1000);
      assert.equal(actual.length, expected.size);
      for (const { n, score } of actual) assert.equal(score, expected.get(ids[n]));
      assert.ok(actual.every(({ score }, i) => !i || score <= actual[i - 1].score));
      assert.deepEqual(view.lexical(query, 5).map(hit => hit.score), [...expected.values()].slice(0, 5));
    }
    const probe = rows[61];
    const dot = row => row.reduce((sum, value, i) => sum + value * probe[i], 0);
    const expected = rows.map((row, n) => ({ n, score: dot(row) })).sort((a, b) => b.score - a.score).slice(0, 9);
    assert.deepEqual(view.dense(probe, 9).map(({ n }) => n), expected.map(({ n }) => n));
    assert.equal(view.dense(probe, 9)[0].n, 61);
    assert.equal(view.slice(61).id, ids[61]);
    const tied = new View();
    const reference = new BM25Index();
    const docs = ['basalt', 'amber'].map((text, i) => {
      reference.addDocument(String(i), text);
      return { kind: 'page', text, vector: Buffer.from(rows[i].buffer).toString('base64') };
    });
    tied.insert(prepareSession({ key: 'tie', id: 'tie', docs, pages: [{ title: 'Tie', names: [] }] }));
    assert.equal(tied.lexical('amber basalt', 1)[0].score, reference.search('amber basalt', 1)[0].score);
    const first = { kind: 'layout', id: 'one', group: 'same', text: 'A' };
    const order = pack([first, { ...first, id: 'two' }, { ...first, id: 'three', group: 'other', text: 'B' }],
      null, 1000);
    assert.deepEqual(order.slice(1).map(item => item.value.split('\n')[0]),
      ['[layout · one]', '[layout · three]', '[layout · two]']);
    const chunks = pack([{ ...first, text: 'a'.repeat(950) + '\n' + 'b'.repeat(4000) }], null, 750);
    assert.ok(chunks.every(item => item.value.length <= 1200));
    assert.ok(chunks[1].value.endsWith('a\n'));
    assert.ok(chunks.at(-1).value.endsWith('\n(record cut here)\n\n'));
    console.log('same scores');
  `, pathToFileURL(join(vendor, 'search.mjs')).href], { env, encoding: 'utf8' });
  expect(report).toContain('same scores');
});

it('writes a page once in plain words and names the element an action touched', () => {
  const report = execFileSync(process.execPath, ['--input-type=module', '-e', String.raw`
    import assert from 'node:assert/strict';
    const { outline, readable } = await import(process.argv[1]);
    const tree = [
      "RootWebArea 'Ledger | Depot', focused",
      "\t[7] navigation 'Main', visible",
      "\t\t[8] link '\\ue604 HOME', clickable, visible",
      "\t\t\tStaticText '\\ue604'",
      "\t\t\tStaticText 'HOME'",
      "\t[b12] LabelText '', clickable",
      "\t\tStaticText 'Grade'",
      "\t[b13] combobox 'Grade' value='Fine', clickable, hasPopup='menu', expanded=False",
      "\t\t[b14] option 'Coarse', selected=False",
      "\t\t[b15] option 'Fine', selected=True",
      "\t[b16] checkbox 'Sealed', checked='false'",
      "\t[b17] button 'Stamp', disabled=True",
      "\t\tStaticText 'Stamp'",
      "\t[b20] table 'Crates'",
      "\t\t[b21] row ''",
      "\t\t\t[b22] columnheader 'Crate'",
      "\t\t\t[b23] columnheader 'Weight'",
      "\t\t[b24] row ''",
      "\t\t\t[b25] gridcell 'Oak'",
      "\t\t\t[b26] gridcell '40'",
      "\t\t[b27] row ''",
      "\t\t\t[b28] gridcell 'Oak'",
      "\t\t\t[b29] gridcell '40'",
    ].join('\n');
    const { title, lines, names, elements } = outline(tree);
    assert.equal(title, 'Ledger | Depot');
    assert.deepEqual(lines, [
      '## navigation "Main"',
      'link "HOME"',
      'combobox "Grade" has 2 options: Coarse | [Fine]',
      'checkbox "Sealed" (not checked)',
      'button "Stamp" (disabled)',
      '## table "Crates" (2 rows)',
      'table columns: Crate | Weight',
      'row: Oak | 40',
      'row: Oak | 40',
    ]);
    assert.ok(names.has('Grade') && names.has('Stamp') && names.has('Oak'));
    assert.equal(readable("click('b17')", elements), 'click button "Stamp"');
    assert.equal(readable("fill('b13', 'Fine')", new Map(), elements), "fill combobox \"Grade\" with 'Fine'");
    assert.equal(readable("click('zz9')", elements), "click('zz9')");
    assert.equal(readable('noop(2000)', elements), 'noop(2000)');
    assert.equal(readable("send_msg_to_user('7')", elements), "send_msg_to_user('7')");
    const details = outline("heading 'Post'\n  time 'Monday'\n  image 'Seal'").lines.join(' ');
    assert.match(details, /Monday.*Seal/);
    const choices = outline([
      "combobox 'Shade' value='Last'",
      ...Array.from({ length: 81 }, (_, i) => "  option 'Item " + i + "'"),
      "  option 'Last', selected=True",
      "combobox 'Size' value='Custom'",
      "  option 'Small', disabled",
      "listbox 'Finish'",
      "  option '', selected=True",
      "  option 'Gloss', disabled=True, selected=True",
      "combobox 'Tone' value=''",
    ].join('\n')).lines;
    assert.match(choices[0], /Item 79 \| \[Last\] \| and 1 more$/);
    assert.equal(choices[1], 'combobox "Size" (= Custom) has 1 option: Small (disabled)');
    assert.equal(choices[2], 'listbox "Finish" has 2 options: [(blank)] | [Gloss] (disabled)');
    assert.equal(choices[3], 'combobox "Tone" (= (blank))');
    assert.deepEqual(outline([
      "button 'Go'", "button 'Go'", "heading 'Port'", "  link 'Port'",
      "StaticText '2'", "link 'Dock 2'", "StaticText 'at'", "link 'Status'",
      "row ''", "  cell 'Old'", "    time 'Monday'", "    StaticText 'Old'", "    StaticText 'Extra'",
      "StaticText 'unfinished" + '\\'.repeat(128),
      "textbox 'End' value='" + '\\'.repeat(128),
    ].join('\n')).lines, [
      'button "Go"', 'button "Go"', 'heading "Port"', 'link "Port"',
      '2', 'link "Dock 2"', 'at', 'link "Status"', 'row: Old Monday Extra', 'textbox "End"',
    ]);
    console.log('plain page');
  `, pathToFileURL(join(vendor, 'outline.mjs')).href], { env, encoding: 'utf8', timeout: 3000 });
  expect(report).toContain('plain page');
});

it('draws 45 ids per domain before sampling, independent of file order', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lme-split-'));
  try {
    const input = join(dir, 'questions.jsonl');
    const rows = Array.from({ length: 451 }, (_, i) =>
      JSON.stringify({ id: 'q' + i, domain: i < 240 ? 'web' : 'enterprise' }));
    const split = (...flags: string[]): string[] => JSON.parse(execFileSync(process.execPath, [
      join(vendor, 'dev-split.mjs'), '--questions', input, ...flags,
    ], { encoding: 'utf8' }));
    writeFileSync(input, rows.join('\n'));
    const ids = split();
    expect(new Set(ids).size).toBe(90);
    expect(ids.filter(id => Number(id.slice(1)) < 240)).toHaveLength(45);
    writeFileSync(input, rows.reverse().join('\n'));
    expect(split()).toEqual(ids);
    expect(split('--final').filter(id => !ids.includes(id))).toHaveLength(361);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('frames Python requests as single ASCII lines and returns the child items unchanged', () => {
  execFileSync('python3', ['-B', '-c', String.raw`
import json, subprocess, sys, types
from unittest.mock import patch

class Memory:
    def __init__(self, params):
        self.memory_params = params

def require(ok, reason):
    if not ok:
        raise RuntimeError(reason)

sys.modules['memory_modules.memory'] = types.SimpleNamespace(
    Memory=Memory, MemoryContextItem=dict, require=require)
from agentos_memory import AgentOSMemory

stub = r"""
import json, sys
for line in sys.stdin.buffer:
    row = json.loads(line.decode('ascii'))
    op = row['op']
    result = {'ok': True}
    if op == 'insert':
        result['key'] = 'cached'
    if op == 'query':
        result['items'] = [{'type': 'text', 'value': row['question']}]
    print(json.dumps(result), flush=True)
"""
spawn = subprocess.Popen
with patch('agentos_memory.subprocess.Popen', lambda cmd, **kw: spawn([sys.executable, '-c', stub], **kw)):
    memory = AgentOSMemory({'index': 'offline', 'maxTokens': 100})
    text = 'ice\u2028snow\u2029\ud800\nend'
    memory.insert({'id': 'lake', 'goal': text})
    assert memory.query(text) == [{'type': 'text', 'value': text}]
    memory.close()
    AgentOSMemory.shutdown()
`], { env, cwd: vendor, timeout: 10000 });
});

it('meters the launcher’s reader and judge through refusals, incomplete replies and concurrent calls', () => {
  execFileSync('python3', ['-B', '-c', String.raw`
import asyncio, json, os, sys, tempfile
from pathlib import Path
from types import SimpleNamespace as Box
from unittest.mock import patch

def require(ok, message):
    if not ok:
        raise RuntimeError(message)

class Status(Exception):
    def __init__(self, status):
        self.status_code = status
        self.response = Box(headers={"retry-after": "90"})

class Limited(Status):
    pass

def client(create):
    return Box(chat=Box(completions=Box(create=create)))

def reply(text="ok", count=2):
    return Box(choices=[Box(message=Box(content=text))], usage=Box(prompt_tokens=4, completion_tokens=count))

def request(args, messages):
    return dict(model=run.READER, messages=messages, max_tokens=20000, timeout=args.timeout_seconds,
                extra_body={"top_k": 20})

harness = Box(BadRequestError=Status, build_reader_request=request, create_async_client=lambda *args: client(read),
              extract_text_from_response_message=lambda message: message.content.strip(),
              extract_usage_dict=lambda response: vars(response.usage))
metrics = Box(_create_openai_client=lambda: client(judge))
launcher = Box(METHODS=set())
sys.modules["evaluation"] = Box(harness=harness, run_eval=launcher, qa_eval_metrics=metrics)
sys.modules["data.public_data"] = Box(load_haystack=None, load_questions=None, resolve_question_image=None, write_json=None)
sys.modules["memory_modules.memory"] = Box(register_memory=lambda cls: None, require=require)
sys.modules["agentos_memory"] = Box(AgentOSMemory=Box(memory_type="agentos"))
sys.modules["openai"] = Box(APIConnectionError=ConnectionError, APIStatusError=Status,
                            OpenAIError=Exception, RateLimitError=Limited)
import run

calls = []
async def read(**req):
    assert req["extra_body"] == {"top_k": 20, "provider": {"require_parameters": True}}
    assert req["timeout"] == 600
    calls.append(req)
    result = responses.pop(0)
    if isinstance(result, Exception):
        raise result
    return result

def judge(**req):
    assert req["timeout"] == 600
    return reply(count=0)

async def exercise():
    reader = harness.create_async_client(None, None, None)
    async def ask():
        return await harness.call_reader_model_async(reader, Box(timeout_seconds=600), [])
    with patch.object(asyncio, "sleep") as wait:
        responses.extend([Limited(429), Status(500), Box(choices=[]), reply("  "), reply()])
        assert (await ask())[0] == "ok"
        assert wait.await_args_list[0].args == (65,)
        upper = len(json.dumps(calls[-1])) + 128 + 20000
        assert int(path.read_text()) == (3 * upper + 6) * 1000
        for bad, retained in [(Status(400), False), (reply(count=0), True)]:
            before = int(path.read_text())
            responses.append(bad)
            try:
                await ask()
                assert False
            except RuntimeError as error:
                assert "400" in str(error) or "usage" in str(error)
            assert int(path.read_text()) == before + (upper * 1000 if retained else 0)
    before = int(path.read_text())
    try:
        metrics._create_openai_client().chat.completions.create(model=run.JUDGE, max_completion_tokens=10)
        assert False
    except RuntimeError as error:
        assert "usage" in str(error)
    assert int(path.read_text()) > before

    # Seven large requests fit together. Let one settle before the eighth polls again.
    waiting, resume = asyncio.Event(), asyncio.Event()
    started = []
    gates = [asyncio.Event() for _ in range(8)]
    async def delayed(**request):
        n = request["messages"][0]
        started.append(n)
        await gates[n].wait()
        return reply()
    async def poll(seconds):
        assert seconds == 1
        waiting.set()
        await resume.wait()
    async def large(n):
        return await harness.call_reader_model_async(client(delayed), Box(timeout_seconds=600), [n, "x" * 105000])
    before = int(path.read_text())
    with patch.object(asyncio, "sleep", poll):
        tasks = [asyncio.create_task(large(n)) for n in range(8)]
        await asyncio.wait_for(waiting.wait(), 2)
        assert started == list(range(7))
        gates[5].set()
        await tasks[5]
        resume.set()
        for n in [7, 1, 4, 0, 3, 2, 6]:
            gates[n].set()
            await tasks[n]
    assert int(path.read_text()) == before + 8 * 6000

def main():
    sys.argv = ["evaluation.harness"]
    harness.main()

with tempfile.TemporaryDirectory() as root:
    path = Path(root) / "spend.json"
    prices = {model: dict(promptPer1k=0.001, completionPer1k=0.001) for model in (run.READER, run.JUDGE)}
    os.environ.update(LME_ANSWER_PRICES=json.dumps(prices), LME_SPEND_FILE=str(path),
                      LME_READER_ROUTING='{"require_parameters":true}', READER_BASE_URL="stub",
                      READER_API_KEY="stub", OPENAI_API_KEY="stub")
    responses = []
    launcher.main = main
    def harness_main():
        assert sys.argv[-2:] == ["--timeout-seconds", "600"]
        asyncio.run(exercise())
    harness.main = harness_main
    args = Box(sample=1, max_usd=1, preflight=False, method="agentos_fast", data_root=root, tier="small",
               domain="web", output_dir=root, prompt_build_max_workers=1)
    run.answer(args, ["q"], {"maxTokens": 100}, {"q": []})
`], { env, cwd: vendor, timeout: 10000 });
});
