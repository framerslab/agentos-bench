import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { requireValue } from './api.mjs';

const vendorPackage = new URL('../agentos/package.json', import.meta.url);
const resolver = createRequire(existsSync(fileURLToPath(vendorPackage)) ? vendorPackage : import.meta.url);

let pageAtlasPath;
try {
  pageAtlasPath = resolver.resolve('@framers/agentos/memory/page-atlas');
} catch {
  requireValue(false, 'Install the pinned AgentOS runtime with memory/page-atlas in vendors/agentos');
}

const pageAtlasUrl = pathToFileURL(pageAtlasPath);
export const pageAtlas = await import(pageAtlasUrl.href);

const directBm25Url = new URL('../../rag/search/BM25Index.js', pageAtlasUrl);
export const { BM25Index } = existsSync(fileURLToPath(directBm25Url))
  ? await import(directBm25Url.href)
  : await import(pathToFileURL(resolver.resolve('@framers/agentos/cognition/rag')).href);

export const loadReranking = () =>
  import(pathToFileURL(resolver.resolve('@framers/agentos/cognition/rag/reranking')).href);
