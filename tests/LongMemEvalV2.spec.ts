import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { encode } from 'gpt-tokenizer';
import { expect, it } from 'vitest';

const vendor = resolve('vendors/longmemeval-v2');
const vendorPkg = resolve('vendors/agentos/package.json');
let installed = false;
if (existsSync(resolve('vendors/agentos/node_modules/@framers/agentos/package.json'))) {
  try {
    createRequire(vendorPkg).resolve('@framers/agentos/memory/page-atlas');
    installed = true;
  } catch {
    installed = false;
  }
}
if (process.env.LME_REQUIRE_VENDOR === '1' && !installed) {
  throw new Error('Expected @framers/agentos/memory/page-atlas in vendors/agentos');
}
if (!installed) console.warn('Skipping LongMemEval-V2 server checks because vendors/agentos page-atlas is not installed');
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
    const config = { index: dir, setting: 'evidence', notesModel: 'none' };
    const commands = [
      { op: 'open', view: 'a', config },
      { op: 'open', view: 'b', config: { ...config, maxTokens: 320 } },
      { op: 'insert', view: 'b', trajectory: hidden },
      { op: 'insert', view: 'a', trajectory: sea },
      { op: 'insert', view: 'a', trajectory: wind },
      { op: 'query', view: 'a', question: 'Where is the "Vane pitch" field?' },
      { op: 'query', view: 'b', question: 'Where is CANARY?' },
      { op: 'query', view: 'a', question: 'Where is the `Vane pitch override` field?' },
      { op: 'query', view: 'a', question: 'Is the Tide offset field on the Observatory page?' },
      { op: 'query', view: 'a', question: 'Where is the "Tide offset" field?' },
      { op: 'query', view: 'a', question: 'Which labels have the substring "Van"?' },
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
    // Context items contain no global fixed coaching header; any premise note comes first, then records.
    const firstRecord = (items: string[]) => items.find(item => item.startsWith('['));
    const real = replies[5].items;
    expect(real.join('\n')).not.toMatch(/Records of earlier sessions on these sites/);
    expect(real[0]).toMatch(/^\[P\d+\] page record \(complete outline\)\n/);
    expect(real.every(item => item.endsWith('\n\n'))).toBe(true);
    expect(replies[7].items[0]).toMatch(/\n\n$/);
    expect(firstRecord(real)).toContain('Vane pitch');
    expect(real.join('\n')).not.toMatch(/no page|does not show|CANARY|Vault|\[42\]/i);
    expect(replies[6].items.join('\n')).toContain('CANARY');
    expect(replies[6].items.join('').length).toBeLessThanOrEqual(1024);
    expect(replies[6].items.join('\n')).not.toMatch(/Observatory|Harbour/);
    expect(replies[7].items[0]).toMatch(/No page in memory shows .*Vane pitch override.*Vane pitch.*Observatory/);
    expect(replies[7].items.join('\n')).not.toMatch(/CANARY|Vault/);
    expect(replies[8].items[0]).toMatch(/Observatory.*does not show.*Tide offset.*Harbour/);
    expect(firstRecord(replies[9].items)).toContain('Tide offset');
    const layout = replies[9].items.find(item => item.startsWith('[P') && item.includes('Harbour'));
    expect(layout).toContain('textbox "Tide offset" (= 3, required)');
    expect(layout).not.toContain('[42]');
    expect(layout?.match(/^row: (One|Two) \| Pale$/gm)).toHaveLength(2);
    for (const reply of replies.slice(10, 14)) {
      expect(reply.items.join('\n')).not.toMatch(/no page|does not show/i);
    }
    expect(replies[14].items[0]).toMatch(/No page in memory shows .*Vane”/);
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
    // A reply that ends halfway is asked for again, and the first call may have cost something.
    let cut = 0;
    const held = budget.reserved;
    globalThis.fetch = async () => ++cut === 1 ? new Response('{"usage"') : Response.json({ usage: { prompt_tokens: 1 }, data: [] });
    await request('embeddings', body, budget);
    assert.equal(cut, 2);
    assert.ok(budget.reserved > held);
    // A call that stalls inside a query is given up early and sent again without a pause.
    const limits = [];
    const timeout = AbortSignal.timeout;
    AbortSignal.timeout = ms => { limits.push(ms); return timeout(60_000); };
    globalThis.fetch = async () => { throw new DOMException('slow', 'TimeoutError'); };
    waits.length = 0;
    await assert.rejects(request('chat/completions', { model: 'gpt-6-luna', max_completion_tokens: 9, messages: [] }, budget), /chat\/completions failed: TimeoutError/);
    AbortSignal.timeout = timeout;
    assert.deepEqual(limits, [10_000, 20_000, 45_000, 45_000, 45_000]);
    assert.deepEqual(waits, []);
    // Fast processing costs twice the standard rate, unless the provider answers at standard speed.
    const paid = [];
    for (const tier of ['fast', 'default']) {
      globalThis.fetch = async () => Response.json({ service_tier: tier, usage: { prompt_tokens: 1000, completion_tokens: 100 }, choices: [] });
      const before = budget.spent;
      await request('chat/completions', { model: 'gpt-6-luna', max_completion_tokens: 200, service_tier: 'fast', messages: [] }, budget);
      paid.push(budget.spent - before);
    }
    assert.ok(paid[1] > 0 && Math.abs(paid[0] - 2 * paid[1]) <= 2, paid.join());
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
      view.insert(prepareSession({ key: id, id, docs, pages: [{ title: id, url: id, kind: id, names: [] }] }));
    }
    prepareSession({ key: 'other', id: 'other', pages: [{ title: 'Other', kind: 'other', names: [] }],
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
    assert.equal(view.slice(61, new Map()).id, ids[61]);
    const tied = new View();
    const reference = new BM25Index();
    const docs = ['basalt', 'amber'].map((text, i) => {
      reference.addDocument(String(i), text);
      return { kind: 'page', text, vector: Buffer.from(rows[i].buffer).toString('base64') };
    });
    tied.insert(prepareSession({ key: 'tie', id: 'tie', docs, pages: [{ title: 'Tie', kind: 'tie', names: [] }] }));
    assert.equal(tied.lexical('amber basalt', 1)[0].score, reference.search('amber basalt', 1)[0].score);
    const first = { kind: 'page', id: 'one', text: 'A' };
    const tail = Array.from({ length: 600 }, (_, i) => 'entry_' + (1000 + i)).join(' ');
    const chunks = pack([{ ...first, text: 'a'.repeat(950) + '\n' + tail }], null, 260);
    assert.ok(chunks.every(item => item.value.length <= 1200));
    assert.ok(chunks[0].value.endsWith('a\n'));
    assert.ok(chunks.at(-1).value.endsWith('\n(record cut here)\n\n'));
    console.log('same scores');
  `, pathToFileURL(join(vendor, 'search.mjs')).href], { env, encoding: 'utf8' });
  expect(report).toContain('same scores');
});

it('writes a page once in plain words and names the element an action touched', () => {
  const report = execFileSync(process.execPath, ['--input-type=module', '-e', String.raw`
    import assert from 'node:assert/strict';
    const { identity, outline, readable, stateOf, withoutValue } = await import(process.argv[1]);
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
      '2', 'link "Dock 2"', 'at', 'link "Status"', 'row: Old Monday Extra', 'textbox "End" (empty)',
    ]);
    // A state spoken in the name, a form laid out in one table cell, and the controls in a row of data.
    const form = outline([
      "textbox 'Mandatory - must be populated before Submit Holder'",
      "combobox 'Read only - cannot be modified Type' value='Normal'",
      "textbox 'Crew This field is required.' value='Ada'",
      "row ''", "  cell ''", "    checkbox 'Varnish', checked='false'", "    checkbox 'Wax', checked='true'",
      "row ''", "  cell 'Oak'", "  cell ''", "    button 'Ship'", "    link 'Oak 7'",
    ].join('\n'));
    assert.deepEqual(form.lines, [
      'textbox "Holder" (empty, required)', 'combobox "Type" (= Normal, read only)', 'textbox "Crew" (= Ada, required)',
      'checkbox "Varnish" (not checked)', 'checkbox "Wax" (checked)', 'row: Oak | button "Ship" link "Oak 7"',
    ]);
    assert.deepEqual(form.held, ['button "Ship"']);
    assert.ok(form.names.has('Holder'));
    assert.equal(withoutValue('textbox "Depth" (= 3 (low), required)'), 'textbox "Depth" (required)');
    assert.equal(identity('combobox "Berth" (changed) has 2 options: None | [Berth 40021]'), identity('combobox "Berth" has 2 options: [None] | Berth 90022'));
    assert.equal(identity('link "12 notes"'), identity('link "9 notes"'));
    assert.notEqual(identity('radio "250 cm"'), identity('radio "400 cm"'));
    assert.equal(stateOf('combobox "State" has 2 options: New | [Open]'), '[Open]');
    console.log('plain page');
  `, pathToFileURL(join(vendor, 'outline.mjs')).href], { env, encoding: 'utf8', timeout: 3000 });
  expect(report).toContain('plain page');
});

serverTest('merges every recording of a page into one record', () => {
  execFileSync(process.execPath, ['--input-type=module', '-e', String.raw`
    import assert from 'node:assert/strict';
    const { sliceSession } = await import(process.argv[1]);
    const { Atlas, outlinesOf } = await import(process.argv[2]);
    const { identity } = await import(process.argv[3]);
    // Like the library's tokenizer, it drops the words that carry no meaning.
    const atlas = new Atlas(text => text.toLowerCase().match(/\w+/g).filter(word => !/^(?:of|the|do|is|and|which|these|can)$/.test(word)));
    const form = (name, menu = '') => "RootWebArea '" + name + " | Permit | Depot'" +
      "\n  LabelText ''\n    StaticText '\\uf1dd'\n    StaticText 'Holder'" +
      "\n  textbox '\\uf1ddHolder'\n  textbox 'Berth' value='4'\n  LabelText ''\n    StaticText 'Zone *'\n  combobox 'East'" +
      "\n  [9] button 'Sort'" + menu;
    const add = (id, states) => {
      const { docs, pages } = sliceSession({ id, goal: 'Renew', outcome: 'done', states });
      atlas.insert({ id, outlines: outlinesOf(docs), read: position => docs[position],
        recorded: pages.map(page => ({ ...page, lines: page.lines.map(([line, after]) => [line, after, identity(line)]) })) });
    };
    // A menu is open on the second step, and the other session shows another holder's form.
    add('one', [
      { step: 0, url: 'https://depot14.test/permit.do?id=7', accessibility_tree: form('Ada') },
      { step: 1, url: 'https://depot14.test/permit.do?id=7', action: "click('9')",
        accessibility_tree: form('Ada', "\n  menu 'Sort'\n    menuitem 'Newest'\n    menuitem 'Oldest'") },
    ]);
    add('two', [{ step: 0, url: 'https://depot15.test/permit.do?id=8', accessibility_tree: form('Bo') }]);
    add('three', [{ step: 0, url: 'https://depot15.test/berths.do', accessibility_tree: "RootWebArea 'Berths | Depot'\n  heading 'Berths'" }]);
    assert.equal(atlas.pages.length, 2);
    const [[page]] = atlas.named('Which field of the permits form is marked?');
    const text = atlas.record(page);
    assert.match(text, /Recorded in 2 sessions/);
    assert.match(atlas.title(page), /^Permit \| Depot, for example "(Ada|Bo) \| Permit \| Depot"/);
    assert.match(text, /textbox "Holder" \(empty, marked with an icon\)/);
    assert.match(text, /combobox "East" labelled "Zone \*"/);
    assert.match(text, /\nFields in the outline: 3\. Required: 1 \(Zone \*\), and by the icon before the name 1 \(Holder\)\.\n/);
    const { pages } = sliceSession({ id: 'locks', goal: 'Close', outcome: 'done', states: ['', ', disabled=True'].map((lock, step) => ({
      step, url: 'https://depot14.test/gate.do', accessibility_tree: "RootWebArea 'Gate | Depot'\n  button 'Open'" + lock })) });
    assert.deepEqual(pages[0].lines.map(([line]) => line), ['button "Open"', 'button "Open" (disabled)']);
    // The open menu stays out of the outline and is listed under the click that opened it.
    const [outline, extras] = text.split('\nAlso seen on ');
    assert.doesNotMatch(outline, /Newest/);
    assert.match(extras, /After click button "Sort": .*menuitem "Newest" ; menuitem "Oldest"/);
    assert.match(atlas.list(), /^P1 \| Permit .* \| 2$/m);
    // A page can have more controls than are kept. Then its record does not claim to be whole.
    const word = i => [...String(i)].map(digit => 'zyxwvutsrq'[digit]).join('');
    add('four', [{ step: 0, url: 'https://depot15.test/index.do', accessibility_tree: "RootWebArea 'Index | Depot'" +
      Array.from({ length: 430 }, (_, i) => "\n  link 'Berth " + word(i) + "'").join('') }]);
    assert.match(atlas.record(atlas.named('The index page?')[0][0]), /at least 30 more controls than are kept for a page, so this list is not complete\)$/);
    assert.doesNotMatch(text, /left out|not complete/);
    // Each page of a list is looked up by itself, whatever stands around the names.
    const ids = question => atlas.named(question).map(pages => pages[0].id);
    assert.deepEqual(ids('Which of these pages (permit/berths) can sort?'), ['P1', 'P2']);
    assert.deepEqual(ids('Do the Berths and Permits lists differ?'), ['P2', 'P1']);
    assert.deepEqual(ids('Which color is the harbour?'), []);
  `, ...['slices.mjs', 'atlas.mjs', 'outline.mjs'].map(file => pathToFileURL(join(vendor, file)).href)], { env });
});

serverTest('compares sibling pages and the states of one page, and keeps the header of a site once', () => {
  execFileSync(process.execPath, ['--input-type=module', '-e', String.raw`
    import assert from 'node:assert/strict';
    const { Atlas, outlinesOf } = await import(process.argv[1]);
    const { identity } = await import(process.argv[2]);
    const words = text => text.toLowerCase().match(/\w+/g) ?? [];
    // Recordings of pages in one session: the lines each shows on arrival, and what a click brought up.
    const visit = (atlas, id, pages) => atlas.insert({
      id,
      outlines: outlinesOf(pages.map(({ address, name, lines }, step) => ({ kind: 'layout', step, page: 'club.test/' + address,
        text: 'Step ' + step + ' · ' + name + ' | Club (https://club.test/' + address + ')\nPage layout, top to bottom:\n' + lines.join('\n') }))),
      recorded: pages.map(({ address, name, lines, later = [] }) => ({ kind: 'club.test/' + address, title: name + ' | Club', url: 'https://club.test/' + address,
        lines: [...lines.map(line => [line, null, identity(line)]), ...later.map(line => [line, 'click button "More"', identity(line)])] })),
    });
    const atlas = new Atlas(words);
    // Every page of the club has the same header.
    const add = (id, address, name, own, later) => visit(atlas, id, [{ address, name, lines: ['link "Clubhouse"', ...own], later }]);
    const shared = ['link "Matches"', 'link "Trophies"', 'button "Follow"', 'button "Report"', 'textbox "Note"'];
    const post = word => Array.from({ length: 6 }, (_, i) => 'link "' + word + ' ' + 'abcdef'[i] + '"');
    const [mate, skipper] = ['[Mate] | Skipper', 'Mate | [Skipper]'].map(ranks => 'combobox "Rank" (required) has 2 options: ' + ranks);
    add('a', 'member/ada', 'Ada', [...shared, mate, ...post('Rowing'), 'button "Retire member"']);
    add('b', 'member/bo', 'Bo', [...shared.map(line => line === 'button "Report"' ? line + ' (disabled)' : line), skipper, ...post('Chess')]);
    add('c', 'member/cy', 'Cy', [...shared, mate, ...post('Golf')], ['button "Retire member"']);
    // One address, a saved form and an empty one. They tie, so the newest recording gives the outline.
    add('e', 'invoice', 'Invoice', ['textbox "Payee" (= Ada, read only)', 'button "Void"', 'button "Print"', 'button "Duplicate"', 'tab "History"']);
    add('d', 'invoice', 'Invoice', ['textbox "Payee" (empty, required)', 'textbox "Amount" (empty)', 'combobox "Currency" (= EUR, read only)', 'button "Submit"', 'button "Reset"']);
    // One address, two things for sale.
    const sale = ['button "Order"', 'button "Keep"', 'combobox "Quantity"', 'heading "Price"'];
    add('f', 'item', 'Oars', [...sale, 'checkbox "Varnish" (not checked)', 'radio "1000 mm"']);
    add('g', 'item', 'Hull', [...sale, 'radio "2000 mm"'], ['button "Engrave"']);
    // A tab with the name of a link in the header.
    add('h', 'rota', 'Rota', ['link "Clubhouse"', 'link "Week"']);
    // A header is told from a sidebar only on a site with a dozen pages.
    for (const name of ['Tides', 'Boats', 'Coaches', 'Keys', 'Lockers', 'Ropes', 'Sails']) add(name, name.toLowerCase(), name, ['heading "' + name + '"']);
    // The gate shows none of the header.
    visit(atlas, 'gate', [{ address: 'gate', name: 'Gate', lines: ['textbox "Code"', 'button "Enter"'] }]);

    const names = Object.fromEntries(atlas.pages.slice(0, 7).map(page => [atlas.title(page), page.id]));
    assert.deepEqual(names, { 'Ada | Club': 'P1', 'Bo | Club': 'P2', 'Cy | Club': 'P3', 'Invoice | Club': 'P4', 'Oars | Club': 'P5', 'Hull | Club': 'P6', 'Rota | Club': 'P7' });
    assert.equal(atlas.at('club.test/item', 'Hull | Club').id, 'P6');

    // What each member posted hides neither that the pages are alike nor whose page has more.
    const [members, items] = atlas.kinds().map(kind => atlas.kindRecord(kind));
    assert.match(members, /3 pages of one kind under club\.test\/member\/\nP1 Ada \| Club\nP2 Bo \| Club\nP3 Cy \| Club\nOn all of them: /);
    for (const line of shared) assert.ok(members.match(/On all of them: (.*)/)[1].includes(line), line);
    assert.match(members, /button "Report" \(not in the same state on all\)/);
    assert.match(members, /combobox "Rank" \(required on all\) has 2 options: Mate \| Skipper/);
    assert.match(members, /\nOnly on P1 \(1 of 3\), and after an action on P3: button "Retire member"/);
    // Two lengths are two choices, and each item keeps its own.
    assert.match(items, /2 pages of one kind under club\.test\/item\n[^]*\nOnly on P5 \(1 of 2\): checkbox "Varnish" \(not checked\) ; radio "1000 mm"\nOnly on P6 \(1 of 2\): radio "2000 mm"\nOnly after an action on P6: button "Engrave"$/);

    const [first, other] = atlas.record(atlas.find('P4')).split('Another state of this page');
    assert.match(first, /Recorded in 2 sessions/);
    assert.match(first, /Fields in the outline: 3\. Required: 1 \(Payee\)\. Read only or disabled: 1 \(Currency\)\./);
    assert.match(first, /button "Submit"/);
    assert.match(other, /session e, step 0\)\nalso has: button "Void" ; .*tab "History"\ndoes not have: .*button "Submit"/);
    assert.match(other, /\nNot in the same state in all recordings: textbox "Payee" read only or required$/);

    assert.doesNotMatch(first + other + members, /Clubhouse/);
    assert.match(first, /without the header and menu of S1/);
    assert.match(atlas.siteRecord(atlas.findSite('S1')), /15 recorded pages[^\n]*\nlink "Clubhouse"$/);
    assert.equal(atlas.record(atlas.find('P7')).match(/link "Clubhouse"/g).length, 1);
    assert.match(atlas.record(atlas.find('P15')), /^Page P15 · Gate [^]*step 0\):\ntextbox "Code"\nbutton "Enter"$/);
    assert.match(atlas.list(), /^S1 \| .*\nK1 \| 3 pages of one kind, such as Ada \| Club \| P1 P2 P3 \|/);

    // Members share one address here, and only their names tell them apart. The digits belong to them.
    const crew = new Atlas(words);
    for (const name of ['Tides', 'Boats', 'Coaches', 'Keys', 'Lockers']) visit(crew, name, [{ address: name.toLowerCase(), name, lines: ['heading "' + name + '"'] }]);
    for (const name of ['skipper136', 'mate288']) visit(crew, name, [{ address: 'member/#', name, lines: [...shared, 'heading "' + name + '"'] }]);
    assert.deepEqual(crew.pages.slice(5).map(page => crew.title(page)), ['skipper136 | Club', 'mate288 | Club']);
    assert.equal(crew.named('Does the mate288 page differ?')[0][0].id, 'P7');

    // A link of the header that one page shows only behind a menu is listed there.
    const shy = new Atlas(words);
    const header = ['link "Clubhouse"', 'link "Notices"', 'link "Ferry"'];
    for (const room of 'abcdefghijkl') visit(shy, room, [{ address: 'room/' + room, name: 'Room ' + room, lines: [...header, 'heading "' + room + '"'] }]);
    visit(shy, 'm', [{ address: 'room/m', name: 'Room m', lines: [header[0], header[1], 'button "More"'], later: [header[2]] }]);
    const behind = shy.record(shy.find('P13'));
    assert.match(behind, /without the header and menu of S1, of which it lacks link "ferry"/);
    assert.match(behind, /\nAfter click button "More": link "Ferry"$/);

    // One report under four filters fills a session. Its table is no part of a header.
    const one = new Atlas(words);
    const lines = ['button "Filter"', 'table columns: Item | Shelf'];
    visit(one, 's', ['a', 'b', 'c', 'd'].map(filter => ({ address: 'stock/' + filter, name: 'Stock', lines })));
    for (const line of lines) assert.ok(one.record(one.find('P1')).includes(line), line);

    // A page with four hundred posts keeps the sidebar at its end, and says what it leaves out.
    const posts = Array.from({ length: 400 }, (_, i) => ['link "A tale of ' + i + ' ships and their crews"', 'button "Cheer"']).flat();
    visit(one, 't', [{ address: 'board', name: 'Board', lines: [...posts, 'heading "Tools"', 'link "Rename board"'] }]);
    const [outlined] = one.record(one.find('P5')).split('\nAlso seen on ');
    assert.match(outlined, /A tale of 0 ships[^]*lines left out here\)[^]*heading "Tools"\nlink "Rename board"\n\(397 repeats of these lines left out(?: here)?\)/);
    assert.equal(outlined.match(/button "Cheer"/g).length, 3);

    // A menu too long for the record is still named, with the number of its entries.
    const entries = Array.from({ length: 300 }, (_, i) => 'menuitem "Entry ' + 'abcdefghij'[i % 10] + 'klmnopqrst'[(i / 10 | 0) % 10] + 'uvw'[i / 100 | 0] + ' of a menu with long names"');
    visit(one, 'u', [{ address: 'menus', name: 'Menus', lines: ['button "More"'], later: entries }]);
    const entriesIn = record => record.match(/menuitem "/g).length;
    assert.match(one.record(one.find('P6')), /\nAfter click button "More": menuitem .* ; and \d+ more, left out here$/);
    assert.ok(entriesIn(one.record(one.find('P6'), { said: one.words('What does the More menu offer?') })) > 2 * entriesIn(one.record(one.find('P6'))));
  `, ...['atlas.mjs', 'outline.mjs'].map(file => pathToFileURL(join(vendor, file)).href)], { env });
});

serverTest('looks up every page a question names, though other pages say those words far more often', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lme-crowd-'));
  try {
    const grid = (id: string, title: string, body: string) => ({
      id, goal: 'Tidy the harbour', outcome: 'success',
      states: [{ step: 0, url: 'https://example.test/' + title.toLowerCase().replace(' ', '-'),
        accessibility_tree: `RootWebArea '${title}'\n  heading '${title}'\n${body}` }],
    });
    const letters = [...'abcdefghijklmnopqrstuvwxyz'];
    const rows = [
      ...letters.map(letter => grid('b' + letter, 'Berths', `  button 'Export'\n  textbox 'Search ${letter}'`)),
      // Thirty notes that only mention them would fill the evidence.
      ...letters.map(letter => grid('n' + letter, 'Note ' + letter, "  StaticText 'crews lists crews lists crews lists crews lists'")),
      grid('p', 'Crews', "  button 'Add a sailor'"), grid('q', 'Lists', "  button 'Add a row'"),
    ];
    const input = join(dir, 'sessions.jsonl');
    writeFileSync(input, rows.map(row => JSON.stringify(row)).join('\n'));
    execFileSync(process.execPath, [join(vendor, 'build-index.mjs'), '--input', input,
      '--index', dir, '--notes-model', 'none', '--max-usd', '0'], { env });
    const commands = [
      { op: 'open', view: 'v', config: { index: dir, setting: 'fast', briefModel: 'none', notesModel: 'none' } },
      ...rows.map(trajectory => ({ op: 'insert', view: 'v', trajectory })),
      { op: 'query', view: 'v', question: 'Which of the Berths, Crews and Lists grids can be exported?' },
      { op: 'close', view: 'v' },
    ];
    const stdout = execFileSync(process.execPath, [join(vendor, 'server.mjs')], {
      env, encoding: 'utf8', input: commands.map(row => JSON.stringify(row)).join('\n') + '\n',
    });
    const text = JSON.parse(stdout.trim().split('\n').at(-2)!).items.map((item: { value: string }) => item.value).join('');
    expect(text).toMatch(/Page P\d+ · Berths [^\n]* · Recorded in 26 sessions/);
    expect(text).toMatch(/Page P\d+ · Crews /);
    expect(text).toMatch(/Page P\d+ · Lists /);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

serverTest('gives a long session no more than its share', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lme-share-'));
  try {
    const voyage = (id: string, thoughts: string[]) => ({
      id, goal: 'Sail', outcome: 'success', states: thoughts.map((thought, step) => ({
        step, url: `https://example.test/${id}/${'abcdefghijklmnopqrst'[step]}`, thought,
        accessibility_tree: `RootWebArea 'Chart ${id} ${'abcdefghijklmnopqrst'[step]}'\n  heading 'Chart'` })),
    });
    const rows = [
      voyage('long', Array.from({ length: 20 }, () => 'anchor anchor anchor anchor anchor')),
      ...['Oslo', 'Lima', 'Cork'].map(port => voyage(port, ['Drop the anchor near ' + port + ' before the evening tide comes in from the sea'])),
    ];
    const input = join(dir, 'sessions.jsonl');
    writeFileSync(input, rows.map(row => JSON.stringify(row)).join('\n'));
    execFileSync(process.execPath, [join(vendor, 'build-index.mjs'), '--input', input,
      '--index', dir, '--notes-model', 'none', '--max-usd', '0'], { env });
    const commands = [
      { op: 'open', view: 'v', config: { index: dir, setting: 'fast', briefModel: 'none', candidates: 8, reranked: 8, notesModel: 'none' } },
      ...rows.map(trajectory => ({ op: 'insert', view: 'v', trajectory })),
      { op: 'query', view: 'v', question: 'Where was the anchor dropped?' },
    ];
    const stdout = execFileSync(process.execPath, [join(vendor, 'server.mjs')], {
      env, encoding: 'utf8', input: commands.map(row => JSON.stringify(row)).join('\n') + '\n',
    });
    const text = JSON.parse(stdout.trim().split('\n').at(-1)!).items.map((item: { value: string }) => item.value).join('');
    for (const port of ['Oslo', 'Lima', 'Cork']) expect(text).toContain('anchor near ' + port);
    expect(text.match(/^\[long\/\d+\]/gm)?.length).toBeLessThanOrEqual(3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

serverTest('reports a missing control beside a page with more controls than a record keeps', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lme-capped-'));
  try {
    const wall = session('wall', 'Wall', 'Search the wall');
    // Names that differ in letters, because digits do not tell two controls apart.
    const tile = (i: number) => 'Tile ' + String.fromCharCode(97 + (i % 26), 97 + Math.floor(i / 26)) + ' of the wall';
    wall.states[0].accessibility_tree += Array.from({ length: 450 }, (_, i) => `\n  link '${tile(i)}'`).join('');
    const rows = [session('wind', 'Observatory', 'Vane pitch'), wall];
    const input = join(dir, 'sessions.jsonl');
    writeFileSync(input, rows.map(row => JSON.stringify(row)).join('\n'));
    execFileSync(process.execPath, [join(vendor, 'build-index.mjs'), '--input', input,
      '--index', dir, '--notes-model', 'none', '--max-usd', '0'], { env });
    const commands = [
      { op: 'open', view: 'v', config: { index: dir, setting: 'evidence', notesModel: 'none' } },
      ...rows.map(trajectory => ({ op: 'insert', view: 'v', trajectory })),
      { op: 'query', view: 'v', question: 'Where is the "Vane pitch override" field?' },
      { op: 'query', view: 'v', question: 'Where is the "' + tile(449) + '" link?' },
    ];
    const [missing, last] = execFileSync(process.execPath, [join(vendor, 'server.mjs')], {
      env, encoding: 'utf8', input: commands.map(row => JSON.stringify(row)).join('\n') + '\n',
    }).trim().split('\n').slice(-2).map(line => JSON.parse(line).items.map((item: { value: string }) => item.value).join(''));
    expect(missing).toMatch(/^No page in memory shows “Vane pitch override”/);
    // The last of the 450 links is beyond what a record keeps, and its name is known all the same.
    expect(last).not.toMatch(/No page in memory/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

serverTest('keeps what only one recording of a page shows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lme-beside-'));
  try {
    const notice = (id: string, text: string) => ({ id, goal: 'Pay', outcome: 'success', states: [{
      step: 0, url: 'https://example.test/status', accessibility_tree: `RootWebArea 'Status'\n  heading 'Status'\n  button 'Refresh'\n  StaticText '${text}'` }] });
    const rows = [notice('noon', 'Payment pending since breakfast'), notice('dusk', 'Payment failed because of frost')];
    const input = join(dir, 'sessions.jsonl');
    writeFileSync(input, rows.map(row => JSON.stringify(row)).join('\n'));
    execFileSync(process.execPath, [join(vendor, 'build-index.mjs'), '--input', input,
      '--index', dir, '--notes-model', 'none', '--max-usd', '0'], { env });
    const commands = [
      { op: 'open', view: 'v', config: { index: dir, setting: 'fast', briefModel: 'none', notesModel: 'none' } },
      ...rows.map(trajectory => ({ op: 'insert', view: 'v', trajectory })),
      { op: 'query', view: 'v', question: 'What does the status page say about frost?' },
      { op: 'query', view: 'v', question: 'What does the status page say about breakfast?' },
    ];
    const replies = execFileSync(process.execPath, [join(vendor, 'server.mjs')], {
      env, encoding: 'utf8', input: commands.map(row => JSON.stringify(row)).join('\n') + '\n',
    }).trim().split('\n').slice(-2).map(line => JSON.parse(line).items.map((item: { value: string }) => item.value).join(''));
    // The record shows the outline of one of the two. The other one's notice is added when a question asks for it.
    expect(replies[0].match(/^\[P1\] page record \(complete outline\)\n[^[]*/m)?.[0]).toContain('Payment failed because of frost');
    expect(replies[1].match(/^\[P1\] page record \(complete outline\)\n[^[]*/m)?.[0]).toContain('Payment pending since breakfast');
    expect(replies.join('')).toMatch(/From other matched recordings of Status \(P1\)\nSession \w+, step 0 showed: Payment/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

serverTest('keeps the matched lines of a cited record that is too long', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lme-cited-'));
  try {
    const notice = (id: string, text: string, offices: string) => ({ id, goal: 'Pay', outcome: 'success', states: [{
      step: 0, url: 'https://example.test/status', accessibility_tree: `RootWebArea 'Status'\n  heading 'Status'\n` +
        offices.split(' ').map(office => `  button '${office} office gets ${'a copy of the receipt and '.repeat(4)}a stamp'\n`).join('') + `  StaticText '${text}'` }] });
    const rows = [
      notice('dusk', 'Payment failed because of frost', 'Inlet Jetty Kelp Lagoon Marsh North Ocean Pier'),
      // The two tie, so the newest recording gives the outline.
      notice('noon', 'Payment pending since breakfast', 'Amber Basalt Cedar Delta Ember Fjord Glade Harbor'),
    ];
    const input = join(dir, 'sessions.jsonl');
    const stub = join(dir, 'model.mjs');
    writeFileSync(input, rows.map(row => JSON.stringify(row)).join('\n'));
    writeFileSync(stub, String.raw`
      const usage = { prompt_tokens: 20, completion_tokens: 5 };
      globalThis.fetch = async (url, options) => Response.json(url.endsWith('/embeddings')
        ? { usage, data: JSON.parse(options.body).input.map((_, index) => ({ index, embedding: Array(256).fill(1) })) }
        : { usage, choices: [{ finish_reason: 'stop', message: { content: 'Seen on [P1].\nSupported answer: It failed' } }] });
    `);
    const paid = { ...env, LME_FAKE: '0', OPENAI_API_KEY: 'stub', LME_MAX_USD: '5', LME_TRACE_FILE: '' };
    execFileSync(process.execPath, ['--import', stub, join(vendor, 'build-index.mjs'), '--input', input,
      '--index', dir, '--notes-model', 'none', '--max-usd', '1'], { env: paid });
    const commands = [
      { op: 'open', view: 'v', config: { index: dir, setting: 'balanced', maxTokens: 900, notesModel: 'none' } },
      ...rows.map(trajectory => ({ op: 'insert', view: 'v', trajectory })),
      { op: 'query', view: 'v', question: 'What does the status page say about frost?' },
    ];
    const stdout = execFileSync(process.execPath, ['--import', stub, join(vendor, 'server.mjs')], {
      env: paid, encoding: 'utf8', input: commands.map(row => JSON.stringify(row)).join('\n') + '\n',
    });
    const text = JSON.parse(stdout.trim().split('\n').at(-1)!).items.map((item: { value: string }) => item.value).join('');
    // The outline gives way, and what the search found in the other recording stays.
    expect(text).toMatch(/^## Support Analysis\nSeen on \[P1\]\.\nSupported answer: It failed\n\n\[P1\] page record \(excerpt\)\nPage P1 · Status [^]*\n\(record cut here\)\nFrom other matched recordings of Status \(P1\)\nSession dusk, step 0 showed: Payment failed because of frost/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

serverTest('goes on without a brief, and stops when too many queries have none', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lme-outage-'));
  try {
    const input = join(dir, 'sessions.jsonl');
    const stub = join(dir, 'model.mjs');
    const wind = session('wind', 'Observatory', 'Vane pitch');
    writeFileSync(input, JSON.stringify(wind));
    // The provider refuses every "refused" question but the tenth. Of three "away" questions it has no
    // vectors for the first, no brief for the second and all for the third. Nothing waits between two calls.
    writeFileSync(stub, String.raw`
      Math.random = () => 0;
      const usage = { prompt_tokens: 20, completion_tokens: 5 };
      globalThis.fetch = async (url, options) => {
        const [, kind, number] = options.body.match(/(refused|away) (\d+)/) ?? [];
        const embedding = url.endsWith('/embeddings');
        if (kind === 'refused' && !embedding && number !== '10') return Response.json({ error: { code: 'invalid_prompt' } }, { status: 400 });
        if (kind === 'away' && number % 3 === (embedding ? 1 : 2)) return new Response(null, { status: 429, headers: { 'retry-after': '0' } });
        return Response.json(embedding
          ? { usage, data: JSON.parse(options.body).input.map((_, index) => ({ index, embedding: Array(256).fill(1) })) }
          : { usage, choices: [{ finish_reason: 'stop', message: { content: 'Supported answer: Vane pitch' } }] });
      };
    `);
    const paid = { ...env, LME_FAKE: '0', OPENAI_API_KEY: 'stub', LME_MAX_USD: '5', LME_TRACE_FILE: '' };
    execFileSync(process.execPath, ['--import', stub, join(vendor, 'build-index.mjs'), '--input', input,
      '--index', dir, '--notes-model', 'none', '--max-usd', '1'], { env: paid });
    const ask = (kind: string) => {
      const commands = [
        { op: 'open', view: 'v', config: { index: dir, setting: 'balanced', notesModel: 'none' } },
        { op: 'insert', view: 'v', trajectory: wind },
        ...Array.from({ length: 30 }, (_, i) => ({ op: 'query', view: 'v', question: 'Which field is meant by ' + kind + ' ' + (i + 1) + '?' })),
      ];
      const { status, stdout } = spawnSync(process.execPath, ['--import', stub, join(vendor, 'server.mjs')], {
        env: paid, encoding: 'utf8', input: commands.map(row => JSON.stringify(row)).join('\n') + '\n',
      });
      expect(status).toBe(1);
      const replies = stdout.trim().split('\n').map(line => JSON.parse(line));
      const answered: string[] = replies.filter(({ items }) => items).map(({ items }) => items.map((item: { value: string }) => item.value).join(''));
      for (const text of answered) expect(text).toContain('textbox "Vane pitch"');
      return { briefs: answered.map(text => text.includes('## Support Analysis')), error: replies.at(-1).error };
    };
    // Nine refusals, a brief, and nine more. A refusal is no outage, so only the tenth in a row ends it.
    const refused = ask('refused');
    expect(refused.briefs).toEqual(Array.from({ length: 19 }, (_, i) => i === 9));
    expect(refused.error).toBe('Ten queries in a row had no vectors or no brief');
    // Two of three are lost to the outage, so the twelfth is question 17. Without vectors there is a brief.
    const away = ask('away');
    expect(away.briefs).toEqual(Array.from({ length: 16 }, (_, i) => i % 3 !== 1));
    expect(away.error).toBe('Twelve queries lost their vectors or their brief to outages');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

serverTest('lets the writer of a brief open pages and search, then puts what it cites first', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lme-brief-'));
  try {
    const input = join(dir, 'sessions.jsonl');
    const stub = join(dir, 'model.mjs');
    const log = join(dir, 'requests.jsonl');
    const picture = join(dir, 'page.png');
    writeFileSync(picture, 'pixels');
    const rows = [session('wind', 'Observatory', 'Vane pitch'), session('sea', 'Harbour', 'Tide offset')];
    writeFileSync(input, rows.map(row => JSON.stringify(row)).join('\n'));
    writeFileSync(stub, String.raw`
      import { appendFileSync } from 'node:fs';
      let turn = 0;
      const usage = { prompt_tokens: 20, completion_tokens: 5 };
      const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: args } });
      globalThis.fetch = async (url, options) => {
        const body = JSON.parse(options.body);
        if (url.endsWith('/embeddings')) return Response.json({ usage,
          data: body.input.map((_, index) => ({ index, embedding: Array(256).fill(1) })) });
        appendFileSync(process.env.STUB_LOG, options.body + '\n');
        if (++turn === 2) return Response.json({ error: { code: 'too_long', message: 'CANARY' } }, { status: 400 });
        if (turn > 5) return new Response(null, { status: 429, headers: { 'retry-after': '0' } });
        const message = turn === 1 ? { content: null, tool_calls: [
          call('a', 'open_pages', '{"pages":["P2","P99"]}'), call('b', 'search', '{"queries":["Vane pitch"]}'),
          call('c', 'open_session', '{"session":"wind","from":0,"to":0}'), call('d', 'search', 'not json'),
          call('e', 'search', '{"queries":"Tide offset"}'), call('f', 'open_pages', '{"pages":[null,""]}'),
        ] } : turn === 3
          ? { content: 'The Harbour page lists "Tide offset" and "Phantom control" [P2] alongside Priority P1.\nUnresolved: Only the arrival state was recorded.' }
          : turn === 4
            ? { content: 'ready' }
            : { content: 'The Harbour page lists "Tide offset" [P2].\nSupported answer: Tide offset' };
        return Response.json({ usage, choices: [{ finish_reason: 'stop', message }] });
      };
    `);
    const paid = { ...env, LME_FAKE: '0', OPENAI_API_KEY: 'stub', STUB_LOG: log, LME_MAX_USD: '5', LME_TRACE_FILE: join(dir, 'trace.jsonl') };
    execFileSync(process.execPath, ['--import', stub, join(vendor, 'build-index.mjs'), '--input', input,
      '--index', dir, '--notes-model', 'none', '--max-usd', '1'], { env: paid });
    const commands = [
      { op: 'open', view: 'v', config: { index: dir, setting: 'balanced', candidates: 2, notesModel: 'none',
        briefRounds: 2, briefLook: 'none', briefTokens: 80000, briefLast: 50000 } },
      ...rows.map(trajectory => ({ op: 'insert', view: 'v', trajectory })),
      { op: 'query', view: 'v', question: 'Which field does the harbour page have?' },
      { op: 'close', view: 'v' },
      { op: 'open', view: 'w', config: { index: dir, setting: 'balanced', notesModel: 'none' } },
      ...rows.map(trajectory => ({ op: 'insert', view: 'w', trajectory })),
      { op: 'query', view: 'w', question: 'Which field does the picture show?', image: picture },
      { op: 'query', view: 'w', question: 'Which field does the harbour page have?' },
      { op: 'close', view: 'w' },
    ];
    const stdout = execFileSync(process.execPath, ['--import', stub, join(vendor, 'server.mjs')], {
      env: paid, encoding: 'utf8', input: commands.map(row => JSON.stringify(row)).join('\n') + '\n',
    });
    const replies = stdout.trim().split('\n').map(line => JSON.parse(line)).filter(({ items }) => items);
    const items: string[] = replies[0].items.map((item: { value: string }) => item.value);
    // Unresolved output is preserved directly without a second forced settle() call, and fabricated quotes are stripped.
    expect(items[0]).toContain('## Support Analysis');
    expect(items[0]).toContain('"Tide offset"');
    expect(items[0]).toContain('Phantom control (unverified quote)');
    expect(items[0]).not.toContain('"Phantom control"');
    expect(items[0]).toContain('Unresolved: Only the arrival state was recorded.');
    expect(items.find(item => item.startsWith('['))).toMatch(/^\[P2\] page record \(complete outline\)\nPage P2 · Harbour/);
    const sent = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const requests = sent.slice(0, 3);
    // 3 calls for view v + 2 calls for view w deictic image query 1 (promoted to 1 lookup round + final brief) + 5 attempts on 429 for view w query 2 = 10.
    expect(sent).toHaveLength(10);
    expect(sent[3].service_tier).toBeUndefined();
    const last = replies[2].items.map((item: { value: string }) => item.value).join('');
    expect(last).toContain('textbox "Tide offset"');
    expect(last).not.toContain('## Support Analysis');
    // A deictic screenshot query on 0-round balanced promotes to 1 fast lookup round with the page list.
    expect(sent[3].tools).toBeDefined();
    expect(sent[3].reasoning_effort).toBe('none');
    expect(sent[3].messages[1].content[0].text).toContain('Page list (id | title | address | sessions that recorded it)');
    expect(sent[3].messages[1].content[1].image_url.url).toBe('data:image/png;base64,' + Buffer.from('pixels').toString('base64'));
    expect(sent[4].tools).toBeUndefined();
    expect(sent[4].reasoning_effort).toBe('low');
    expect(sent[4].messages[1].content[1].image_url.url).toBe('data:image/png;base64,' + Buffer.from('pixels').toString('base64'));
    expect(replies[1].items.map((item: { value: string }) => item.value).join('')).toContain('Supported answer: Tide offset');
    // The second request is refused. The analysis is then asked for once without further lookups or forced retry.
    expect(requests.map(({ tool_choice }) => tool_choice)).toEqual(['auto', 'auto', undefined]);
    expect(requests.map(({ reasoning_effort }) => reasoning_effort)).toEqual(['none', 'none', 'low']);
    // It is a request of its own: the records asked for first, and nothing of the search.
    expect(requests[2].messages.map(({ role }: { role: string }) => role)).toEqual(['system', 'user']);
    expect(requests[2].messages[1].content[0].text).toMatch(/^Records, the ones looked up for the question first\n\n\[P2\] page record \(complete outline\)\n/);
    expect(JSON.stringify(requests[2].messages)).not.toMatch(/the word ready|open_pages|indirect evidence/i);
    expect(requests[0].messages[1].content[0].text).toMatch(/P1 \| Observatory .*\nP2 \| Harbour/);
    const answers = requests[1].messages.slice(3);
    expect(answers.map((message: { tool_call_id: string }) => message.tool_call_id)).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    // What the first request already showed is named and not repeated.
    expect(answers[0].content).toContain('Already shown above: P2');
    // The first reading held two records of one page. The search and the opened session bring the other.
    expect(requests[0].messages[1].content[0].text).not.toContain('textbox "Vane pitch"');
    expect(answers[1].content).toContain('textbox "Vane pitch"');
    expect(answers[2].content).toMatch(/^\[wind\/\d+\] /m);
    expect(requests[2].messages[1].content[0].text).toContain('textbox "Vane pitch"');
    for (const i of [3, 5]) expect(answers[i].content).toContain('Unknown request');
    expect(answers[4].content).not.toContain('Unknown request');
    // Unbracketed "Priority P1" does not pull P1 into cited records when [P2] is explicitly bracketed.
    const firstTrace = JSON.parse(readFileSync(paid.LME_TRACE_FILE, 'utf8').split('\n')[0]);
    expect(firstTrace.cited).toEqual(['P2']);
    expect(firstTrace.trace).toContainEqual({ name: 'unverified_quotes', quotes: ['Phantom control'] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

serverTest('lets three readers conclude alone, and weighs their briefs only when they differ', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lme-readers-'));
  try {
    const input = join(dir, 'sessions.jsonl');
    const stub = join(dir, 'model.mjs');
    const log = join(dir, 'requests.jsonl');
    const rows = [session('wind', 'Observatory', 'Vane pitch'), session('sea', 'Harbour', 'Tide offset')];
    writeFileSync(input, rows.map(row => JSON.stringify(row)).join('\n'));
    writeFileSync(stub, String.raw`
      import { appendFileSync } from 'node:fs';
      const usage = { prompt_tokens: 20, completion_tokens: 5 };
      const said = [
        // Two of three agree, in other words.
        'Supported answer: Vane pitch [P1]', 'Supported answer: Tide offset [P2]', 'Supported answer: “Tide offset.” [P2]',
        // Nobody does, and one leaves it open. Then the weighing reply.
        'Supported answer: C. The third [P1]', 'Supported answer: \\boxed{\\text{B. Cannot\\ be\\ seen}} [P2]', 'Unresolved: The records do not say.', 'Supported answer: B. The second one [P2]',
        // One reading is refused, and so is the weighing reply.
        'refused', 'Unresolved: The records do not say.', 'Supported answer: C. The third [P1]', 'refused',
        // Two of three name the same two choices, in another order.
        'Supported answer: A. Blue and D. Red [P1]', 'Supported answer: A, C [P2]', 'Supported answer: C and A [P1]',
        // What the site does not support is an answer. What the records do not support is unresolved.
        'Supported answer: Attachments are not supported. [P1]', 'Unresolved: The claim is not supported by any of the records.', 'Supported answer: Attachments are not supported [P2]',
      ];
      const waiting = [];
      globalThis.fetch = async (url, options) => {
        const body = JSON.parse(options.body);
        if (url.endsWith('/embeddings')) return Response.json({ usage,
          data: body.input.map((_, index) => ({ index, embedding: Array(256).fill(1) })) });
        appendFileSync(process.env.STUB_LOG, options.body + '\n');
        const words = said.shift();
        // The first three are answered only when all three have been asked.
        if (waiting.length < 3) await new Promise(resolve => {
          waiting.push(resolve);
          if (waiting.length === 3) for (const go of waiting) go();
        });
        if (words === 'refused') return Response.json({ error: { code: 'invalid_prompt' } }, { status: 400 });
        const [, cited] = words.match(/ (\[P\d\])$/) ?? [];
        return Response.json({ usage, choices: [{ finish_reason: 'stop', message: { content: 'Seen in ' + (cited ?? 'none') + '.\n' + words.replace(/ \[P\d\]$/, '') } }] });
      };
    `);
    const paid = { ...env, LME_FAKE: '0', OPENAI_API_KEY: 'stub', STUB_LOG: log, LME_MAX_USD: '5', LME_TRACE_FILE: '' };
    execFileSync(process.execPath, ['--import', stub, join(vendor, 'build-index.mjs'), '--input', input,
      '--index', dir, '--notes-model', 'none', '--max-usd', '1'], { env: paid });
    const commands = [
      { op: 'open', view: 'v', config: { index: dir, setting: 'accurate', briefReadings: 3, notesModel: 'none' } },
      ...rows.map(trajectory => ({ op: 'insert', view: 'v', trajectory })),
      { op: 'query', view: 'v', question: 'Which field does the harbour page have?' },
      { op: 'query', view: 'v', question: 'Which of these is right?' },
      { op: 'query', view: 'v', question: 'And which of those?' },
      { op: 'query', view: 'v', question: 'Which two are right?' },
      { op: 'query', view: 'v', question: 'Can a file be attached?' },
      { op: 'close', view: 'v' },
    ];
    const stdout = execFileSync(process.execPath, ['--import', stub, join(vendor, 'server.mjs')], {
      env: paid, encoding: 'utf8', input: commands.map(row => JSON.stringify(row)).join('\n') + '\n',
    });
    const replies = stdout.trim().split('\n').map(line => JSON.parse(line)).filter(({ items }) => items)
      .map(({ items }) => items.map((item: { value: string }) => item.value).join(''));
    const sent = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line).messages[1].content[0].text as string);
    // Three readings settle the first question, and the others need one more reply.
    expect(sent).toHaveLength(17);
    expect(replies[0]).toContain('Supported answer: Tide offset');
    expect(replies[1]).toContain('Supported answer: B. The second one');
    // With a reading and the last reply refused, the one brief that concludes is left.
    expect(replies[2]).toContain('Supported answer: C. The third');
    expect(replies[3]).toContain('Supported answer: A, C');
    expect(replies[4]).toContain('Supported answer: Attachments are not supported');
    // The same records, each time in another order.
    const records = (text: string) => text.match(/^\[[^\]]+\] (?:\[Session #\d+ of \d+\] )?(?=page|site|kind|steps|change|layout|notes)/gm)!;
    expect(records(sent[0]).some(record => record.includes('[Session #'))).toBe(true);
    expect(new Set(sent.slice(0, 3)).size).toBe(3);
    for (const text of sent.slice(1, 3)) expect(records(text).sort()).toEqual(records(sent[0]).sort());
    // The last reply sees the briefs, the open one too, and the records they cite.
    for (const part of ['Brief 1\n', 'Supported answer: B. Cannot be seen', 'Brief 3\n', 'Unresolved: The records do not say.', '[P1] page record', '[P2] page record']) expect(sent[6]).toContain(part);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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

it('meters the launcher’s reader and judge without resampling empty replies or malformed judgements', () => {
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

class Slow(ConnectionError):
    pass

def client(create):
    return Box(chat=Box(completions=Box(create=create)))

def reply(text="ok", count=2):
    return Box(choices=[Box(message=Box(content=text))], usage=Box(prompt_tokens=4, completion_tokens=count))

def request(args, messages):
    return dict(model=run.READER, messages=messages, max_tokens=20000, timeout=args.timeout_seconds,
                extra_body={"top_k": 20})

def scoring(row, config):
    """Reads a judgement the way the official scorer does."""
    reply = metrics._create_openai_client().chat.completions.create(model=run.JUDGE, max_completion_tokens=10)
    label = json.loads(reply.choices[0].message.content)["label"]
    if label not in {0, 1}:
        raise ValueError("Invalid judge label")
    return bool(label), "", False

harness = Box(BadRequestError=Status, score_prediction=scoring, build_reader_request=request, create_async_client=lambda *args: client(read),
              extract_text_from_response_message=lambda message: (message.content or getattr(message, "reasoning", None) or "").strip(),
              extract_usage_dict=lambda response: vars(response.usage))
boxed = lambda text: text.split("\\boxed{")[-1].split("}")[0].strip()
metrics = Box(_create_openai_client=lambda: client(judge), extract_boxed_answer=boxed)
launcher = Box(METHODS=set())
sys.modules["evaluation"] = Box(harness=harness, run_eval=launcher, qa_eval_metrics=metrics)
sys.modules["data.public_data"] = Box(load_haystack=None, load_questions=None, resolve_question_image=None, write_json=None)
sys.modules["memory_modules.memory"] = Box(register_memory=lambda cls: None, require=require)
sys.modules["agentos_memory"] = Box(AgentOSMemory=Box(memory_type="agentos"))
sys.modules["openai"] = Box(APIConnectionError=ConnectionError, APIStatusError=Status, APITimeoutError=Slow,
                            OpenAIError=Exception, RateLimitError=Limited)
import run

assert "agentos_evidence" in run.METHODS
assert not hasattr(run, "EmptyReaderReply") and not hasattr(run, "UnreadableJudgement")

def waits(error, each=0):
    retries, total = run.Retries(), 0
    with patch.object(run, "monotonic", lambda: 1 + total):
        while True:
            try:
                total += retries.wait(error) + each
            except Exception as last:
                assert last is error
                return sum(retries.counts.values()), total
assert waits(Status(503)) == (20, 843) and waits(ConnectionError()) == (20, 843)
hasty = Limited(429)
hasty.response = Box(headers={"retry-after": "1"})
assert waits(hasty)[0] == 20 and waits(hasty)[1] >= 843
assert waits(Status(503), each=599)[0] == 5
assert waits(Slow()) == (5, 15)
assert waits(Status(404)) == (1, 0) and waits(Limited(429))[0] == 20

for brief, answer in [("Two rows [P1].\n**Supported answer:** Four", "Four"),
                      ("Two rows [P1].\n**Conclusion:** Four", "Four"),
                      ("[P1]\nSupported answer: \\boxed{Four}", "Four"),
                      ("Observed [P1].\nUnresolved: \\boxed{Four}", ""),
                      ("\\boxed{Four}", "Four"), ("The records do not say.", "")]:
    assert run.conclusion(brief) == answer, brief
assert run.conclusion("Supported answer: C. “Blue anchor” [P3]", choice=True) == "C"
assert run.conclusion("Supported answer: A list of both", choice=True) == "A list of both"

cases = dict(right=("static", "[P3] has rows.\n\n[P4] has more.\n\nSupported answer: Four"),
             wrong=("static", "Supported answer: Five"),
             silent=("static", "Unresolved: The records are short."),
             flawed=("static-abs", "Supported answer: \\boxed{Four}"),
             mute=("static-abs", "Supported answer: Six"))
def score(row, judge):
    if row["response_raw"] == "Six":
        raise ValueError("none")
    return row["response_parsed_boxed"] == "Four" and not row["is_unknown"], "", False
saved, budgets = {}, []
with patch.multiple(run, AnswerBudget=lambda limit, models: budgets.append(models), meter_judge=lambda budget: None, AgentOSMemory=Box(shutdown=lambda: None),
                    load_questions=lambda root, domain: [dict(id=key, question_type=kind, question="?", answer="Four", eval_function="phrase|") for key, (kind, _) in cases.items()],
                    ask=lambda args, rows, params, haystacks: ((row, "## Support Analysis\n" + cases[row["id"]][1] + "\n\n[P4] page record (complete outline)\nSupported answer: Nine", dict(seconds=2.0, tokens_kept=5)) for row in rows),
                    write_json=lambda path, payload: saved.update({path.name: payload})):
    harness.score_prediction = score
    metrics.eval_name, metrics.is_unknown = (lambda spec: spec.split("|")[0]), (lambda text: text == "UNKNOWN")
    check = Box(max_usd=1, data_root=Path("."), domain="web", sample=0, output_dir=Path("."))
    run.brief_check(check, list(cases), {"brief": {}}, {})
    try:
        run.brief_check(check, list(cases), {"brief": {}, "briefModel": "none"}, {})
        assert False
    except RuntimeError as error:
        assert "no brief" in str(error)
assert budgets == [(run.JUDGE,)]
summary = saved["brief_summary.json"]
assert [summary[key] for key in ("count", "ordinary_count", "false_premise_count", "no_conclusion", "unscored")] == [5, 3, 2, 1, 1], summary
assert summary["right"] == 0.4 and summary["false_premise"] == 0.5 and summary["mean_query_seconds"] == 2
assert [row["right"] for row in saved["brief.json"]["results"]] == [True, False, False, True, False]
harness.score_prediction = scoring

calls = []
async def read(**req):
    assert req["extra_body"] == {"top_k": 20, "provider": {"require_parameters": True}}
    assert req["timeout"] == 4800
    calls.append(req)
    result = responses.pop(0)
    if isinstance(result, Exception):
        raise result
    return result

judgements = []
def judge(**req):
    assert req["timeout"] == 600
    result = judgements.pop(0) if judgements else reply(count=0)
    if isinstance(result, Exception):
        raise result
    return result

async def exercise():
    reader = harness.create_async_client(None, None, None)
    async def ask():
        return await harness.call_reader_model_async(reader, Box(timeout_seconds=4800), [])
    with patch.object(asyncio, "sleep") as wait:
        responses.extend([Limited(429), Status(500), reply()])
        assert (await ask())[0] == "ok"
        assert wait.await_args_list[0].args == (65,)
        upper = len(json.dumps(calls[-1])) + 128 + 20000
        assert int(path.read_text()) == (upper + 6) * 1000
        # An answer that never left the thinking is read from either name of that field.
        for field in ("reasoning", "reasoning_content"):
            unfinished = reply(None)
            setattr(unfinished.choices[0].message, field, "still thinking")
            responses.append(unfinished)
            assert (await ask())[0] == "still thinking"
            assert list(vars(unfinished.choices[0].message)) == ["content", field]
        # Two waits for the whole limit end the run. Three more would outlast the job.
        responses.extend([Slow(), Slow(), reply("should-not-be-called")])
        try:
            await ask()
            assert False
        except Slow:
            assert len(responses) == 1
        responses.clear()
        # Empty reader text fails immediately on the first response without resampling.
        responses.extend([reply("  "), reply("should-not-be-called")])
        try:
            await ask()
            assert False
        except RuntimeError as error:
            assert "empty text" in str(error)
        assert len(responses) == 1
        responses.clear()
        for bad, retained, expected_cls in [(Status(400), False, harness.BadRequestError), (reply(count=0), True, RuntimeError)]:
            before = int(path.read_text())
            responses.append(bad)
            try:
                await ask()
                assert False
            except expected_cls as error:
                assert "400" in str(error) or "usage" in str(error)
            assert int(path.read_text()) == before + (upper * 1000 if retained else 0)
    before = int(path.read_text())
    try:
        metrics._create_openai_client().chat.completions.create(model=run.JUDGE, max_completion_tokens=10)
        assert False
    except RuntimeError as error:
        assert "usage" in str(error)
    assert int(path.read_text()) > before

    # Malformed judge output fails immediately without resampling, matching unmodified upstream harness.py.
    judgements.extend([reply("not json"), reply('{"label": 1}')])
    try:
        harness.score_prediction({}, {})
        assert False
    except ValueError:
        pass
    assert len(judgements) == 1
    judgements.clear()

    # Both wait through transient HTTP outages without resampling valid responses.
    with patch.object(asyncio, "sleep"), patch.object(run, "sleep"):
        responses.extend([Status(409)] * 15 + [Status(500), reply()])
        assert (await ask())[0] == "ok" and not responses
        judgements.extend([Status(503)] * 15 + [Slow(), Status(503), reply('{"label": 1}')])
        assert harness.score_prediction({}, {})[0] is True and not judgements
    kept = [json.loads(line) for line in (path.parent / "reader_replies.jsonl").read_text().splitlines()]
    assert [row["text"] for row in kept] == ["ok", "still thinking", "still thinking", "ok"] and kept[0]["usage"]["completion_tokens"] == 2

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
        return await harness.call_reader_model_async(client(delayed), Box(timeout_seconds=4800), [n, "x" * 105000])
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
    # Upstream --memory-context-max-tokens stays at its unmodified 200000 default.
    assert "--memory-context-max-tokens" not in sys.argv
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
        assert sys.argv[-4:] == ["--evaluator-timeout-seconds", "600", "--timeout-seconds", "4800"]
        asyncio.run(exercise())
    harness.main = harness_main
    final = ["run.py", "--stage", "answer", "--method", "agentos_fast", "--domain", "web", "--data-root", root, "--index", root,
             "--output-dir", root + "/new", "--max-usd", "1", "--final"]
    with patch.object(run.subprocess, "check_output", lambda command: json.dumps(["q"] * 240)):
        for more, reason in [(["--sample", "2"], "every question"), (["--override", '{"candidates": 9}'], "as committed"), (["--notes-model", "none"], "as committed")]:
            sys.argv = final + more
            try:
                run.main()
                assert False
            except RuntimeError as error:
                assert reason in str(error), error
    os.makedirs(root + "/done")
    Path(root, "done/per_question.jsonl").write_text('{"question_id": "a", "score_bool": true, "memory_context": [{"value": "## Support Analysis\\nSupported answer: ok"}]}\n{"question_id": "b", "score_bool": false}\n')
    done = Box(method="agentos_fast", tier="small", domain="web", data_root=Path(root), output_dir=Path(root, "done"))
    with patch.object(run.subprocess, "check_output", lambda command: '["a"]'), patch.object(run, "write_json", lambda path, payload: saved.update({path.name: payload})):
        run.report_final(done, ["b", "a"], {"index": "/secret/place", "candidates": 40})
        try:
            run.report_final(done, ["a", "b", "c"], {})
            assert False
        except RuntimeError as error:
            assert "every question" in str(error)
    marker = saved["final_run.json"]
    assert marker["accuracy"] == {"development": {"questions": 1, "right": 1.0}, "held_out": {"questions": 1, "right": 0.0}}
    assert marker["questions"] == 2 and marker["settings"] == {"candidates": 40} and marker["without_brief"] == 1
    args = Box(sample=1, max_usd=1, preflight=False, final=False, method="agentos_fast", data_root=root, tier="small",
               domain="web", output_dir=Path(root), prompt_build_max_workers=1)
    run.answer(args, ["q"], {"maxTokens": 100}, {"q": []})
`], { env, cwd: vendor, timeout: 10000 });
});

serverTest('shares zero fixed reader-instruction sentences across unrelated queries on disjoint pages', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lme-disjoint-'));
  try {
    const observatory = {
      ...session('obs-1', 'Observatory', 'Vane pitch'),
      goal: 'Inspect telescope',
      outcome: 'recorded',
    };
    const harbourA = {
      id: 'harbour-1',
      goal: 'Mooring',
      outcome: 'berthed',
      states: [{
        step: 0,
        url: 'https://harbour.test/berths',
        accessibility_tree: "RootWebArea 'Harbour'\n  button 'Drop anchor'",
      }],
    };
    const harbourB = { ...harbourA, id: 'harbour-2' };
    const rows = [observatory, harbourA, harbourB];
    const input = join(dir, 'sessions.jsonl');
    writeFileSync(input, rows.map(row => JSON.stringify(row)).join('\n'));
    execFileSync(process.execPath, [
      join(vendor, 'build-index.mjs'), '--input', input, '--index', dir,
      '--notes-model', 'none', '--max-usd', '0',
    ], { env });
    const commands = [
      { op: 'open', view: 'a', config: { index: dir, setting: 'evidence', candidates: 2, reranked: 2, notesModel: 'none' } },
      ...rows.map(trajectory => ({ op: 'insert', view: 'a', trajectory })),
      { op: 'finalize', view: 'a' },
      { op: 'query', view: 'a', question: 'What input appears on the Observatory page Vane pitch?' },
      { op: 'query', view: 'a', question: 'What action appears on the Harbour page Drop anchor?' },
      { op: 'close', view: 'a' },
    ];
    const stdout = execFileSync(process.execPath, [join(vendor, 'server.mjs')], {
      env, encoding: 'utf8', input: commands.map(row => JSON.stringify(row)).join('\n') + '\n',
    });
    const parsed = stdout.trim().split('\n').map(line => JSON.parse(line));
    expect(parsed[4]).toEqual({ ok: true, pages: 2, kinds: 0 });
    const firstText: string = parsed[5].items.map((item: { value: string }) => item.value).join('');
    const secondText: string = parsed[6].items.map((item: { value: string }) => item.value).join('');
    expect(firstText).toContain('[P1] page record (complete outline)');
    expect(secondText).toContain('[P2] page record (complete outline)');

    const toSentences = (text: string) =>
      text
        .split(/(?<=[.!?])\s+|\n+/)
        .map(part => part.trim())
        .filter(Boolean);
    const firstSet = new Set(toSentences(firstText));
    const shared = toSentences(secondText).filter(sentence => firstSet.has(sentence));
    expect(shared).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

serverTest('enforces exact BPE token budgets on symbol-dense web tables and marks truncated pages as excerpts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lme-bpe-'));
  try {
    const denseRows = Array.from(
      { length: 220 },
      (_, i) => `    row 'R${i}'\n      gridcell '$${i}.99 | #A-${1000 + i} = [OK/WARN] (75%)'\n      gridcell 'sku_${i}_x/y:z'`,
    ).join('\n');
    const ledger = {
      id: 'ledger',
      goal: 'Audit dense table',
      outcome: 'success',
      states: [{
        step: 0,
        url: 'https://finance.test/ledger',
        accessibility_tree: `RootWebArea 'Ledger'\n  table 'Ledger'\n${denseRows}`,
      }],
    };
    const input = join(dir, 'sessions.jsonl');
    writeFileSync(input, JSON.stringify(ledger));
    execFileSync(process.execPath, [
      join(vendor, 'build-index.mjs'), '--input', input, '--index', dir,
      '--notes-model', 'none', '--max-usd', '0',
    ], { env });
    const budgetLimit = 180;
    const commands = [
      { op: 'open', view: 'v', config: { index: dir, setting: 'evidence', maxTokens: budgetLimit, notesModel: 'none' } },
      { op: 'insert', view: 'v', trajectory: ledger },
      { op: 'query', view: 'v', question: 'What rows are in the Ledger table?' },
      { op: 'close', view: 'v' },
      { op: 'open', view: 'wide', config: { index: dir, setting: 'evidence', maxTokens: 2000, notesModel: 'none' } },
      { op: 'insert', view: 'wide', trajectory: ledger },
      { op: 'query', view: 'wide', question: 'What rows are in the Ledger table?' },
      { op: 'close', view: 'wide' },
    ];
    const stdout = execFileSync(process.execPath, [join(vendor, 'server.mjs')], {
      env, encoding: 'utf8', input: commands.map(row => JSON.stringify(row)).join('\n') + '\n',
    });
    const replies = stdout.trim().split('\n').map(line => JSON.parse(line));
    const items: { type: string; value: string }[] = replies[2].items;
    const totalBpeTokens = items.reduce((sum, item) => sum + encode(item.value).length + 4, 24);
    expect(totalBpeTokens).toBeLessThanOrEqual(budgetLimit);
    const joined = items.map(item => item.value).join('');
    expect(joined).toMatch(/^\[P1\] page record \(excerpt\)\n/);
    expect(joined).toContain('(record cut here)');
    const wideJoined: string = replies[6].items.map((item: { value: string }) => item.value).join('');
    expect(wideJoined).toMatch(/^\[P1\] page record \(table rows left out, and links in them; all other controls shown\)\n/);
    expect(wideJoined).toContain('(212 more rows)');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

serverTest('eagerly settles view.finalize() pages and sibling kinds before query execution', () => {
  const report = execFileSync(process.execPath, ['--input-type=module', '-e', String.raw`
    import assert from 'node:assert/strict';
    const { View, prepareSession } = await import(process.argv[1]);
    const { sliceSession } = await import(process.argv[2]);
    const view = new View();
    const shared = ['link "Matches"', 'link "Trophies"', 'button "Follow"', 'button "Report"', 'textbox "Note"'];
    for (const [index, member] of ['ada', 'bo', 'cy'].entries()) {
      const tree = "RootWebArea '" + member + " | Club'\n" + shared.map(line => {
        const [, role, label] = line.match(/^(\w+) "([^"]+)"$/);
        return '  ' + role + " '" + label + "'";
      }).join('\n');
      const sliced = sliceSession({
        id: 'sess-' + member,
        goal: 'Visit ' + member,
        outcome: 'done',
        states: [{ step: 0, url: 'https://club.test/member/' + member, accessibility_tree: tree }],
      });
      const vector = Buffer.from(Float32Array.from({ length: 256 }, (_, i) => (i === index ? 1 : 0)).buffer).toString('base64');
      const docs = sliced.docs.map(doc => ({ ...doc, vector }));
      view.insert(prepareSession({ key: 'k-' + member, id: 'sess-' + member, goal: sliced.goal, docs, pages: sliced.pages }));
    }
    const settled = view.finalize();
    assert.equal(settled.length, 3);
    assert.equal(view.atlas.kinds().length, 1);
    assert.equal(view.atlas.kinds()[0].id, 'K1');
    for (const page of settled) {
      assert.ok(view.atlas.typical(page), 'typical outline settled eagerly for ' + page.id);
    }
    console.log('finalized-ok');
  `, pathToFileURL(join(vendor, 'search.mjs')).href, pathToFileURL(join(vendor, 'slices.mjs')).href], {
    env, encoding: 'utf8',
  });
  expect(report).toContain('finalized-ok');
});

it('enforces query privacy across AgentOSMemory so benchmark metadata never reaches server.mjs', () => {
  execFileSync('python3', ['-B', '-c', String.raw`
import json, subprocess, sys, types
from unittest.mock import patch

class Memory:
    def __init__(self, params):
        self.memory_params = params
        self._ctx = {}

    def set_query_context(self, *, query_invocation_id=None):
        self._ctx = {"query_invocation_id": query_invocation_id} if query_invocation_id else {}

    def get_query_context(self):
        return dict(self._ctx)

    def clear_query_context(self):
        self._ctx = {}

def require(ok, reason):
    if not ok:
        raise RuntimeError(reason)

sys.modules['memory_modules.memory'] = types.SimpleNamespace(
    Memory=Memory, MemoryContextItem=dict, require=require)
from agentos_memory import AgentOSMemory

stub = r"""
import json, sys
seen = []
for line in sys.stdin.buffer:
    row = json.loads(line.decode('ascii'))
    seen.append(row)
    op = row['op']
    result = {'ok': True}
    if op == 'insert':
        result['key'] = 'cached-key'
    elif op == 'finalize':
        result['pages'] = 1
        result['kinds'] = 0
    elif op == 'query':
        result['items'] = [{'type': 'text', 'value': json.dumps(seen)}]
    print(json.dumps(result), flush=True)
"""

spawn = subprocess.Popen
with patch('agentos_memory.subprocess.Popen', lambda cmd, **kw: spawn([sys.executable, '-c', stub], **kw)):
    memory = AgentOSMemory({'index': 'offline', 'setting': 'evidence', 'maxTokens': 100})
    try:
        memory.set_query_context(query_invocation_id='opaque-invocation-id', question_id='secret-qid')
        raise AssertionError('Expected TypeError when passing question_id to set_query_context')
    except TypeError:
        pass

    memory.insert({'id': 'traj-1', 'goal': 'check'})
    memory.set_query_context(query_invocation_id='opaque-invocation-id')
    assert memory.get_query_context() == {'query_invocation_id': 'opaque-invocation-id'}
    items = memory.query('How do I submit the form?', None)
    memory.clear_query_context()
    recorded_wire = json.loads(items[0]['value'])
    ops = [entry['op'] for entry in recorded_wire]
    assert ops == ['open', 'insert', 'query'], ops
    query_wire = recorded_wire[-1]
    assert sorted(query_wire.keys()) == ['image', 'op', 'question', 'view'], query_wire
    wire_dump = json.dumps(recorded_wire)
    for forbidden in ('secret-qid', 'question_id', 'question_type', 'eval_function', 'answer_gold', 'opaque-invocation-id'):
        assert forbidden not in wire_dump, forbidden
    memory.close()
    AgentOSMemory.shutdown()
`], { env, cwd: vendor, timeout: 10000 });
});

serverTest('bundles into a single standalone runnable Python file that passes open, insert, query and close', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lme-single-file-'));
  const work = mkdtempSync(join(tmpdir(), 'lme-single-run-'));
  try {
    const singlePy = join(dir, 'agentos_page_atlas_memory.py');
    const bundleOut = execFileSync(process.execPath, [
      join(vendor, 'bundle-single-file.mjs'), '--out', singlePy,
    ], { env, encoding: 'utf8' });
    const meta = JSON.parse(bundleOut.trim());
    expect(meta.bundledFiles).toBeGreaterThan(15);
    expect(readdirSync(dir)).toEqual(['agentos_page_atlas_memory.py']);
    expect(statSync(singlePy).isFile()).toBe(true);

    execFileSync('python3', ['-m', 'py_compile', singlePy], { env });

    const sampleSession = session('solo', 'Observatory', 'Azimuth dial');
    const sessionsFile = join(work, 'sessions.jsonl');
    const indexDir = join(work, 'index');
    writeFileSync(sessionsFile, JSON.stringify(sampleSession) + '\n');

    execFileSync('python3', [
      singlePy, '--build-index', '--input', sessionsFile, '--index', indexDir,
      '--notes-model', 'none', '--max-usd', '0',
    ], { env, cwd: dir, timeout: 20000 });

    const roundTrip = execFileSync('python3', ['-B', '-c', String.raw`
import json, sys
from agentos_page_atlas_memory import AgentOSMemory

index_dir, raw_traj = sys.argv[1], sys.argv[2]
traj = json.loads(raw_traj)
memory = AgentOSMemory({"index": index_dir, "setting": "evidence", "notesModel": "none"})
memory.insert(traj)
memory.set_query_context(query_invocation_id="opaque-1")
items = memory.query("Where is the Azimuth dial field?", None)
memory.close()
AgentOSMemory.shutdown()
print(json.dumps(items))
`, indexDir, JSON.stringify(sampleSession)], { env, cwd: dir, encoding: 'utf8', timeout: 20000 });

    const items = JSON.parse(roundTrip.trim()) as { type: string; value: string }[];
    const joined = items.map(item => item.value).join('');
    expect(joined).toContain('[P1] page record (complete outline)');
    expect(joined).toContain('textbox "Azimuth dial"');
    expect(joined).not.toMatch(/Records of earlier sessions on these sites/);

    const nonFakeEnv: NodeJS.ProcessEnv = { ...env, LME_MAX_USD: '0', LME_ALLOW_NO_RERANKER: '1' };
    delete nonFakeEnv.LME_FAKE;
    execFileSync('python3', ['-B', '-c', String.raw`
import sys
from agentos_page_atlas_memory import AgentOSMemory, METHODS

assert set(METHODS) == {"agentos_evidence", "agentos_fast", "agentos_balanced", "agentos_accurate"}
memory = AgentOSMemory({"index": sys.argv[1], "setting": "evidence", "notesModel": "none"})
memory.close()
AgentOSMemory.shutdown()
`, indexDir], { env: nonFakeEnv, cwd: dir, encoding: 'utf8', timeout: 30000 });

    // Verify bundled natural.stopwords parity when isolated from host node_modules.
    // Note: `ensure_runtime_extracted()` registers an `atexit` handler removing its
    // staging folder when the Python process exits, so run the Node probe inside the
    // live Python process while the extracted runtime directory exists.
    const emptyHostNm = mkdtempSync(join(tmpdir(), 'lme-empty-nm-'));
    try {
      const hostVendorResolver = createRequire(vendorPkg);
      const hostPageAtlasPath = hostVendorResolver.resolve('@framers/agentos/memory/page-atlas');
      const hostNatural = createRequire(hostPageAtlasPath)('natural');
      const expectedStopwords: string[] = hostNatural.stopwords;
      expect(Array.isArray(expectedStopwords)).toBe(true);
      expect(expectedStopwords.length).toBeGreaterThan(150);

      const nodeProbe = String.raw`
        import { createRequire } from 'node:module';
        import { join } from 'node:path';
        import { pathToFileURL } from 'node:url';
        const root = process.argv[1];
        const req = createRequire(join(root, 'package.json'));
        const bundledNatural = req('natural');
        const runtime = await import(pathToFileURL(join(root, 'vendors/longmemeval-v2/runtime.mjs')).href);
        const searchMod = await import(pathToFileURL(join(root, 'vendors/longmemeval-v2/search.mjs')).href);
        const bm25 = new runtime.BM25Index();
        const probe = 'The operator went through and between panels about calibrate_azimuth';
        bm25.addDocument('doc-1', probe);
        const stopHits = Object.fromEntries(
          ['through', 'between', 'about'].map(w => [w, bm25.search(w, 5).length]),
        );
        const operatorHits = bm25.search('operator', 5).length;
        const atlasWords = [...new searchMod.View().atlas.words(probe)];
        console.log(JSON.stringify({
          stopwords: bundledNatural.stopwords,
          stopHits,
          operatorHits,
          atlasWords,
        }));
      `;

      const parityJson = execFileSync('python3', ['-B', '-c', String.raw`
import subprocess, sys
sys.path.insert(0, sys.argv[1])
from agentos_page_atlas_memory import ensure_runtime_extracted
root = ensure_runtime_extracted()
out = subprocess.check_output(
    [sys.argv[2], "--input-type=module", "-e", sys.argv[3], str(root)],
    cwd=sys.argv[4],
    text=True,
)
print(out, end="")
`, dir, process.execPath, nodeProbe, emptyHostNm], {
        env: { ...env, AGENTOS_NODE_MODULES: emptyHostNm },
        cwd: emptyHostNm,
        encoding: 'utf8',
      });

      const parity = JSON.parse(parityJson.trim());
      expect(parity.stopwords).toEqual(expectedStopwords);
      // Words in natural.stopwords ('through', 'between', 'about') must be filtered just like CI.
      for (const stop of ['through', 'between', 'about']) {
        expect(expectedStopwords).toContain(stop);
        expect(parity.stopHits[stop]).toBe(0);
        expect(parity.atlasWords).not.toContain(stop);
      }
      expect(parity.operatorHits).toBe(1);
      expect(parity.atlasWords).toContain('operator');
    } finally {
      rmSync(emptyHostNm, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
});

it('registers AgentOSMemory on import, tolerates standalone import without memory_modules, and supports simplified trajectories', () => {
  const accurateConfig = JSON.parse(readFileSync(join(vendor, 'accurate.json'), 'utf8'));
  expect(accurateConfig.brief.rounds).toBe(1);
  expect(accurateConfig.brief.lookEffort).toBe('none');
  expect(accurateConfig.brief.effort).toBe('medium');
  expect(accurateConfig.brief.lastTokens).toBe(80000);

  // 1. Auto-registration when memory_modules.memory exposes register_memory + standalone fallback when absent.
  execFileSync('python3', ['-B', '-c', String.raw`
import importlib, sys, types

registered = []
class BaseMemory:
    def __init__(self, params):
        self.memory_params = dict(params)

sys.modules['memory_modules'] = types.ModuleType('memory_modules')
sys.modules['memory_modules.memory'] = types.SimpleNamespace(
    Memory=BaseMemory,
    MemoryContextItem=dict,
    require=lambda ok, msg: (_ for _ in ()).throw(RuntimeError(msg)) if not ok else None,
    register_memory=lambda cls: registered.append(cls),
)
import agentos_memory
assert registered == [agentos_memory.AgentOSMemory], registered

del sys.modules['agentos_memory']
sys.modules['memory_modules'] = None
sys.modules['memory_modules.memory'] = None
standalone = importlib.import_module('agentos_memory')
assert standalone.AgentOSMemory.memory_type == 'agentos'
`], { env, cwd: vendor, timeout: 10000 });

  // 2. Simplified trajectory fallbacks (state.text and state.thoughts).
  execFileSync(process.execPath, ['--input-type=module', '-e', String.raw`
    import assert from 'node:assert/strict';
    const { sliceSession } = await import(process.argv[1]);
    const sliced = sliceSession({
      id: 'simple-traj',
      goal: 'Verify simplified state fields',
      outcome: 'success',
      states: [{
        step: 0,
        url: 'https://example.test/simple',
        text: "RootWebArea 'Simple Panel'\n  [11] textbox 'Fallback Input' value='ready'",
        thoughts: 'Check Fallback Input on bid=11 before submitting',
      }],
    });
    const combined = sliced.docs.map(d => d.text).join('\n');
    assert.match(combined, /textbox "Fallback Input" \(= ready\)/);
    assert.match(combined, /Plan for the next step: Check Fallback Input on before submitting/);
    assert.doesNotMatch(combined, /bid=11/);
  `, pathToFileURL(join(vendor, 'slices.mjs')).href], { env });

  // 3. run.py brief_check header splitting & main() ValueError redaction without retry.
  execFileSync('python3', ['-B', '-c', String.raw`
import json, os, sys, tempfile
from pathlib import Path
from types import SimpleNamespace as Box
from unittest.mock import patch

def require(ok, msg):
    if not ok:
        raise RuntimeError(msg)

harness = Box(BadRequestError=Exception, score_prediction=lambda row, judge: (row["response_parsed_boxed"] == "Ok", "", False))
metrics = Box(_create_openai_client=lambda: None, extract_boxed_answer=lambda t: t.strip(), eval_name=lambda s: "phrase", is_unknown=lambda t: False)
launcher = Box(METHODS=set())
sys.modules["evaluation"] = Box(harness=harness, run_eval=launcher, qa_eval_metrics=metrics)
sys.modules["data.public_data"] = Box(load_haystack=lambda *a: {"q1": [], "q2": []}, load_questions=None, resolve_question_image=None, write_json=None)
sys.modules["memory_modules.memory"] = Box(register_memory=lambda cls: None, require=require)
sys.modules["agentos_memory"] = Box(AgentOSMemory=Box(memory_type="agentos", shutdown=lambda: None))
sys.modules["openai"] = Box(APIConnectionError=ConnectionError, APIStatusError=Exception, APITimeoutError=TimeoutError, OpenAIError=Exception, RateLimitError=Exception)
import run

saved = {}
contexts = {
    "q1": "## Support Analysis\nAll controls present [P1].\nSupported answer: Ok\n\n[P1] page record (table rows left out, and links in them; all other controls shown)\nSupported answer: Poison",
    "q2": "## Support Analysis\nNote checked [s1/0].\nSupported answer: Ok\n\n[s1/0] [Session #1 of 3] notes\nSession goal: Inspect failure\nSupported answer: Poison",
}
with patch.multiple(
    run,
    AnswerBudget=lambda limit, models: None,
    meter_judge=lambda budget: None,
    load_questions=lambda root, domain: [
        dict(id="q1", question_type="static", question="?", answer="Ok", eval_function="phrase|"),
        dict(id="q2", question_type="static", question="?", answer="Ok", eval_function="phrase|"),
    ],
    ask=lambda args, rows, params, haystacks: ((row, contexts[row["id"]], dict(seconds=1.0, tokens_kept=10)) for row in rows),
    write_json=lambda path, payload: saved.update({path.name: payload}),
):
    check = Box(max_usd=1, data_root=Path("."), domain="web", sample=0, output_dir=Path("."))
    run.brief_check(check, ["q1", "q2"], {"brief": {}}, {})
assert [r["right"] for r in saved["brief.json"]["results"]] == [True, True], saved["brief.json"]["results"]

with tempfile.TemporaryDirectory() as root:
    stage_calls = [0]
    def malformed_judge_stage(*_a):
        stage_calls[0] += 1
        raise ValueError("unterminated string: SECRET_JUDGE_PAYLOAD")
    sys.argv = [
        "run.py", "--stage", "answer", "--method", "agentos_balanced", "--domain", "web",
        "--data-root", root, "--index", root, "--output-dir", root + "/out", "--max-usd", "1",
    ]
    with patch.object(run.subprocess, "check_output", lambda cmd: json.dumps(["q1"])), \
         patch.object(run, "answer", malformed_judge_stage):
        try:
            run.main()
            raise AssertionError("Expected RuntimeError from malformed judge JSON")
        except RuntimeError as err:
            assert str(err) == "Evaluator returned an unreadable judgement", str(err)
            assert "SECRET_JUDGE_PAYLOAD" not in str(err)
    assert stage_calls[0] == 1, stage_calls[0]

    # Non-answer stages must propagate ordinary ValueErrors without mislabeling them as judge failures.
    def ordinary_value_error(*_a):
        raise ValueError("bad eval_function spec")
    sys.argv = [
        "run.py", "--stage", "search-check", "--method", "agentos_balanced", "--domain", "web",
        "--data-root", root, "--index", root, "--output-dir", root + "/out2", "--max-usd", "1",
    ]
    with patch.object(run.subprocess, "check_output", lambda cmd: json.dumps(["q1"])), \
         patch.object(run, "search_check", ordinary_value_error):
        try:
            run.main()
            raise AssertionError("Expected ValueError to propagate from search-check")
        except ValueError as err:
            assert "bad eval_function spec" in str(err), str(err)
`], { env, cwd: vendor, timeout: 10000 });
});

serverTest('unifies slices outline helpers with runtime pageAtlas, stratifies notes slices, and short-circuits pack BPE counting', () => {
  const report = execFileSync(process.execPath, ['--input-type=module', '-e', String.raw`
    import assert from 'node:assert/strict';
    const slicesMod = await import(process.argv[1]);
    const runtimeMod = await import(process.argv[2]);
    const searchMod = await import(process.argv[3]);

    // 1. Unified outline helpers between build-time slices.mjs and query-time runtime.mjs.
    assert.strictEqual(slicesMod.identity, runtimeMod.pageAtlas.identity);
    assert.strictEqual(slicesMod.outline, runtimeMod.pageAtlas.outline);
    assert.strictEqual(slicesMod.controlOf, runtimeMod.pageAtlas.controlOf);

    // 2. pack() short-circuits countTokens once budgetLeft <= 0 (zero extra calls for trailing docs).
    const makeDocs = n => Array.from({ length: n }, (_, i) => ({
      id: 'P' + (i + 1),
      kind: 'page record',
      complete: true,
      text: 'Page record body '.repeat(35) + i,
    }));
    let calls5 = 0;
    const packed5 = searchMod.pack(makeDocs(5), ['Initial premise check'], 120, {
      countTokens: text => { calls5 += 1; return Math.ceil(text.length / 3); },
    });
    let calls80 = 0;
    const packed80 = searchMod.pack(makeDocs(80), ['Initial premise check'], 120, {
      countTokens: text => { calls80 += 1; return Math.ceil(text.length / 3); },
    });
    assert.ok(packed5.length >= 1 && packed80.length >= 1);
    assert.equal(calls80, calls5, 'Expected zero countTokens calls on trailing docs once budgetLeft <= 0');
    assert.ok(calls80 < 25, 'Expected bounded countTokens calls, got ' + calls80);

    // 3. Stratified notes slice & session notes companion surface in query().
    const view = new searchMod.View();
    const mkVec = slot => Buffer.from(
      Float32Array.from({ length: 256 }, (_, i) => (i === 0 ? 1 : i === slot ? 0.01 : 0)).buffer,
    ).toString('base64');
    for (let s = 0; s < 12; s += 1) {
      const id = 'sess-' + s;
      const docs = [
        { kind: 'page', step: 0, page: 'app.test/form-' + s, text: 'Step 0 · Form ' + s + '\nalpha_probe token', vector: mkVec(1) },
        { kind: 'steps', step: 0, text: 'Goal: Run ' + s + '\nOutcome: ok\n0. start', vector: mkVec(2) },
      ];
      if (s === 11) {
        docs.push({
          kind: 'notes',
          step: 0,
          text: 'Step 3. Root cause note: calibration valve jammed on alpha_probe.',
          vector: mkVec(3),
        });
      }
      view.insert(searchMod.prepareSession({
        key: 'k-' + id,
        id,
        goal: 'Run ' + s,
        docs,
        pages: [{ title: 'Form ' + s, url: 'https://app.test/form-' + s, kind: 'app.test/form-' + s, names: ['Form ' + s] }],
      }));
    }
    view.finalize();
    assert.equal(view.notes('sess-11').length, 1);
    const items = await searchMod.query(
      view,
      { maxTokens: 4000, candidates: 6, reranked: 6 },
      'What happened with alpha_probe?',
      null,
      { outage: false },
    );
    const joined = items.map(item => item.value).join('');
    assert.match(joined, /calibration valve jammed/);
    console.log('v2-levers-ok');
  `,
    pathToFileURL(join(vendor, 'slices.mjs')).href,
    pathToFileURL(join(vendor, 'runtime.mjs')).href,
    pathToFileURL(join(vendor, 'search.mjs')).href,
  ], { env, encoding: 'utf8' });
  expect(report).toContain('v2-levers-ok');
});
