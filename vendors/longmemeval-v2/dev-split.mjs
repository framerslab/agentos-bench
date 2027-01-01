import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  questions: { type: 'string' }, domain: { type: 'string' }, final: { type: 'boolean' },
} });
const byDomain = new Map([['web', []], ['enterprise', []]]);
const seen = new Set();
for (const line of (await readFile(values.questions, 'utf8')).split('\n')) {
  if (!line.trim()) continue;
  const { id, domain } = JSON.parse(line);
  if (!byDomain.has(domain) || !/^[a-zA-Z0-9_-]+$/.test(id) || !id || seen.has(id)) {
    throw new Error('Invalid or duplicate question in split input');
  }
  seen.add(id);
  byDomain.get(domain).push({ id, hash: createHash('sha256').update(id).digest('hex') });
}
if (byDomain.get('web').length !== 240 || byDomain.get('enterprise').length !== 211) {
  throw new Error('Expected the complete LongMemEval-V2 question file before sampling');
}
const selected = [];
for (const [domain, rows] of byDomain) {
  if (values.domain && values.domain !== domain) continue;
  rows.sort((a, b) => a.hash.localeCompare(b.hash) || a.id.localeCompare(b.id));
  selected.push(...rows.slice(0, values.final ? rows.length : 45).map(row => row.id));
}
if (!selected.length) throw new Error('Unknown domain');
console.log(JSON.stringify(selected));
