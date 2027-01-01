"""Run with the pinned harness directory on PYTHONPATH."""
import argparse
import asyncio
from contextlib import contextmanager
from decimal import Decimal, ROUND_CEILING
from email.utils import parsedate_to_datetime
import json
import os
import re
from pathlib import Path
from random import random
import subprocess
import sys
from time import perf_counter, sleep, time

from data.public_data import load_haystack, load_questions, resolve_question_image, write_json
from evaluation import harness, run_eval
from evaluation import qa_eval_metrics as metrics
from memory_modules.memory import register_memory, require
from openai import APIConnectionError, APIStatusError, OpenAIError, RateLimitError

from agentos_memory import AgentOSMemory

HERE = Path(__file__).resolve().parent
METHODS = ["agentos_fast", "agentos_balanced", "agentos_accurate"]


# The name the reader's endpoint knows the fixed model by. A router spells it in lower case.
READER = os.environ.get("LME_READER_MODEL") or "Qwen/Qwen3.5-9B"
JUDGE = "gpt-5.2"
READER_OUTPUT = 20000
JUDGE_OUTPUT = 4096
READERS_AT_ONCE = 8
ATTEMPTS = 5
RATE_ATTEMPTS = 10
TIMEOUT_SECONDS = 600
UNITS = 1_000_000_000


class AnswerBudget:
    def __init__(self, limit):
        self.limit = limit
        self.path = Path(os.environ["LME_SPEND_FILE"])
        # The query server writes the same file until the last query. This process owns it from
        # the first reader call, so the total is read then and kept here.
        self.total = None
        self.in_flight = 0
        # Neither endpoint has an exact entry in the shared table. An approximate
        # model family price could understate the bill for a custom reader.
        raw = os.environ.get("LME_ANSWER_PRICES")
        require(raw, "Set LME_ANSWER_PRICES for the fixed reader and judge")
        self.prices = json.loads(raw, parse_float=Decimal, parse_int=Decimal)
        for model in (READER, JUDGE):
            rates = self.prices.get(model, {})
            for key in ("promptPer1k", "completionPer1k"):
                rate = rates.get(key)
                require(isinstance(rate, Decimal) and rate.is_finite() and rate > 0,
                        f"Missing positive {key} for {model} in LME_ANSWER_PRICES")

    def cost(self, model, inputs, outputs):
        rates = self.prices[model]
        usd = (rates["promptPer1k"] * inputs + rates["completionPer1k"] * outputs) / 1000
        return int((usd * UNITS).to_integral_value(rounding=ROUND_CEILING))

    def used(self):
        used = json.loads(self.path.read_text()) if self.path.exists() else 0
        require(type(used) is int and used >= 0, "Invalid run spend file")
        return used

    def check(self, count, context):
        # Assume every selected item needs a judge without consulting scoring fields.
        reader = self.cost(READER, context + 2048, READER_OUTPUT)
        judge = self.cost(JUDGE, 4096, JUDGE_OUTPUT)
        estimate = count * (reader + judge)
        left = self.limit - self.used()
        print(f"{count} questions, estimated reader and judge USD {estimate / UNITS:.6f}, "
              f"available USD {left / UNITS:.6f}", flush=True)
        require(estimate <= left, "Reader and judge estimate exceeds remaining run allowance")

    def save(self, used):
        temp = self.path.with_name(self.path.name + ".tmp")
        temp.write_text(str(used), encoding="ascii")
        temp.replace(self.path)

    def bound(self, request):
        inputs = len(json.dumps(request).encode("ascii")) + 128
        outputs = request.get("max_tokens") or request["max_completion_tokens"]
        return self.cost(request["model"], inputs, outputs)

    @contextmanager
    def reserve(self, model, upper):
        """Only calls still in flight can return money to a waiting reader."""
        if self.total is None:
            self.total = self.used()
        require(self.total + upper <= self.limit, f"Run allowance exhausted before {model}")
        self.total += upper
        self.save(self.total)

        def settle(response):
            usage = getattr(response, "usage", None)
            prompt = getattr(usage, "prompt_tokens", None)
            completion = getattr(usage, "completion_tokens", None)
            require(type(prompt) is int and prompt > 0 and type(completion) is int and completion > 0,
                    f"Missing usage for {model}")
            self.total += self.cost(model, prompt, completion) - upper
            self.save(self.total)
            require(self.total <= self.limit, f"Reported usage exceeded allowance for {model}")

        self.in_flight += 1
        try:
            yield settle
        except APIStatusError as error:
            if 400 <= error.status_code < 500 and error.status_code != 408:
                self.total -= upper
                self.save(self.total)
            raise
        finally:
            self.in_flight -= 1


class EmptyReaderReply(RuntimeError):
    pass


def wait_before_retry(error, attempt):
    """Seconds to wait, or the error again after the last attempt."""
    limited = isinstance(error, RateLimitError)
    ceiling = RATE_ATTEMPTS if limited else ATTEMPTS
    if attempt >= ceiling or (isinstance(error, APIStatusError) and
                              error.status_code < 500 and error.status_code not in (408, 409, 429)):
        raise error
    print(f"{type(error).__name__}, attempt {attempt} of {ceiling}", file=sys.stderr, flush=True)
    delay = 2 ** (attempt - 1)
    if not limited:
        return delay
    after = error.response.headers.get("retry-after")
    if after:
        try:
            delay = float(after)
        except ValueError:
            try:
                delay = parsedate_to_datetime(after).timestamp() - time()
            except (ValueError, TypeError, OverflowError):
                print("Invalid Retry-After header, using backoff", file=sys.stderr, flush=True)
    return min(65, max(0, delay) + random())


def trajectories(path, wanted):
    # The upstream list loader also holds the entire Unicode JSONL file and its split lines.
    result = {}
    with open(path, encoding="utf-8") as source:
        for line in source:
            if line.strip():
                row = json.loads(line)
                key = row["id"]
                if key in wanted:
                    require(key not in result, f"Duplicate trajectory {key}")
                    result[key] = row
    require(result and result.keys() == wanted, "Incomplete trajectory history")
    return result


def search_check(args, ids, params, haystacks):
    require(not args.final, "Search checks are development only")
    by_id = {row["id"]: row for row in load_questions(args.data_root, args.domain)}
    selected = []
    for key in ids:
        row = by_id[key]
        spec = row["eval_function"]
        if metrics.eval_name(spec) in {"norm_phrase_set_match", "norm_phrase_set_match_ordered"}:
            _, options = metrics.parse_eval_function_spec(spec)
            selected.append((row, options))
    selected = selected[:args.sample or None]
    require(selected, "No development phrase questions for this domain")
    wanted = {tid for row, _ in selected for tid in haystacks[row["id"]]}
    pool = trajectories(args.data_root / "trajectories.jsonl", wanted)
    results = []
    for row, options in selected:
        memory = AgentOSMemory(params)
        for tid in haystacks[row["id"]]:
            memory.insert(pool[tid])
        image = resolve_question_image(args.data_root, row.get("image"))
        start = perf_counter()
        items = memory.query(row["question"], image)
        seconds = perf_counter() - start
        memory.close()
        kept, _, tokens = harness.truncate_memory_context(
            items, max_tokens=params["maxTokens"], question_id=row["id"])
        text = "".join(item["value"] for item in kept)
        found = metrics.norm_phrase_set_match(text, row["answer"], **options)
        # For reading a miss afterwards. These fields leave the runner only inside the sealed records.
        normal = metrics.normalize_phrase(text, **{k: v for k, v in options.items() if k not in ("separators", "require_non_empty")})
        missing = [phrase for phrase in set(metrics.split_phrases(row["answer"], **{k: v for k, v in options.items() if k != "require_non_empty"}))
                   if re.search(r"\b%s\b" % re.escape(phrase), normal) is None]
        results.append({"id": row["id"], "all_phrases": found, "seconds": seconds,
                        "items_returned": len(items), "items_kept": len(kept), "tokens_kept": tokens,
                        "question": row["question"], "answer": row["answer"], "missing": missing, "context": text})
    summary = {
        "count": len(results),
        "all_phrases_fraction": sum(r["all_phrases"] for r in results) / len(results),
        "mean_query_seconds": sum(r["seconds"] for r in results) / len(results),
        **{f"mean_{key}": sum(r[key] for r in results) / len(results)
           for key in ("items_returned", "items_kept", "tokens_kept")},
    }
    print(json.dumps(summary))
    write_json(args.output_dir / "search_summary.json", summary)
    write_json(args.output_dir / "search.json", {**summary, "results": results})


def answer(args, ids, params, haystacks):
    ids = ids[:args.sample or None]
    budget = AnswerBudget(int(args.max_usd * UNITS))
    budget.check(len(ids), params["maxTokens"])
    if args.preflight:
        return
    for name in ("READER_BASE_URL", "READER_API_KEY", "OPENAI_API_KEY"):
        require(os.environ.get(name), f"Set {name} for the answer stage")
    wanted = {tid for key in ids for tid in haystacks[key]}
    register_memory(AgentOSMemory)
    run_eval.METHODS.update(METHODS)
    # Each attempt needs its own reservation, so the retries are made here and not inside the SDK.
    harness.OPENAI_MAX_RETRIES = metrics.OPENAI_MAX_RETRIES = 0
    run_eval.build_memory_config = lambda args, data_root: {
        "memory_type": AgentOSMemory.memory_type, "memory_params": params,
    }
    harness.load_trajectories = lambda path: trajectories(path, wanted)

    # run_eval builds a separate argument list and exposes neither timeout.
    harness_main = harness.main

    def timed_harness():
        # Keep run_args.json consistent with the timeout enforced at the judge client.
        sys.argv.extend(["--evaluator-timeout-seconds", str(TIMEOUT_SECONDS),
                         "--timeout-seconds", str(TIMEOUT_SECONDS)])
        return harness_main()

    harness.main = timed_harness
    # Keep the address out of run_args.json.
    client = harness.create_async_client
    routing = json.loads(os.environ.get("LME_READER_ROUTING") or "null")

    def reader_client(base_url, api_key_env, api_key_file):
        return client(os.environ["READER_BASE_URL"], api_key_env, api_key_file)

    harness.create_async_client = reader_client

    async def strict_reader(client, args, messages):
        request = harness.build_reader_request(args, messages)
        if routing:
            request["extra_body"] = {**(request.get("extra_body") or {}), "provider": routing}
        upper = budget.bound(request)
        for attempt in range(1, RATE_ATTEMPTS + 1):
            # No await between the last check and reserve. All readers share one event loop.
            while budget.in_flight and budget.total + upper > budget.limit:
                await asyncio.sleep(1)
            try:
                with budget.reserve(request["model"], upper) as settle:
                    response = await client.chat.completions.create(**request)
                    choices = getattr(response, "choices", None)
                    message = getattr(choices[0], "message", None) if choices else None
                    text = harness.extract_text_from_response_message(message) if message else ""
                    if not text.strip():
                        raise EmptyReaderReply("Reader returned no text")
                    settle(response)
                    return text, harness.extract_usage_dict(response)
            except (APIConnectionError, APIStatusError, EmptyReaderReply) as error:
                # The harness would score a bad request as an empty answer.
                if getattr(error, "status_code", None) == 400:
                    raise RuntimeError("Reader rejected the request (HTTP 400)") from None
                await asyncio.sleep(wait_before_retry(error, attempt))

    # The scorer discards usage after parsing the message. Account for it at
    # the client's create boundary so the official judge prompt stays intact.
    judge_client = metrics._create_openai_client

    def metered_judge(**kwargs):
        client = judge_client(**kwargs)
        create = client.chat.completions.create

        def metered_create(**request):
            request["timeout"] = TIMEOUT_SECONDS
            upper = budget.bound(request)
            for attempt in range(1, RATE_ATTEMPTS + 1):
                try:
                    with budget.reserve(request["model"], upper) as settle:
                        response = create(**request)
                        settle(response)
                        return response
                except (APIConnectionError, APIStatusError) as error:
                    sleep(wait_before_retry(error, attempt))

        client.chat.completions.create = metered_create
        return client

    harness.call_reader_model_async = strict_reader
    metrics._create_openai_client = metered_judge
    sys.argv = [
        "evaluation.run_eval", "--method", args.method, "--data-root", str(args.data_root),
        "--tier", args.tier, "--domain", args.domain, "--output-dir", str(args.output_dir),
        "--reader-model", READER, "--reader-api-key-env", "READER_API_KEY",
        "--reader-base-url", "READER_BASE_URL", "--evaluator-model", JUDGE,
        "--max-completion-tokens", str(READER_OUTPUT),
        "--evaluator-max-completion-tokens", str(JUDGE_OUTPUT),
        "--reader-max-concurrent-requests", str(READERS_AT_ONCE),
        "--memory-context-max-tokens", str(params["maxTokens"]),
        "--prompt-build-max-workers", str(args.prompt_build_max_workers),
        "--question-ids", *ids,
    ]
    run_eval.main()
    print(f"Run spend including outstanding reservations USD {budget.used() / UNITS:.9f}")


def main():
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument("--stage", choices=["search-check", "answer"], required=True)
    parser.add_argument("--method", choices=METHODS, required=True)
    parser.add_argument("--domain", choices=["web", "enterprise"], required=True)
    parser.add_argument("--tier", choices=["small", "medium"], default="small")
    parser.add_argument("--data-root", type=Path, required=True)
    parser.add_argument("--index", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--notes-model", default="gpt-6-luna")
    parser.add_argument("--override", default="{}", help="JSON with maxTokens, candidates, reranked or rounds for a tuning run")
    parser.add_argument("--prompt-build-max-workers", type=int, default=1)
    parser.add_argument("--max-usd", type=Decimal, required=True)
    parser.add_argument("--preflight", action="store_true")
    parser.add_argument("--sample", type=int, default=0)
    parser.add_argument("--final", action="store_true")
    args = parser.parse_args()
    require(args.prompt_build_max_workers == 1,
            "Use --prompt-build-max-workers 1. A timed query would wait behind other workers on the shared pipe.")
    require(not args.preflight or args.stage == "answer", "--preflight requires answer")
    require(args.max_usd.is_finite() and 0 <= args.max_usd <= 9_000_000, "Invalid --max-usd")
    require(args.max_usd > 0 or (args.stage == "search-check" and os.getenv("LME_FAKE") == "1"),
            "Paid stages require --max-usd above zero")
    os.environ["LME_MAX_USD"] = str(args.max_usd)
    if not os.environ.get("LME_SPEND_FILE"):
        os.environ["LME_SPEND_FILE"] = str(args.output_dir.resolve() / "spend.json")
    require(args.sample >= 0, "Sample must be nonnegative")
    require(not args.output_dir.exists() or not any(args.output_dir.iterdir()), "Use a fresh output directory")
    require(not args.final or args.stage == "answer", "--final applies only to answer")
    # Only this allowlist can populate the harness arguments. An empty list means all upstream.
    command = ["node", HERE / "dev-split.mjs", "--questions", args.data_root / "questions.jsonl",
               "--domain", args.domain]
    if args.final:
        command.append("--final")
    ids = json.loads(subprocess.check_output(command))
    require(ids, "No permitted questions")
    setting = args.method.removeprefix("agentos_")
    params = json.loads((HERE / f"{setting}.json").read_text(encoding="utf-8"))
    override = json.loads(args.override or "{}")
    numbers = {"maxTokens", "candidates", "rounds", "reranked", "briefTokens", "briefLimit"}
    words = {"briefModel", "briefEffort"}
    require(isinstance(override, dict) and override.keys() <= numbers | words
            and all(type(override[key]) is int and override[key] > 0 for key in override.keys() & numbers)
            and all(type(override[key]) is str and override[key] for key in override.keys() & words),
            "--override takes whole numbers for maxTokens, candidates, reranked, rounds, briefTokens and briefLimit, "
            "and names for briefModel and briefEffort")
    params.update(override, index=str(args.index.resolve()), notesModel=args.notes_model)
    if override:
        print(f"Tuning run with {json.dumps(override, sort_keys=True)}", flush=True)
    if not args.preflight:
        args.output_dir.mkdir(parents=True, exist_ok=True)
    haystacks = load_haystack(args.data_root, args.tier)
    stage = search_check if args.stage == "search-check" else answer
    try:
        stage(args, ids, params, haystacks)
    except OpenAIError as exc:
        # Provider messages can echo the supplied key or endpoint.
        raise RuntimeError(f"{type(exc).__name__} during {args.stage}, "
                           f"HTTP status {getattr(exc, 'status_code', 'unknown')}, "
                           f"code {getattr(exc, 'code', None)}") from None
    AgentOSMemory.shutdown()


if __name__ == "__main__":
    main()
