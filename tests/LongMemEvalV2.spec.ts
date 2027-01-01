import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { expect, it as test } from 'vitest';

const vendor = resolve('vendors/longmemeval-v2');
const installed = existsSync(resolve('vendors/agentos/node_modules/@framers/agentos/package.json'));
if (!installed) console.warn('Skipping LongMemEval-V2 because vendors/agentos is not installed');
const it = test.skipIf(!installed);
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

it('retrieves only inserted evidence, including when checking a named control', () => {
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
    expect(real[0]).toMatch(/^Records of earlier sessions/);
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

it('scores packed sessions as the AgentOS keyword index does', () => {
  const report = execFileSync(process.execPath, ['--input-type=module', '-e', String.raw`
    import assert from 'node:assert/strict';
    const { BM25Index, View, prepareSession } = await import(process.argv[1]);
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
    for (const query of ['amber', 'Cedar, cedar and kelp', 'fjord unknown lagoon', 'unknown']) {
      const expected = new Map(library.search(query, 1000).map(({ id, score }) => [id, score]));
      const actual = view.lexical(query, 1000);
      assert.equal(actual.length, expected.size);
      for (const { n, score } of actual) assert.ok(Math.abs(score - expected.get(ids[n])) < 1e-9);
      assert.ok(actual.every(({ score }, i) => !i || score <= actual[i - 1].score));
      assert.deepEqual(view.lexical(query, 5), actual.slice(0, 5));
    }
    const probe = rows[61];
    const dot = row => row.reduce((sum, value, i) => sum + value * probe[i], 0);
    const expected = rows.map((row, n) => ({ n, score: dot(row) })).sort((a, b) => b.score - a.score).slice(0, 9);
    assert.deepEqual(view.dense(probe, 9).map(({ n }) => n), expected.map(({ n }) => n));
    assert.equal(view.dense(probe, 9)[0].n, 61);
    assert.equal(view.slice(61).id, ids[61]);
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
      'combobox "Grade" options: Coarse | [Fine]',
      'checkbox "Sealed" (not checked)',
      'button "Stamp" (disabled)',
      '## table "Crates"',
      'table columns: Crate | Weight',
      'row: Oak | 40',
      'row: Oak | 40',
    ]);
    assert.ok(names.has('Grade') && names.has('Stamp') && names.has('Oak'));
    assert.equal(readable("click('b17')", elements), 'click button "Stamp"');
    assert.equal(readable("fill('b13', 'Fine')", new Map(), elements), "fill combobox \"Grade\" with 'Fine'");
    assert.equal(readable("click('zz9')", elements), "click('zz9')");
    assert.equal(readable('noop(2000)', elements), 'noop(2000)');
    console.log('plain page');
  `, pathToFileURL(join(vendor, 'outline.mjs')).href], { env, encoding: 'utf8' });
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
