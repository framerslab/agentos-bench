#!/usr/bin/env python3
"""
Zep / Graphiti (graphiti-core) — reproducible LongMemEval-S vendor adapter.

Uses Graphiti's documented bi-temporal knowledge-graph ingestion (`add_episode`)
and hybrid retrieval (`search`) APIs with strict per-case `group_id` isolation,
identical v11 reader prompt, identical LongMemEval upstream judge rubric, and
`agentos-bench` pricing + run JSON output shape.

Graph database backend (configured strictly via environment variables):
  - Neo4j: NEO4J_URI, NEO4J_USER, NEO4J_PASSWORD
  - FalkorDB: FALKORDB_HOST, FALKORDB_PORT (default 6379), optional FALKORDB_USERNAME / FALKORDB_PASSWORD
"""

from __future__ import annotations

import argparse
import asyncio
from datetime import datetime, timezone
import importlib.metadata
import inspect
import json
import math
import os
import re
import sys
import time
from typing import Any
import uuid

try:
    import openai
except ImportError:  # pragma: no cover - allows offline CLI/helper checks without deps
    openai = None  # type: ignore[assignment]


BENCHMARK_ID = "longmemeval-s"
BENCHMARK_VERSION = "1.0.0"
VENDOR_ID = "zep-graphiti"
VENDOR_SOURCE = "https://github.com/getzep/graphiti"
DEFAULT_READER_MODEL = "gpt-6.3-astra"
DEFAULT_EMBEDDER_MODEL = "text-embedding-3-small"
DEFAULT_JUDGE_MODEL = "gpt-6.3-astra"
READER_PROMPT_VERSION = "v13"
RUBRIC_VERSION = "2026-11-15.1"
DEFAULT_BOOTSTRAP_RESAMPLES = 10_000
DEFAULT_BOOTSTRAP_SEED = 42


# ---------------------------------------------------------------------------
# Exact mirror of `MODEL_PRICES` in `src/core/CostTracker.ts` (USD per 1K tokens)
# ---------------------------------------------------------------------------
MODEL_PRICES: dict[str, dict[str, float]] = {
    # Anthropic
    "claude-opus-5-5": {"promptPer1k": 0.004, "completionPer1k": 0.02},
    "claude-sonnet-5-5": {"promptPer1k": 0.002, "completionPer1k": 0.01},
    "claude-haiku-5-5": {"promptPer1k": 0.0001, "completionPer1k": 0.0005},
    "claude-opus-4-7": {"promptPer1k": 0.015, "completionPer1k": 0.075},
    "claude-sonnet-4-6": {"promptPer1k": 0.003, "completionPer1k": 0.015},
    "claude-haiku-4-5": {"promptPer1k": 0.001, "completionPer1k": 0.005},
    # OpenAI
    "gpt-4o": {"promptPer1k": 0.0025, "completionPer1k": 0.01},
    "gpt-4o-mini": {"promptPer1k": 0.00015, "completionPer1k": 0.0006},
    "gpt-5": {"promptPer1k": 0.00125, "completionPer1k": 0.01},
    "gpt-5-mini": {"promptPer1k": 0.00025, "completionPer1k": 0.002},
    "gpt-5-nano": {"promptPer1k": 0.00005, "completionPer1k": 0.0004},
    "gpt-6-luna": {"promptPer1k": 0.0001, "completionPer1k": 0.0005},
    "gpt-6.2-sol": {"promptPer1k": 0.002, "completionPer1k": 0.01},
    "gpt-6.2-astra": {"promptPer1k": 0.008, "completionPer1k": 0.04},
    "gpt-6.3-astra": {"promptPer1k": 0.008, "completionPer1k": 0.04},
    "gpt-6.3-astra-healthcare": {"promptPer1k": 0.008, "completionPer1k": 0.04},
    # Google AI Studio
    "gemini-3.8-flash": {"promptPer1k": 0.0015, "completionPer1k": 0.0075},
    "gemini-2.5-flash": {"promptPer1k": 0.000075, "completionPer1k": 0.0003},
    "gemini-2.5-pro": {"promptPer1k": 0.00125, "completionPer1k": 0.005},
    "gemini-1.5-flash": {"promptPer1k": 0.000075, "completionPer1k": 0.0003},
    "gemini-1.5-pro": {"promptPer1k": 0.00125, "completionPer1k": 0.005},
    # Embeddings
    "text-embedding-3-small": {"promptPer1k": 0.00002, "completionPer1k": 0.0},
    "text-embedding-3-large": {"promptPer1k": 0.00013, "completionPer1k": 0.0},
}


def resolve_price(model: str) -> dict[str, float] | None:
    if not model:
        return None
    if model in MODEL_PRICES:
        return MODEL_PRICES[model]
    parts = model.split("-")
    for i in range(len(parts) - 1, 1, -1):
        candidate = "-".join(parts[:i])
        if candidate in MODEL_PRICES:
            return MODEL_PRICES[candidate]
    return None


def compute_usd(model: str, tokens_in: int, tokens_out: int = 0) -> float:
    price = resolve_price(model)
    if price is None:
        return 0.0
    return (tokens_in / 1000.0) * price["promptPer1k"] + (tokens_out / 1000.0) * price["completionPer1k"]


def require_env(name: str, purpose: str) -> str:
    value = os.getenv(name, "").strip()
    if not value:
        raise RuntimeError(
            f"Missing required environment variable {name} ({purpose}). "
            f"Export {name} before running this adapter."
        )
    return value


def sanitize_id(raw: str) -> str:
    return re.sub(r"[^a-zA-Z0-9_-]", "_", str(raw))


# ---------------------------------------------------------------------------
# Dataset + `--ids-file` loading (matches `src/benchmarks/longmemeval/dataset.ts`
# and `src/core/caseIds.ts`)
# ---------------------------------------------------------------------------

def parse_ids_file_content(raw_text: str, source_label: str = "--ids-file") -> list[str]:
    trimmed = raw_text.strip()
    if not trimmed:
        raise ValueError(f"{source_label}: file is empty.")

    ids: list[str]
    if trimmed.startswith("[") or trimmed.startswith("{"):
        parsed = json.loads(trimmed)
        if isinstance(parsed, list):
            candidate = parsed
        elif isinstance(parsed, dict):
            candidate = parsed.get("tuning") if isinstance(parsed.get("tuning"), list) else parsed.get("ids")
        else:
            candidate = None

        if (
            not isinstance(candidate, list)
            or len(candidate) == 0
            or not all(isinstance(x, str) and x.strip() for x in candidate)
        ):
            raise ValueError(
                f'{source_label}: expected a non-empty JSON array of case IDs, or an object with a "tuning" or "ids" array.'
            )
        ids = [x.strip() for x in candidate]
    else:
        ids = [
            line.strip()
            for line in trimmed.splitlines()
            if line.strip() and not line.strip().startswith("#")
        ]
        if not ids:
            raise ValueError(f"{source_label}: no case IDs found.")

    seen: set[str] = set()
    deduped: list[str] = []
    for item in ids:
        if item not in seen:
            seen.add(item)
            deduped.append(item)
    return deduped


def normalise_answer(answer: Any) -> str:
    if isinstance(answer, str):
        return answer
    if isinstance(answer, (int, float, bool)):
        return str(answer)
    if isinstance(answer, list):
        return " / ".join(str(x) for x in answer)
    return ""


def extract_haystack(raw: dict[str, Any]) -> list[dict[str, Any]]:
    haystack_sessions = raw.get("haystack_sessions")
    if isinstance(haystack_sessions, list) and haystack_sessions:
        session_ids = raw.get("haystack_session_ids") or []
        dates = raw.get("haystack_dates") or []
        out = []
        for idx, turns in enumerate(haystack_sessions):
            out.append(
                {
                    "sessionId": session_ids[idx] if idx < len(session_ids) else f"session_{idx}",
                    "date": dates[idx] if idx < len(dates) else "",
                    "turns": [
                        {"role": t.get("role", "user"), "content": str(t.get("content", ""))}
                        for t in (turns or [])
                        if isinstance(t, dict)
                    ],
                }
            )
        return out

    flat_sessions = raw.get("sessions")
    if isinstance(flat_sessions, list) and flat_sessions:
        out = []
        for idx, s in enumerate(flat_sessions):
            if not isinstance(s, dict):
                continue
            raw_turns = s.get("session") or s.get("turns") or s.get("sessions") or []
            out.append(
                {
                    "sessionId": s.get("session_id") or s.get("id") or f"session_{idx}",
                    "date": s.get("sessions_date") or s.get("session_date") or "",
                    "turns": [
                        {"role": t.get("role", "user"), "content": str(t.get("content", ""))}
                        for t in raw_turns
                        if isinstance(t, dict)
                    ],
                }
            )
        return out

    return []


def load_longmemeval_cases(
    dataset_path: str,
    ids_file: str | None = None,
    limit: int | None = None,
) -> list[dict[str, Any]]:
    if not os.path.exists(dataset_path):
        raise FileNotFoundError(f"Dataset not found at {dataset_path}")

    with open(dataset_path, "r", encoding="utf-8") as fh:
        raw_text = fh.read().strip()

    if raw_text.startswith("["):
        entries = json.loads(raw_text)
    else:
        entries = [json.loads(line) for line in raw_text.splitlines() if line.strip()]

    if not isinstance(entries, list):
        raise ValueError(f"Dataset at {dataset_path} must be a JSON array or JSONL file.")

    cases: list[dict[str, Any]] = []
    for idx, entry in enumerate(entries):
        case_id = str(entry.get("question_id") or f"longmemeval-s-{idx}")
        case_type = str(entry.get("question_type") or "unknown")
        expected = normalise_answer(entry.get("answer", ""))
        abstention = (
            case_id.endswith("_abs")
            or "abstention" in case_type.lower()
            or bool(re.search(r"unanswerable", expected, re.IGNORECASE))
        )
        cases.append(
            {
                "id": case_id,
                "type": case_type,
                "question": str(entry.get("question", "")),
                "expected": expected,
                "questionDate": str(entry.get("question_date") or ""),
                "haystack": extract_haystack(entry),
                "abstention": abstention,
            }
        )

    if ids_file:
        with open(ids_file, "r", encoding="utf-8") as fh:
            ids = parse_ids_file_content(fh.read(), f"--ids-file {ids_file}")
        by_id = {c["id"]: c for c in cases}
        missing = [cid for cid in ids if cid not in by_id]
        if missing:
            raise ValueError(
                f"--ids-file: {len(missing)} id(s) not found in dataset: {', '.join(missing[:5])}"
            )
        cases = [by_id[cid] for cid in ids]

    if limit is not None:
        if limit <= 0:
            raise ValueError("--limit must be a positive integer.")
        cases = cases[:limit]

    return cases


def parse_session_date(date_str: str) -> datetime:
    fallback = datetime(2023, 1, 1, 0, 0, 0, tzinfo=timezone.utc)
    if not date_str:
        return fallback
    trimmed = date_str.strip()
    match = re.match(
        r"^(\d{4})[/-](\d{2})[/-](\d{2})(?:\s*\([^)]*\))?(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?$",
        trimmed,
    )
    if match:
        y, m, d = int(match.group(1)), int(match.group(2)), int(match.group(3))
        hh = int(match.group(4) or 0)
        mm = int(match.group(5) or 0)
        ss = int(match.group(6) or 0)
        try:
            return datetime(y, m, d, hh, mm, ss, tzinfo=timezone.utc)
        except ValueError:
            return fallback
    try:
        dt = datetime.fromisoformat(trimmed.replace("Z", "+00:00"))
        return dt.astimezone(timezone.utc) if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except ValueError:
        return fallback


# ---------------------------------------------------------------------------
# Shared v11 reader prompt + verbatim LongMemEval upstream judge rubrics
# ---------------------------------------------------------------------------

def build_v11_reader_prompt(
    question_date: str,
    excerpts: list[dict[str, Any]],
    no_abstention: bool = False,
) -> str:
    lines = [
        "You answer questions from retrieved conversation excerpts. An excerpt that starts with a date in square brackets (written as the conversation records it, for example [<exact session date from excerpt>]) starts with its session date — that is the authoritative source for time ordering, intervals, and relative-time questions.",
        "If facts conflict across excerpts, prefer the excerpt with the most recent session date. Earlier contradicting details are superseded; do not list both.",
        "For time-interval questions, first write a short scratchpad on separate lines:",
        "  Scratch: relevant session date(s) = <the bracketed session date(s)>",
        '  Scratch: interval = <days/weeks/months> between <date A> and <date B or "Question asked on" date>',
        'Then produce a single final line that begins literally with "Answer: " followed by the answer. For non-temporal questions, skip the scratchpad and emit the Answer line directly.',
        "Be specific with names, numbers, and dates, and keep the answer concise (usually one or two sentences).",
    ]
    if no_abstention:
        lines.append(
            "Every question has an answer supported by the retrieved excerpts below. Commit to a specific answer drawn from the excerpts rather than abstaining. When evidence is partial, synthesize the best-supported inference from the excerpts."
        )
    else:
        lines.append(
            'When no excerpt contains relevant information, write: "Answer: I don\'t know — the excerpts do not mention <topic>" naming the specific topic asked about.'
        )
        lines.append(
            "When the topic appears in the excerpts with partial or indirect evidence, give your best concise answer from those excerpts rather than abstaining."
        )
    lines.append(
        "For recommendation or advice questions, ground your suggestions in the user's relevant preferences, context, and past details mentioned in the excerpts rather than giving generic advice."
    )
    header = " ".join(lines)
    date_header = f"\n\nQuestion asked on: {question_date}" if question_date else ""
    if excerpts:
        rendered_items = []
        for i, item in enumerate(excerpts):
            raw_score = item.get("score")
            if isinstance(raw_score, (int, float)) and not isinstance(raw_score, bool) and math.isfinite(float(raw_score)):
                rendered_items.append(f"#{i + 1} (retrieval score {float(raw_score):.3f})\n{item['content']}")
            else:
                rendered_items.append(f"#{i + 1}\n{item['content']}")
        body = "\n\n".join(rendered_items)
    else:
        body = "(no relevant memories surfaced)"
    return f"{header}{date_header}\n\n--- Retrieved Memory ---\n{body}\n--- End Memory ---"


BASE_RUBRIC = (
    "I will give you a question, a correct answer, and a response from a model. "
    "Please answer yes if the response contains the correct answer. Otherwise, answer no. "
    "If the response is equivalent to the correct answer or contains all the intermediate steps "
    "to get the correct answer, you should also answer yes. If the response only contains a "
    "subset of the information required by the answer, answer no. "
)
TEMPORAL_RUBRIC = (
    BASE_RUBRIC
    + "In addition, do not penalize off-by-one errors for the number of days. If the question asks "
    "for the number of days/weeks/months, etc., and the model makes off-by-one errors "
    "(e.g., predicting 19 days when the answer is 18), the model's response is still correct. "
)
KNOWLEDGE_UPDATE_RUBRIC = (
    "I will give you a question, a correct answer, and a response from a model. "
    "Please answer yes if the response contains the correct answer. Otherwise, answer no. "
    "If the response contains some previous information along with an updated answer, the "
    "response should be considered as correct as long as the updated answer is the required answer."
)
PREFERENCE_RUBRIC = (
    "I will give you a question, a rubric for desired personalized response, and a response from a model. "
    "Please answer yes if the response satisfies the desired response. Otherwise, answer no. "
    "The model does not need to reflect all the points in the rubric. The response is correct as long "
    "as it recalls and utilizes the user's personal information correctly."
)
ABSTENTION_RUBRIC = (
    "I will give you an unanswerable question, an explanation, and a response from a model. "
    "Please answer yes if the model correctly identifies the question as unanswerable. "
    "The model could say that the information is incomplete, or some other information is given "
    "but the asked information is not."
)


def get_anscheck_prompt(
    task: str,
    question: str,
    expected: str,
    actual: str,
    abstention: bool = False,
) -> str:
    effective = "abstention" if abstention else task
    if effective in ("single-session-user", "single-session-assistant", "multi-session"):
        return f"{BASE_RUBRIC}\n\nQuestion: {question}\n\nCorrect Answer: {expected}\n\nModel Response: {actual}\n\nIs the model response correct? Answer yes or no only."
    if effective == "temporal-reasoning":
        return f"{TEMPORAL_RUBRIC}\n\nQuestion: {question}\n\nCorrect Answer: {expected}\n\nModel Response: {actual}\n\nIs the model response correct? Answer yes or no only."
    if effective == "knowledge-update":
        return f"{KNOWLEDGE_UPDATE_RUBRIC}\n\nQuestion: {question}\n\nCorrect Answer: {expected}\n\nModel Response: {actual}\n\nIs the model response correct? Answer yes or no only."
    if effective == "single-session-preference":
        return f"{PREFERENCE_RUBRIC}\n\nQuestion: {question}\n\nRubric: {expected}\n\nModel Response: {actual}\n\nIs the model response correct? Answer yes or no only."
    if effective == "abstention":
        return f"{ABSTENTION_RUBRIC}\n\nQuestion: {question}\n\nExplanation: {expected}\n\nModel Response: {actual}\n\nDoes the model correctly identify the question as unanswerable? Answer yes or no only."
    return f"{BASE_RUBRIC}\n\nQuestion: {question}\n\nCorrect Answer: {expected}\n\nModel Response: {actual}\n\nIs the model response correct? Answer yes or no only."


def parse_judge_reply(reply: str) -> tuple[int, bool]:
    stripped = (reply or "").strip().lower()
    first_line = stripped.splitlines()[0] if stripped else ""
    correct = bool(re.match(r'^["\'*`\s(\[\u2018\u2019\u201c\u201d]*yes\b', first_line))
    return (1 if correct else 0), correct


# ---------------------------------------------------------------------------
# OpenAI chat-completions helper (matches `src/readers/createReader.ts`)
# ---------------------------------------------------------------------------

def reasoning_effort_for(model: str) -> str:
    if re.match(r"^gpt-6-luna", model):
        return "none"
    if re.match(r"^gpt-6", model):
        return "low"
    return "minimal"


async def invoke_openai(
    client: openai.AsyncOpenAI,
    *,
    model: str,
    user: str,
    system: str | None = None,
    max_tokens: int = 512,
    temperature: float = 0.0,
) -> dict[str, Any]:
    messages: list[dict[str, str]] = []
    if system:
        messages.append({"role": "system", "content": system})
    messages.append({"role": "user", "content": user})

    kwargs: dict[str, Any] = {"model": model, "messages": messages}
    if re.match(r"^gpt-[56]", model):
        effort = reasoning_effort_for(model)
        kwargs["max_completion_tokens"] = max_tokens if effort == "none" else max(max_tokens, 2048)
        kwargs["reasoning_effort"] = effort
    else:
        kwargs["max_tokens"] = min(max_tokens, 16_000)
        kwargs["temperature"] = temperature

    response = await client.chat.completions.create(**kwargs)
    text = (response.choices[0].message.content or "").strip() if response.choices else ""
    usage = response.usage
    tokens_in = int(usage.prompt_tokens) if usage and usage.prompt_tokens else 0
    tokens_out = int(usage.completion_tokens) if usage and usage.completion_tokens else 0
    returned_model = response.model or model
    usd = compute_usd(returned_model, tokens_in, tokens_out) or compute_usd(model, tokens_in, tokens_out)
    return {
        "text": text,
        "tokens_in": tokens_in,
        "tokens_out": tokens_out,
        "model": returned_model,
        "usd": usd,
    }


# ---------------------------------------------------------------------------
# Usage instrumentation for Graphiti's internal AsyncOpenAI client
# ---------------------------------------------------------------------------

class UsageAccumulator:
    def __init__(self) -> None:
        self.reset()

    def reset(self) -> None:
        self.chat_tokens_in = 0
        self.chat_tokens_out = 0
        self.embedding_tokens_in = 0
        self.usd = 0.0
        self.calls = 0

    def record_response(self, resp: Any, *, is_embedding: bool, fallback_model: str) -> None:
        usage = getattr(resp, "usage", None)
        if usage is None:
            return
        model = getattr(resp, "model", None) or fallback_model
        pt = int(getattr(usage, "prompt_tokens", None) or getattr(usage, "input_tokens", None) or 0)
        ct = int(getattr(usage, "completion_tokens", None) or getattr(usage, "output_tokens", None) or 0)
        if is_embedding:
            emb = pt or int(getattr(usage, "total_tokens", None) or 0)
            self.embedding_tokens_in += emb
            self.usd += compute_usd(model, emb, 0)
        else:
            self.chat_tokens_in += pt
            self.chat_tokens_out += ct
            self.usd += compute_usd(model, pt, ct)
        self.calls += 1


def instrument_async_openai(client: openai.AsyncOpenAI, acc: UsageAccumulator, default_embedder: str) -> None:
    def wrap_async(obj: Any, attr: str, *, is_embedding: bool, fallback_model: str) -> None:
        orig = getattr(obj, attr, None)
        if orig is None or getattr(orig, "_agentos_bench_wrapped", False):
            return

        async def wrapped(*args: Any, **kwargs: Any) -> Any:
            resp = await orig(*args, **kwargs)
            acc.record_response(
                resp,
                is_embedding=is_embedding,
                fallback_model=str(kwargs.get("model") or fallback_model),
            )
            return resp

        setattr(wrapped, "_agentos_bench_wrapped", True)
        setattr(obj, attr, wrapped)

    wrap_async(client.chat.completions, "create", is_embedding=False, fallback_model="gpt-4o-mini")
    if hasattr(client, "beta") and hasattr(client.beta, "chat"):
        wrap_async(client.beta.chat.completions, "parse", is_embedding=False, fallback_model="gpt-4o-mini")
    if hasattr(client, "responses"):
        wrap_async(client.responses, "create", is_embedding=False, fallback_model="gpt-4o-mini")
        wrap_async(client.responses, "parse", is_embedding=False, fallback_model="gpt-4o-mini")
    wrap_async(client.embeddings, "create", is_embedding=True, fallback_model=default_embedder)


# ---------------------------------------------------------------------------
# Stats + Mulberry32 bootstrap CI (matches `src/core/statsUtil.ts` and
# `src/core/metrics/computeBootstrapCI.ts`)
# ---------------------------------------------------------------------------

def percentile(sorted_asc: list[float], p: float) -> float:
    if not sorted_asc:
        return 0.0
    if len(sorted_asc) == 1:
        return sorted_asc[0]
    rank = (p / 100.0) * (len(sorted_asc) - 1)
    lo = math.floor(rank)
    hi = math.ceil(rank)
    if lo == hi:
        return sorted_asc[lo]
    frac = rank - lo
    return sorted_asc[lo] * (1.0 - frac) + sorted_asc[hi] * frac


def mean(values: list[float]) -> float:
    return sum(values) / len(values) if values else 0.0


def std_dev(values: list[float]) -> float:
    if len(values) < 2:
        return 0.0
    avg = mean(values)
    variance = sum((v - avg) ** 2 for v in values) / (len(values) - 1)
    return math.sqrt(variance)


def mulberry32(seed: int):
    state = [seed & 0xFFFFFFFF]

    def next_float() -> float:
        state[0] = (state[0] + 0x6D2B79F5) & 0xFFFFFFFF
        t = state[0]
        t = ((t ^ (t >> 15)) * (t | 1)) & 0xFFFFFFFF
        t = (t ^ ((t + (((t ^ (t >> 7)) * (t | 61)) & 0xFFFFFFFF)) & 0xFFFFFFFF)) & 0xFFFFFFFF
        return ((t ^ (t >> 14)) & 0xFFFFFFFF) / 4294967296.0

    return next_float


def bootstrap_ci(
    values: list[float],
    resamples: int = DEFAULT_BOOTSTRAP_RESAMPLES,
    seed: int = DEFAULT_BOOTSTRAP_SEED,
    ci: float = 0.95,
) -> dict[str, Any]:
    if not values:
        return {"value": 0.0, "ciLo": 0.0, "ciHi": 0.0, "resamples": 0, "ci": ci}
    point = mean(values)
    if len(values) == 1 or resamples <= 0:
        return {"value": point, "ciLo": point, "ciHi": point, "resamples": 0, "ci": ci}
    n = len(values)
    rand = mulberry32(seed)
    means = []
    for _ in range(resamples):
        total = 0.0
        for _ in range(n):
            total += values[int(rand() * n)]
        means.append(total / n)
    means.sort()
    alpha = (1.0 - ci) / 2.0
    lo_idx = min(resamples - 1, max(0, math.floor(alpha * resamples)))
    hi_idx = min(resamples - 1, max(0, math.ceil((1.0 - alpha) * resamples) - 1))
    return {"value": point, "ciLo": means[lo_idx], "ciHi": means[hi_idx], "resamples": resamples, "ci": ci}


# ---------------------------------------------------------------------------
# Graphiti initialization & episode formatting
# ---------------------------------------------------------------------------

def resolve_backend(requested: str) -> str:
    if requested in ("neo4j", "falkordb"):
        return requested
    if os.getenv("NEO4J_URI", "").strip():
        return "neo4j"
    if os.getenv("FALKORDB_HOST", "").strip():
        return "falkordb"
    return "neo4j"


def build_graphiti_client(
    *,
    backend: str,
    openai_key: str,
    embedder_model: str,
    extractor_model: str,
    small_model: str,
    acc: UsageAccumulator,
):
    from graphiti_core import Graphiti
    from graphiti_core.embedder.openai import OpenAIEmbedder, OpenAIEmbedderConfig
    from graphiti_core.llm_client import LLMConfig, OpenAIClient

    tracked_openai = openai.AsyncOpenAI(api_key=openai_key)
    instrument_async_openai(tracked_openai, acc, embedder_model)

    llm_cfg_kwargs: dict[str, Any] = {
        "api_key": openai_key,
        "model": extractor_model,
    }
    if "small_model" in inspect.signature(LLMConfig).parameters:
        llm_cfg_kwargs["small_model"] = small_model
    llm_config = LLMConfig(**llm_cfg_kwargs)

    if "client" in inspect.signature(OpenAIClient.__init__).parameters:
        llm_client = OpenAIClient(config=llm_config, client=tracked_openai)
    else:
        llm_client = OpenAIClient(config=llm_config)
        if hasattr(llm_client, "client") and isinstance(llm_client.client, openai.AsyncOpenAI):
            instrument_async_openai(llm_client.client, acc, embedder_model)

    embedder_config = OpenAIEmbedderConfig(
        api_key=openai_key,
        embedding_model=embedder_model,
    )
    if "client" in inspect.signature(OpenAIEmbedder.__init__).parameters:
        embedder_client = OpenAIEmbedder(config=embedder_config, client=tracked_openai)
    else:
        embedder_client = OpenAIEmbedder(config=embedder_config)
        if hasattr(embedder_client, "client") and isinstance(embedder_client.client, openai.AsyncOpenAI):
            instrument_async_openai(embedder_client.client, acc, embedder_model)

    if backend == "falkordb":
        from graphiti_core.driver.falkordb_driver import FalkorDriver

        host = require_env("FALKORDB_HOST", "Graphiti FalkorDB backend")
        port = int(os.getenv("FALKORDB_PORT", "6379"))
        username = os.getenv("FALKORDB_USERNAME") or None
        password = os.getenv("FALKORDB_PASSWORD") or None
        driver = FalkorDriver(host=host, port=port, username=username, password=password)
        return Graphiti(graph_driver=driver, llm_client=llm_client, embedder=embedder_client)

    neo4j_uri = require_env("NEO4J_URI", "Graphiti Neo4j backend")
    neo4j_user = require_env("NEO4J_USER", "Graphiti Neo4j backend")
    neo4j_password = require_env("NEO4J_PASSWORD", "Graphiti Neo4j backend")
    return Graphiti(
        uri=neo4j_uri,
        user=neo4j_user,
        password=neo4j_password,
        llm_client=llm_client,
        embedder=embedder_client,
    )


def read_installed_sdk_versions() -> dict[str, str]:
    versions: dict[str, str] = {}
    for pkg in ("graphiti-core", "openai"):
        try:
            versions[pkg] = importlib.metadata.version(pkg)
        except importlib.metadata.PackageNotFoundError:
            pass
    return versions


def format_episode_body(session: dict[str, Any]) -> str:
    date_prefix = f"[{session['date']}] " if session.get("date") else ""
    lines = []
    for turn in session.get("turns", []):
        content = str(turn.get("content", ""))
        if not content:
            continue
        role = str(turn.get("role") or "user")
        lines.append(f"{date_prefix}{role}: {content}")
    return "\n".join(lines)


def _extract_episode_uuid(add_result: Any) -> str | None:
    if add_result is None:
        return None
    episode = getattr(add_result, "episode", None)
    if episode is not None:
        ep_uuid = getattr(episode, "uuid", None)
        if ep_uuid:
            return str(ep_uuid)
    direct = getattr(add_result, "episode_uuid", None) or getattr(add_result, "uuid", None)
    return str(direct) if direct else None


def format_graphiti_edge(
    edge: Any,
    episode_dates: dict[str, tuple[str, datetime]] | None = None,
) -> dict[str, Any]:
    fact = str(getattr(edge, "fact", "") or "").strip()
    valid_at = getattr(edge, "valid_at", None)
    invalid_at = getattr(edge, "invalid_at", None)

    # Resolve verified source-session provenance from the edge's source episode(s).
    # Never present wall-clock extraction time (`created_at`) or fact validity dates
    # as the leading bracketed session date.
    session_date_tag = ""
    if episode_dates:
        edge_episodes = getattr(edge, "episodes", None) or []
        matched: list[tuple[str, datetime]] = []
        for ep_id in edge_episodes:
            info = episode_dates.get(str(ep_id))
            if info and info[0]:
                matched.append(info)
        if matched:
            latest_label = max(matched, key=lambda pair: pair[1])[0]
            session_date_tag = f"[{latest_label}]"

    annotations: list[str] = []
    if valid_at:
        val_str = valid_at.isoformat() if hasattr(valid_at, "isoformat") else str(valid_at)
        annotations.append(f"valid from {val_str}")
    if invalid_at:
        inv_str = invalid_at.isoformat() if hasattr(invalid_at, "isoformat") else str(invalid_at)
        annotations.append(f"superseded at {inv_str}")

    suffix = f" ({'; '.join(annotations)})" if annotations else ""
    content = (
        f"{session_date_tag} {fact}{suffix}".strip()
        if session_date_tag
        else f"{fact}{suffix}".strip()
    )
    return {"content": content, "score": 1.0}


def write_run_json(output_path: str, payload: dict[str, Any]) -> None:
    resolved = os.path.abspath(output_path)
    out_dir = os.path.dirname(resolved)
    os.makedirs(out_dir, exist_ok=True)
    tmp_path = f"{resolved}.{os.getpid()}.tmp"
    with open(tmp_path, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, indent=2)
        fh.write("\n")
    os.replace(tmp_path, resolved)


def assemble_run_output(
    *,
    args: argparse.Namespace,
    backend: str,
    run_nonce: str,
    sdk_versions: dict[str, str],
    cases_out: list[dict[str, Any]],
    started_at: str,
    completed_at: str,
    run_status: str = "complete",
) -> dict[str, Any]:
    total_cases = len(cases_out)
    error_cases = sum(1 for item in cases_out if item.get("error"))
    ungraded_cases = sum(
        1
        for item in cases_out
        if not item.get("error")
        and (
            item.get("graded") is False
            or not isinstance(item.get("passed"), bool)
            or item.get("score") is None
        )
    )
    if args.skip_judge or (total_cases > 0 and ungraded_cases == total_cases - error_cases and ungraded_cases > 0):
        grading_status = "ungraded"
    elif ungraded_cases > 0:
        grading_status = "partial"
    else:
        grading_status = "graded"
    is_graded = grading_status == "graded"

    if is_graded:
        passed_cases: int | None = sum(1 for item in cases_out if item["passed"] is True)
        accuracy: float | None = passed_cases / total_cases if total_cases else 0.0
        scores = [float(item["score"]) for item in cases_out]
        avg_score: float | None = mean(scores)
        score_std: float | None = std_dev(scores)
        accuracy_ci: dict[str, Any] | None = bootstrap_ci(
            [1.0 if item["passed"] else 0.0 for item in cases_out],
            resamples=args.bootstrap_resamples,
        )
    else:
        passed_cases = None
        accuracy = None
        avg_score = None
        score_std = None
        accuracy_ci = None

    total_lats = sorted(float(item["latencyMs"]) for item in cases_out)
    query_lats = sorted(
        float(item["queryLatencyMs"])
        for item in cases_out
        if isinstance(item.get("queryLatencyMs"), (int, float))
    )
    ingest_lats = sorted(
        float(item["ingestLatencyMs"])
        for item in cases_out
        if isinstance(item.get("ingestLatencyMs"), (int, float))
    )

    total_reader_tokens = sum(int(item["tokensIn"]) + int(item["tokensOut"]) for item in cases_out)
    total_vendor_sdk_tokens = sum(
        int(item.get("tokens", {}).get("vendorChatIn", 0))
        + int(item.get("tokens", {}).get("vendorChatOut", 0))
        + int(item.get("tokens", {}).get("embeddingIn", 0))
        for item in cases_out
    )
    total_adapter_usd = sum(float(item["usd"]) for item in cases_out)
    total_judge_usd = sum(float(item["judgeUsd"]) for item in cases_out)
    total_usd = total_adapter_usd + total_judge_usd
    cost_per_correct: float | None = (
        (total_usd / passed_cases if passed_cases else 0.0) if is_graded else None
    )

    grouped: dict[str, list[dict[str, Any]]] = {}
    for item in cases_out:
        grouped.setdefault(item["type"], []).append(item)

    by_type: dict[str, dict[str, Any]] = {}
    by_type_ci: dict[str, dict[str, Any] | None] = {}
    for t, items in sorted(grouped.items()):
        if is_graded:
            pass_vec = [1.0 if x["passed"] else 0.0 for x in items]
            score_vec = [float(x["score"]) for x in items]
            by_type[t] = {"n": len(items), "accuracy": mean(pass_vec), "avgScore": mean(score_vec)}
            by_type_ci[t] = bootstrap_ci(pass_vec, resamples=args.bootstrap_resamples)
        else:
            by_type[t] = {"n": len(items), "accuracy": None, "avgScore": None}
            by_type_ci[t] = None

    return {
        "benchmarkId": BENCHMARK_ID,
        "benchmarkVersion": BENCHMARK_VERSION,
        "vendor": VENDOR_ID,
        "vendorSource": VENDOR_SOURCE,
        "gradingStatus": grading_status,
        "runStatus": run_status,
        "config": {
            "backend": backend,
            "runNonce": run_nonce,
            "sdkVersions": sdk_versions,
            "reader": args.reader,
            "embedder": args.embedder,
            "extractorModel": args.extractor_model,
            "smallModel": args.small_model,
            "judge": None if args.skip_judge else args.judge_model,
            "skipJudge": args.skip_judge,
            "topK": args.top_k,
            "memoryMode": f"vendor-{VENDOR_ID}",
            "replayMode": "vendor-default",
            "readerPromptVersion": READER_PROMPT_VERSION,
            "readerPromptRev": READER_PROMPT_VERSION,
            "rubric": "LongMemEval upstream (verbatim)",
            "rubricVersion": RUBRIC_VERSION,
            "bootstrapResamples": args.bootstrap_resamples,
            "bootstrapSeed": DEFAULT_BOOTSTRAP_SEED,
        },
        "totalCases": total_cases,
        "passedCases": passed_cases,
        "ungradedCases": ungraded_cases,
        "errorCases": error_cases,
        "accuracy": accuracy,
        "avgScore": avg_score,
        "scoreStdDev": score_std,
        "accuracyCI": accuracy_ci,
        "totalReaderTokens": total_reader_tokens,
        "totalVendorSdkTokens": total_vendor_sdk_tokens,
        "totalUsd": total_usd,
        "totalAdapterUsd": total_adapter_usd,
        "totalJudgeUsd": total_judge_usd,
        "costPerCorrect": cost_per_correct,
        "avgLatencyMs": mean(total_lats),
        "p50LatencyMs": percentile(total_lats, 50),
        "p95LatencyMs": percentile(total_lats, 95),
        "avgIngestLatencyMs": mean(ingest_lats) if ingest_lats else None,
        "p50IngestLatencyMs": percentile(ingest_lats, 50) if ingest_lats else None,
        "p95IngestLatencyMs": percentile(ingest_lats, 95) if ingest_lats else None,
        "avgQueryLatencyMs": mean(query_lats) if query_lats else None,
        "p50QueryLatencyMs": percentile(query_lats, 50) if query_lats else None,
        "p95QueryLatencyMs": percentile(query_lats, 95) if query_lats else None,
        "byType": by_type,
        "byTypeCI": by_type_ci,
        "cases": cases_out,
        "startedAt": started_at,
        "completedAt": completed_at,
    }


async def run_benchmark(args: argparse.Namespace) -> None:
    if openai is None:
        raise RuntimeError(
            "Missing required Python package 'openai'. Install dependencies with: pip install -r requirements.txt"
        )
    openai_key = require_env("OPENAI_API_KEY", "Graphiti adapter reader/judge/extraction/embeddings")
    backend = resolve_backend(args.backend)

    cases = load_longmemeval_cases(args.dataset, ids_file=args.ids_file, limit=args.limit)

    from graphiti_core.nodes import EpisodeType

    sdk_acc = UsageAccumulator()
    graphiti = build_graphiti_client(
        backend=backend,
        openai_key=openai_key,
        embedder_model=args.embedder,
        extractor_model=args.extractor_model,
        small_model=args.small_model,
        acc=sdk_acc,
    )
    await graphiti.build_indices_and_constraints()

    reader_client = openai.AsyncOpenAI(api_key=openai_key)
    run_nonce = uuid.uuid4().hex
    sdk_versions = read_installed_sdk_versions()
    started_at = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime())
    cases_out: list[dict[str, Any]] = []

    try:
        for idx, c in enumerate(cases):
            group_id = f"lme_{run_nonce}_{idx}_{sanitize_id(c['id'])}"
            sdk_acc.reset()

            ingest_ms: float | None = None
            query_ms: float | None = None
            excerpts: list[dict[str, Any]] = []
            episode_dates: dict[str, tuple[str, datetime]] = {}
            answer_text = ""
            reader_tokens_in = 0
            reader_tokens_out = 0
            reader_usd = 0.0
            error_msg: str | None = None

            try:
                # 1. Ingest each LongMemEval session as a bi-temporal Graphiti episode
                t_ingest = time.perf_counter()
                try:
                    for s_idx, session in enumerate(c["haystack"]):
                        body = format_episode_body(session)
                        if not body:
                            continue
                        raw_date = str(session.get("date") or "").strip()
                        ref_time = parse_session_date(raw_date)
                        add_res = await graphiti.add_episode(
                            name=f"{c['id']}_{session['sessionId']}_{s_idx}",
                            episode_body=body,
                            source=EpisodeType.message,
                            source_description=f"LongMemEval session {session['sessionId']} ({raw_date})",
                            reference_time=ref_time,
                            group_id=group_id,
                        )
                        ep_uuid = _extract_episode_uuid(add_res)
                        if ep_uuid and raw_date:
                            episode_dates[ep_uuid] = (raw_date, ref_time)
                finally:
                    ingest_ms = (time.perf_counter() - t_ingest) * 1000.0

                # 2. Hybrid graph search scoped to `group_id` + shared v11 reader prompt
                t_query = time.perf_counter()
                try:
                    edges = await graphiti.search(
                        query=c["question"],
                        group_ids=[group_id],
                        num_results=args.top_k,
                    )
                    excerpts = [
                        format_graphiti_edge(e, episode_dates=episode_dates)
                        for e in (edges or [])
                        if getattr(e, "fact", None)
                    ]
                    system_prompt = build_v11_reader_prompt(c["questionDate"], excerpts)
                    reader_res = await invoke_openai(
                        reader_client,
                        model=args.reader,
                        system=system_prompt,
                        user=c["question"],
                        max_tokens=512,
                        temperature=0.0,
                    )
                    answer_text = reader_res["text"]
                    reader_tokens_in = reader_res["tokens_in"]
                    reader_tokens_out = reader_res["tokens_out"]
                    reader_usd = reader_res["usd"]
                finally:
                    query_ms = (time.perf_counter() - t_query) * 1000.0
            except Exception as exc:  # noqa: BLE001
                error_msg = str(exc)
                answer_text = ""

            adapter_usd = reader_usd + sdk_acc.usd
            total_latency_ms = (ingest_ms or 0.0) + (query_ms or 0.0)

            # 3. Judge using verbatim LongMemEval upstream rubric (skip on --skip-judge or execution error)
            passed: bool | None = None
            score: int | None = None
            graded = False
            judge_usd = 0.0
            judge_tokens_in = 0
            judge_tokens_out = 0
            judge_reasoning = ""
            judge_model_used = "skipped"
            judge_error: str | None = None

            if error_msg:
                passed = False
                score = 0
                graded = False
                judge_model_used = "not-judged-error"
            elif not args.skip_judge:
                try:
                    judge_prompt = get_anscheck_prompt(
                        c["type"], c["question"], c["expected"], answer_text, c["abstention"]
                    )
                    judge_res = await invoke_openai(
                        reader_client,
                        model=args.judge_model,
                        user=judge_prompt,
                        max_tokens=16,
                        temperature=0.0,
                    )
                    score, passed = parse_judge_reply(judge_res["text"])
                    graded = True
                    judge_usd = judge_res["usd"]
                    judge_tokens_in = judge_res["tokens_in"]
                    judge_tokens_out = judge_res["tokens_out"]
                    judge_reasoning = judge_res["text"]
                    judge_model_used = judge_res["model"]
                except Exception as exc:  # noqa: BLE001
                    judge_error = str(exc)
                    passed = None
                    score = None
                    graded = False
                    judge_model_used = "judge-error"
                    print(
                        f"[zep-graphiti warn] Judge failed for case {c['id']}; preserving answer as ungraded: {judge_error}",
                        file=sys.stderr,
                    )

            score_meta: dict[str, Any] = {
                "judgeModel": judge_model_used,
                "reasoning": judge_reasoning,
                "rubricVersion": RUBRIC_VERSION,
                "abstention": c["abstention"],
            }
            if args.skip_judge and not error_msg:
                score_meta["skipped"] = True
            if error_msg:
                score_meta["skippedDueToError"] = True
            if judge_error:
                score_meta["ungraded"] = True
                score_meta["judgeError"] = judge_error

            case_record: dict[str, Any] = {
                "caseId": c["id"],
                "type": c["type"],
                "question": c["question"],
                "expected": c["expected"],
                "actualOutput": answer_text,
                "score": score,
                "passed": passed,
                "graded": graded,
                "latencyMs": total_latency_ms,
                "ingestLatencyMs": ingest_ms,
                "queryLatencyMs": query_ms,
                "tokensIn": reader_tokens_in,
                "tokensOut": reader_tokens_out,
                "usd": adapter_usd,
                "vendorSdkUsd": sdk_acc.usd,
                "judgeUsd": judge_usd,
                "judgeTokens": judge_tokens_in + judge_tokens_out,
                "tokens": {
                    "readerIn": reader_tokens_in,
                    "readerOut": reader_tokens_out,
                    "vendorChatIn": sdk_acc.chat_tokens_in,
                    "vendorChatOut": sdk_acc.chat_tokens_out,
                    "judgeIn": judge_tokens_in,
                    "judgeOut": judge_tokens_out,
                    "embeddingIn": sdk_acc.embedding_tokens_in,
                },
                "scoreMetadata": score_meta,
                "metadata": {
                    "caseType": c["type"],
                    "type": c["type"],
                    "expected": c["expected"],
                    "abstention": c["abstention"],
                    "vendor": VENDOR_ID,
                    "backend": backend,
                    "groupId": group_id,
                    "retrievedCount": len(excerpts),
                    "ingestLatencyMs": ingest_ms,
                    "queryLatencyMs": query_ms,
                    "questionDate": c["questionDate"],
                    "sdkUsageCalls": sdk_acc.calls,
                },
            }
            if error_msg:
                case_record["error"] = error_msg
            if judge_error:
                case_record["judgeError"] = judge_error
            cases_out.append(case_record)

            # Checkpoint atomically after each completed case so judge/network outages never lose paid answers.
            checkpoint = assemble_run_output(
                args=args,
                backend=backend,
                run_nonce=run_nonce,
                sdk_versions=sdk_versions,
                cases_out=cases_out,
                started_at=started_at,
                completed_at=time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime()),
                run_status="partial",
            )
            write_run_json(args.output, checkpoint)

            if error_msg:
                status = "ERROR"
            elif judge_error:
                status = "UNGRADED(judge-err)"
            elif args.skip_judge:
                status = "answered"
            else:
                status = "PASS" if passed else "FAIL"
            ingest_label = f"{ingest_ms:.0f}ms" if ingest_ms is not None else "n/a"
            query_label = f"{query_ms:.0f}ms" if query_ms is not None else "n/a"
            print(
                f"[zep-graphiti {idx + 1}/{len(cases)}] {c['id']} ({c['type']}) {status} "
                f"ingest={ingest_label} query={query_label} usd=${(adapter_usd + judge_usd):.4f}",
                file=sys.stderr,
            )
    finally:
        if hasattr(graphiti, "close"):
            close_res = graphiti.close()
            if inspect.isawaitable(close_res):
                await close_res

    completed_at = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime())
    out = assemble_run_output(
        args=args,
        backend=backend,
        run_nonce=run_nonce,
        sdk_versions=sdk_versions,
        cases_out=cases_out,
        started_at=started_at,
        completed_at=completed_at,
        run_status="complete",
    )
    write_run_json(args.output, out)

    def fmt_ms(val: float | None) -> str:
        return f"{val:.0f}ms" if isinstance(val, (int, float)) else "n/a"

    print(f"Wrote {args.output}")
    if out["gradingStatus"] == "graded":
        acc = out["accuracy"]
        acc_ci = out["accuracyCI"]
        print(
            f"  accuracy={acc * 100:.1f}% [{acc_ci['ciLo'] * 100:.1f}, {acc_ci['ciHi'] * 100:.1f}] "
            f"passed={out['passedCases']}/{out['totalCases']} errors={out['errorCases']}"
        )
        print(
            f"  totalUsd=${out['totalUsd']:.4f} costPerCorrect=${out['costPerCorrect']:.4f} "
            f"(includes judge ${out['totalJudgeUsd']:.4f})"
        )
    else:
        print(
            f"  gradingStatus={out['gradingStatus']} totalCases={out['totalCases']} "
            f"ungraded={out['ungradedCases']} errors={out['errorCases']} (regrade before bench compare)"
        )
        print(f"  totalUsd=${out['totalUsd']:.4f} (includes judge ${out['totalJudgeUsd']:.4f})")
    print(
        f"  end-to-end latency avg={fmt_ms(out['avgLatencyMs'])} "
        f"p50={fmt_ms(out['p50LatencyMs'])} p95={fmt_ms(out['p95LatencyMs'])}"
    )
    print(
        f"  query latency avg={fmt_ms(out['avgQueryLatencyMs'])} "
        f"p50={fmt_ms(out['p50QueryLatencyMs'])} p95={fmt_ms(out['p95QueryLatencyMs'])}"
    )
    print(
        f"  ingest latency avg={fmt_ms(out['avgIngestLatencyMs'])} "
        f"p50={fmt_ms(out['p50IngestLatencyMs'])} p95={fmt_ms(out['p95IngestLatencyMs'])}"
    )


def _positive_int(raw: str) -> int:
    if not re.match(r"^[+-]?\d+$", raw.strip()):
        raise argparse.ArgumentTypeError(f"must be a positive integer (got {raw!r})")
    val = int(raw.strip())
    if val <= 0:
        raise argparse.ArgumentTypeError(f"must be a positive integer (got {raw!r})")
    return val


def _non_negative_int(raw: str) -> int:
    if not re.match(r"^[+-]?\d+$", raw.strip()):
        raise argparse.ArgumentTypeError(f"must be a non-negative integer (got {raw!r})")
    val = int(raw.strip())
    if val < 0:
        raise argparse.ArgumentTypeError(f"must be a non-negative integer (got {raw!r})")
    return val


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Fair, reproducible LongMemEval-S vendor adapter for Zep / Graphiti (graphiti-core)."
    )
    parser.add_argument("--dataset", required=True, help="Path to longmemeval_s.json")
    parser.add_argument(
        "--ids-file",
        default=None,
        help='Optional JSON array, {"tuning": [...]}, or newline-separated case IDs',
    )
    parser.add_argument("--limit", type=_positive_int, default=None, help="Optional cap on cases processed")
    parser.add_argument(
        "--reader",
        default=DEFAULT_READER_MODEL,
        help=f"Reader model (default: {DEFAULT_READER_MODEL})",
    )
    parser.add_argument(
        "--embedder",
        default=DEFAULT_EMBEDDER_MODEL,
        help=f"OpenAI embedding model (default: {DEFAULT_EMBEDDER_MODEL})",
    )
    parser.add_argument(
        "--extractor-model",
        default="gpt-4o-mini",
        help="Graphiti entity/edge extraction LLM (default: gpt-4o-mini)",
    )
    parser.add_argument(
        "--small-model",
        default="gpt-4o-mini",
        help="Graphiti small/aux LLM for deduplication & summarization (default: gpt-4o-mini)",
    )
    parser.add_argument(
        "--judge-model",
        default=DEFAULT_JUDGE_MODEL,
        help=f"Judge model (default: {DEFAULT_JUDGE_MODEL})",
    )
    parser.add_argument(
        "--skip-judge",
        action="store_true",
        help="Skip judging (write cached answers only for external cross-grading)",
    )
    parser.add_argument("--output", required=True, help="Output run JSON path")
    parser.add_argument("--top-k", type=_positive_int, default=20, help="Edges returned per query (default: 20)")
    parser.add_argument(
        "--backend",
        choices=("auto", "neo4j", "falkordb"),
        default="auto",
        help="Graph database driver (default: auto; neo4j if NEO4J_URI set, falkordb if FALKORDB_HOST set)",
    )
    parser.add_argument(
        "--bootstrap-resamples",
        type=_non_negative_int,
        default=DEFAULT_BOOTSTRAP_RESAMPLES,
        help=f"Bootstrap resamples for 95%% CI (default: {DEFAULT_BOOTSTRAP_RESAMPLES})",
    )
    return parser


def main() -> None:
    parser = build_arg_parser()
    args = parser.parse_args()
    asyncio.run(run_benchmark(args))


if __name__ == "__main__":
    main()
