import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');

const { values } = parseArgs({
  options: {
    out: { type: 'string', default: resolve(repoRoot, 'agentos_page_atlas_memory.py') },
  },
});

function toPosix(filePath) {
  return filePath.split(sep).join('/');
}

function findPackageRoot(startFile, expectedName) {
  let dir = dirname(startFile);
  while (true) {
    const pkgFile = resolve(dir, 'package.json');
    if (existsSync(pkgFile)) {
      const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
      if (!expectedName || pkg.name === expectedName) return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(`Could not locate package.json for ${expectedName ?? startFile}`);
    }
    dir = parent;
  }
}

function resolveRelativeFile(fromDir, specifier) {
  const clean = specifier.split(/[?#]/)[0];
  const base = resolve(fromDir, clean);
  for (const candidate of [
    base,
    `${base}.js`,
    `${base}.mjs`,
    `${base}.cjs`,
    `${base}.json`,
    resolve(base, 'index.js'),
    resolve(base, 'index.mjs'),
  ]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
  }
  throw new Error(`Unable to resolve relative import "${specifier}" from ${fromDir}`);
}

const RELATIVE_IMPORT_RE =
  /(?:from|import|require)\s*\(?\s*['"](\.\.?\/[^'"]+)['"]/g;

function tracePackageFiles(entryFiles, packageName, targetPrefix, files) {
  const packageRoot = findPackageRoot(entryFiles[0], packageName);
  const pkgJsonPath = resolve(packageRoot, 'package.json');
  files[`${targetPrefix}/package.json`] = readFileSync(pkgJsonPath, 'utf8');

  const visited = new Set();
  const queue = [...entryFiles];

  while (queue.length > 0) {
    const current = queue.pop();
    if (visited.has(current)) continue;
    visited.add(current);

    const rel = toPosix(relative(packageRoot, current));
    if (rel.startsWith('..')) {
      throw new Error(`Traced file ${current} escaped package root ${packageRoot}`);
    }
    const source = readFileSync(current, 'utf8');
    files[`${targetPrefix}/${rel}`] = source;

    if (current.endsWith('.json')) continue;
    const dir = dirname(current);
    for (const match of source.matchAll(RELATIVE_IMPORT_RE)) {
      const nextFile = resolveRelativeFile(dir, match[1]);
      if (!visited.has(nextFile)) queue.push(nextFile);
    }
  }
}

function collectBundleFiles() {
  const files = {
    'package.json': JSON.stringify(
      { name: 'agentos-page-atlas-standalone', private: true, type: 'module' },
      null,
      2,
    ) + '\n',
    'vendors/_shared/harness.mjs': readFileSync(
      resolve(repoRoot, 'vendors', '_shared', 'harness.mjs'),
      'utf8',
    ),
  };

  const localNames = [
    'api.mjs',
    'outline.mjs',
    'slices.mjs',
    'build-index.mjs',
    'runtime.mjs',
    'atlas.mjs',
    'premise.mjs',
    'brief.mjs',
    'search.mjs',
    'server.mjs',
    'dev-split.mjs',
    'evidence.json',
    'fast.json',
    'balanced.json',
    'accurate.json',
  ];
  for (const name of localNames) {
    files[`vendors/longmemeval-v2/${name}`] = readFileSync(resolve(here, name), 'utf8');
  }

  const tokenizerMain = fileURLToPath(import.meta.resolve('gpt-tokenizer'));
  const tokenizerCl100k = fileURLToPath(import.meta.resolve('gpt-tokenizer/encoding/cl100k_base'));
  tracePackageFiles(
    [tokenizerMain, tokenizerCl100k],
    'gpt-tokenizer',
    'node_modules/gpt-tokenizer',
    files,
  );
  const tokenizerRoot = findPackageRoot(tokenizerMain, 'gpt-tokenizer');
  const tokenizerPkg = JSON.parse(files['node_modules/gpt-tokenizer/package.json']);
  tokenizerPkg.exports = {
    ...(typeof tokenizerPkg.exports === 'object' && tokenizerPkg.exports !== null
      ? tokenizerPkg.exports
      : {}),
    '.': './' + toPosix(relative(tokenizerRoot, tokenizerMain)),
    './encoding/cl100k_base': './' + toPosix(relative(tokenizerRoot, tokenizerCl100k)),
    './encoding/cl100k_base.js': './' + toPosix(relative(tokenizerRoot, tokenizerCl100k)),
  };
  files['node_modules/gpt-tokenizer/package.json'] = JSON.stringify(tokenizerPkg, null, 2) + '\n';

  const vendorPkgPath = resolve(repoRoot, 'vendors', 'agentos', 'package.json');
  const resolver = createRequire(existsSync(vendorPkgPath) ? vendorPkgPath : import.meta.url);
  const pageAtlasEntry = resolver.resolve('@framers/agentos/memory/page-atlas');
  const bm25Candidate = resolve(dirname(pageAtlasEntry), '..', '..', 'rag', 'search', 'BM25Index.js');
  const rerankEntryCandidate = resolve(dirname(pageAtlasEntry), '..', '..', 'rag', 'reranking', 'index.js');
  const rerankWorkerCandidate = resolve(
    dirname(pageAtlasEntry),
    '..',
    '..',
    'rag',
    'reranking',
    'providers',
    'localRerankWorker.js',
  );
  const agentosEntries = [
    pageAtlasEntry,
    ...[bm25Candidate, rerankEntryCandidate, rerankWorkerCandidate].filter(candidate =>
      existsSync(candidate),
    ),
  ];
  tracePackageFiles(agentosEntries, '@framers/agentos', 'node_modules/@framers/agentos', files);

  const agentosResolver = createRequire(pageAtlasEntry);
  const naturalMod = agentosResolver('natural');
  const naturalResolved = naturalMod?.default ?? naturalMod?.['module.exports'] ?? naturalMod;
  if (!Array.isArray(naturalResolved?.stopwords) || naturalResolved.stopwords.length === 0) {
    throw new Error('Could not resolve non-empty stopwords list from build-time natural package');
  }
  files['node_modules/natural/package.json'] =
    JSON.stringify(
      {
        name: 'natural',
        version: '8.2.6-stopwords-subset',
        private: true,
        type: 'commonjs',
        main: './index.js',
      },
      null,
      2,
    ) + '\n';
  files['node_modules/natural/index.js'] =
    `'use strict';\nmodule.exports = { stopwords: ${JSON.stringify([...naturalResolved.stopwords])} };\n`;

  return Object.fromEntries(Object.keys(files).sort().map(key => [key, files[key]]));
}

function wrapBase64(b64, width = 100) {
  const lines = [];
  for (let i = 0; i < b64.length; i += width) {
    lines.push(b64.slice(i, i + width));
  }
  return lines.join('\n');
}

const files = collectBundleFiles();
const rawJson = Buffer.from(JSON.stringify(files), 'utf8');
const compressed = gzipSync(rawJson, { level: 9 });
const digest = createHash('sha256').update(compressed).digest('hex');
const wrappedPayload = wrapBase64(compressed.toString('base64'));

const pythonSource = `"""Standalone single-file AgentOS Page Atlas memory module for LongMemEval-V2.

Satisfies leaderboard/submission_utils.py:require_single_file while remaining a
directly importable, runnable Python module embedding the Page Atlas Node runtime.
"""
from __future__ import annotations

import atexit
import base64
import gzip
import hashlib
import json
import os
from pathlib import Path
import selectors
import shutil
import subprocess
import sys
import tempfile
import threading
from time import monotonic
from uuid import uuid4
import weakref

try:
    import memory_modules.memory as _memory_mod  # type: ignore[import-not-found]
    Memory = _memory_mod.Memory
    MemoryContextItem = _memory_mod.MemoryContextItem
    require = _memory_mod.require
    register_memory = getattr(_memory_mod, "register_memory", lambda _cls: None)
except ModuleNotFoundError:
    MemoryContextItem = dict  # type: ignore[misc,assignment]

    def register_memory(_cls):  # type: ignore[misc]
        return None

    def require(condition: bool, message: str) -> None:
        if not condition:
            raise RuntimeError(message)

    class Memory:  # type: ignore[no-redef]
        def __init__(self, memory_params: dict[str, object]) -> None:
            self.memory_params = dict(memory_params)
            self._active_query_context: dict[str, str] = {}

        def set_query_context(self, *, query_invocation_id: str | None = None) -> None:
            self._active_query_context = (
                {"query_invocation_id": query_invocation_id} if query_invocation_id else {}
            )

        def get_query_context(self) -> dict[str, str]:
            return dict(self._active_query_context)

        def clear_query_context(self) -> None:
            self._active_query_context = {}


BUNDLE_SHA256 = "${digest}"
BUNDLE_GZIP_B64 = """
${wrappedPayload}
""".strip()

TIMEOUT = {"open": 600, "insert": 120, "finalize": 120, "query": 180, "close": 30}
PERSISTENCE_ERROR = "AgentOS cannot save or load memory. It rebuilds its view from the index on insert."
_EXTRACT_LOCK = threading.Lock()
_EXTRACTED_ROOT: Path | None = None


def _link_host_node_modules(staging: Path) -> None:
    """Link optional native/external third-party Node dependencies without replacing pinned @framers/agentos."""
    bundled_nm = staging / "node_modules"
    candidates: list[Path] = []
    env_nm = os.environ.get("AGENTOS_NODE_MODULES")
    if env_nm:
        candidates.append(Path(env_nm))
    cwd = Path.cwd()
    here_dir = Path(__file__).resolve().parent
    candidates.extend([
        cwd / "vendors" / "agentos" / "node_modules",
        cwd / "node_modules",
        here_dir / "vendors" / "agentos" / "node_modules",
        here_dir / "node_modules",
    ])
    for host_nm in candidates:
        if not host_nm.is_dir():
            continue
        for entry in host_nm.iterdir():
            if entry.name.startswith(".") or entry.name in ("@framers", "gpt-tokenizer", "natural"):
                continue
            dest = bundled_nm / entry.name
            if not dest.exists():
                dest.symlink_to(entry.resolve())


def ensure_runtime_extracted() -> Path:
    global _EXTRACTED_ROOT
    if _EXTRACTED_ROOT is not None and (_EXTRACTED_ROOT / ".ready").is_file():
        return _EXTRACTED_ROOT
    with _EXTRACT_LOCK:
        if _EXTRACTED_ROOT is not None and (_EXTRACTED_ROOT / ".ready").is_file():
            return _EXTRACTED_ROOT
        compressed = base64.b64decode(BUNDLE_GZIP_B64)
        actual_hash = hashlib.sha256(compressed).hexdigest()
        require(actual_hash == BUNDLE_SHA256, "Embedded Page Atlas bundle checksum mismatch")
        manifest: dict[str, str] = json.loads(gzip.decompress(compressed).decode("utf-8"))
        staging = Path(tempfile.mkdtemp(prefix="agentos-page-atlas-"))
        os.chmod(staging, 0o700)
        staging_resolved = staging.resolve()
        for rel_path, content in manifest.items():
            dest = (staging / rel_path).resolve()
            require(staging_resolved in dest.parents, f"Unsafe bundle path: {rel_path}")
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_text(content, encoding="utf-8")
        _link_host_node_modules(staging)
        (staging / ".ready").write_text(BUNDLE_SHA256, encoding="ascii")
        atexit.register(shutil.rmtree, str(staging), True)
        _EXTRACTED_ROOT = staging
        return staging


def _bundle_env() -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if not k.startswith("READER_")}
    env["AGENTOS_STANDALONE_BUNDLE"] = "1"
    return env


def _server_command() -> list[str]:
    root = ensure_runtime_extracted()
    return ["node", str(root / "vendors" / "longmemeval-v2" / "server.mjs")]


def build_index(argv: list[str]) -> int:
    root = ensure_runtime_extracted()
    script = root / "vendors" / "longmemeval-v2" / "build-index.mjs"
    completed = subprocess.run(["node", str(script), *argv], check=False, env=_bundle_env())
    return completed.returncode


def exchange(child, command):
    deadline = monotonic() + TIMEOUT[command["op"]]
    data = memoryview((json.dumps(command) + "\\n").encode("ascii"))
    reply = bytearray()
    with selectors.DefaultSelector() as selector:
        selector.register(child.stdin, selectors.EVENT_WRITE)
        while True:
            remaining = deadline - monotonic()
            if remaining <= 0 or not selector.select(remaining):
                raise TimeoutError("pipe deadline expired")
            if data:
                data = data[os.write(child.stdin.fileno(), data):]
                if not data:
                    selector.unregister(child.stdin)
                    selector.register(child.stdout, selectors.EVENT_READ)
            else:
                chunk = os.read(child.stdout.fileno(), 65536)
                require(bool(chunk), "server closed stdout")
                reply.extend(chunk)
                if b"\\n" in chunk:
                    return json.loads(reply)


class _Server:
    def __init__(self):
        self.lock = threading.RLock()
        self.process = None
        self.references = {}
        self.failure = None

    def send(self, op, *, view, **fields):
        with self.lock:
            label = f"AgentOS {op} for view {view}"
            require(not self.failure, f"{label} failed after {self.failure}")
            if self.process is None:
                env = _bundle_env()
                self.process = subprocess.Popen(
                    _server_command(),
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    bufsize=0,
                    env=env,
                )
                os.set_blocking(self.process.stdin.fileno(), False)
                os.set_blocking(self.process.stdout.fileno(), False)
            child = self.process
            try:
                result = exchange(child, dict(op=op, view=view, **fields))
                require(result.get("ok") is True, result.get("error", "invalid server response"))
                return result
            except Exception as exc:
                self.failure = f"{label} failed: {exc}"
                child.kill()
                child.wait(timeout=TIMEOUT["close"])
                raise RuntimeError(self.failure) from exc

    def insert(self, view, params, trajectory):
        ref = (params["index"], params.get("notesModel"), id(trajectory))
        with self.lock:
            if ref in self.references:
                self.send("insert", view=view, key=self.references[ref][1])
            else:
                result = self.send("insert", view=view, trajectory=trajectory)
                self.references[ref] = (trajectory, result["key"])

    def stop(self):
        with self.lock:
            child = self.process
            if child is None:
                return
            try:
                child.stdin.close()
                code = child.wait(timeout=TIMEOUT["close"])
                require(not self.failure, str(self.failure))
                require(code == 0, f"AgentOS server exited with status {code}")
            except subprocess.TimeoutExpired as exc:
                self.failure = "AgentOS close for all views exceeded the shutdown deadline"
                child.kill()
                child.wait(timeout=TIMEOUT["close"])
                raise RuntimeError(self.failure) from exc
            finally:
                child.stdout.close()
                self.process = None
                self.references.clear()

    def release(self, view):
        with self.lock:
            if self.process is not None and not self.failure:
                self.send("close", view=view)


_server = _Server()
atexit.register(_server.stop)


class AgentOSMemory(Memory):
    memory_type = "agentos"

    def __init__(self, memory_params: dict[str, object]) -> None:
        super().__init__(memory_params)
        self.view = uuid4().hex
        self._dirty = False
        _server.send("open", view=self.view, config=memory_params)
        self.close = weakref.finalize(self, _server.release, self.view)

    @staticmethod
    def shutdown() -> None:
        _server.stop()

    def save_memory(self, output_dir: str | Path) -> None:
        raise RuntimeError(PERSISTENCE_ERROR)

    @classmethod
    def reconcile_loaded_memory_config(cls, saved_config, requested_config):
        raise RuntimeError(PERSISTENCE_ERROR)

    def _load_backend(self, input_dir: Path) -> None:
        raise RuntimeError(PERSISTENCE_ERROR)

    def insert(self, trajectory: dict[str, object]) -> None:
        _server.insert(self.view, self.memory_params, trajectory)
        self._dirty = True

    def finalize(self) -> None:
        if self._dirty:
            _server.send("finalize", view=self.view)
            self._dirty = False

    def set_query_context(self, *, query_invocation_id: str | None = None) -> None:
        parent_setter = getattr(super(), "set_query_context", None)
        if callable(parent_setter):
            parent_setter(query_invocation_id=query_invocation_id)

    def query(self, query: str, query_image: str | None = None) -> list[MemoryContextItem]:
        self._dirty = False
        return _server.send("query", view=self.view, question=query, image=query_image)["items"]


METHODS = {
    "agentos_evidence": "evidence",
    "agentos_fast": "fast",
    "agentos_balanced": "balanced",
    "agentos_accurate": "accurate",
}

if callable(register_memory):
    register_memory(AgentOSMemory)


def register_with_harness(index_dir: str | Path, *, notes_model: str | None = None) -> None:
    """Register AgentOSMemory and all four operating points with LongMemEval-V2 evaluation.run_eval."""
    from evaluation import run_eval  # type: ignore[import-not-found]
    from memory_modules.memory import register_memory as _reg  # type: ignore[import-not-found]

    _reg(AgentOSMemory)
    run_eval.METHODS.update(METHODS)
    resolved_index = str(Path(index_dir).resolve())

    def _build_config(args, _data_root):
        setting = METHODS[args.method]
        params: dict[str, object] = {"index": resolved_index, "setting": setting}
        if notes_model is not None:
            params["notesModel"] = notes_model
        return {"memory_type": AgentOSMemory.memory_type, "memory_params": params}

    run_eval.build_memory_config = _build_config


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--build-index":
        raise SystemExit(build_index(sys.argv[2:]))
    ensure_runtime_extracted()
`;

const outPath = resolve(values.out);
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, pythonSource, 'utf8');
console.log(
  JSON.stringify({
    out: outPath,
    bundledFiles: Object.keys(files).length,
    compressedBytes: compressed.byteLength,
    sha256: digest,
  }),
);
