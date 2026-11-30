/**
 * Every `@framers/agentos` specifier the sources import must resolve through the
 * installed package's export map. A path that agentos moved fails here by name.
 */
import { describe, expect, it } from 'vitest';
import { promises as fs, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
const SPECIFIER = /(?:\bfrom\s+|\bimport\(\s*)['"](@framers\/agentos(?:\/[^'"]+)?)['"]/g;

async function sourceFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await sourceFiles(full)));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

describe('the installed @framers/agentos', () => {
  it('resolves every specifier the sources import', async () => {
    const found = new Map<string, string>();
    for (const file of await sourceFiles(SRC)) {
      const text = await fs.readFile(file, 'utf8');
      for (const match of text.matchAll(SPECIFIER)) if (!found.has(match[1])) found.set(match[1], path.relative(SRC, file));
    }
    expect(found.size).toBeGreaterThanOrEqual(10);
    const unresolved: string[] = [];
    for (const [specifier, file] of [...found].sort()) {
      try { require.resolve(specifier); } catch { unresolved.push(`${specifier} (first seen in src/${file})`); }
    }
    expect(unresolved).toEqual([]);
  });
});

/**
 * The four kinds of AgentOS agent the drivers build (`agent`, `gmi`, `souledAgent`, and `Memory` for a store of the
 * driver's own) come from one pinned release: the case-run cache and every case's metadata name the installed
 * release, so a range that floats would let two runs of one commit answer on different libraries.
 */
describe('the pinned @framers/agentos release', () => {
  const manifest = JSON.parse(readFileSync(path.resolve(SRC, '../package.json'), 'utf8')) as {
    devDependencies: Record<string, string>;
    peerDependencies: Record<string, string>;
  };
  const pinned = manifest.devDependencies['@framers/agentos'];

  it('is one exact version, and the one installed', () => {
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
    expect(require('@framers/agentos/package.json').version).toBe(pinned);
  });

  it('is inside the peer range the package declares', () => {
    const [major, minor] = pinned.split('.').map(Number);
    expect(manifest.peerDependencies['@framers/agentos']).toBe('>=0.19.0 <0.22.0');
    expect(major).toBe(0);
    expect(minor).toBeGreaterThanOrEqual(19);
    expect(minor).toBeLessThan(22);
  });

  it('exports agent, gmi, souledAgent and Memory from its root', async () => {
    const root = (await import('@framers/agentos')) as Record<string, unknown>;
    for (const name of ['agent', 'gmi', 'souledAgent', 'Memory']) expect(typeof root[name], name).toBe('function');
  });
});
