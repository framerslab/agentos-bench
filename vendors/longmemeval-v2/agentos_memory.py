from __future__ import annotations

import atexit
import json
import os
from pathlib import Path
import selectors
import subprocess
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

TIMEOUT = {"open": 600, "insert": 120, "finalize": 120, "query": 180, "close": 30}
PERSISTENCE_ERROR = "AgentOS cannot save or load memory. It rebuilds its view from the index on insert."


def _server_command() -> list[str]:
    return ["node", str(Path(__file__).with_name("server.mjs"))]


def exchange(child, command):
    # A child stuck before reading stdin can block even the first write of a large session.
    deadline = monotonic() + TIMEOUT[command["op"]]
    data = memoryview((json.dumps(command) + "\n").encode("ascii"))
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
                require(chunk, "server closed stdout")
                reply.extend(chunk)
                if b"\n" in chunk:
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
            # A new child would have none of the views expected by queued requests.
            require(not self.failure, f"{label} failed after {self.failure}")
            if self.process is None:
                env = {k: v for k, v in os.environ.items() if not k.startswith("READER_")}
                self.process = subprocess.Popen(
                    _server_command(), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                    bufsize=0, env=env,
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
        # The harness reuses immutable dicts. Retain the object itself to prevent id reuse.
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
                require(not self.failure, self.failure)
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
        # Reject before the harness starts a model for a view it cannot restore.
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


if callable(register_memory):
    register_memory(AgentOSMemory)
