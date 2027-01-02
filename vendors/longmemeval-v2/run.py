"""Run with the pinned harness directory on PYTHONPATH."""
import argparse
import asyncio
from collections import Counter
from contextlib import contextmanager
from decimal import Decimal, ROUND_CEILING
from email.utils import parsedate_to_datetime
from hashlib import sha256
import json
import os
import re
from pathlib import Path
from random import random
import subprocess
import sys
from time import monotonic, perf_counter, sleep, time

from data.public_data import load_haystack, load_questions, resolve_question_image, write_json
from evaluation import harness, run_eval
from evaluation import qa_eval_metrics as metrics
from memory_modules.memory import register_memory, require
from openai import APIConnectionError, APIStatusError, APITimeoutError, OpenAIError, RateLimitError

from agentos_memory import AgentOSMemory

HERE = Path(__file__).resolve().parent
METHODS = ["agentos_evidence", "agentos_fast", "agentos_balanced", "agentos_accurate"]


# The name the reader's endpoint knows the fixed model by. A router spells it in lower case.
READER = os.environ.get("LME_READER_MODEL") or "Qwen/Qwen3.5-9B"
JUDGE = "gpt-5.2"
NOTES = "gpt-6-luna"
READER_OUTPUT = 20000
JUDGE_OUTPUT = 4096
READERS_AT_ONCE = 16
WHOLE = {"web": 240, "enterprise": 211}
ATTEMPTS = 5
# A provider can be away for minutes, and a run that ends cannot go on from its files. With a minute
# at most between two calls, these are a quarter of an hour. Calls that fail slowly get little more.
AWAY_ATTEMPTS = 20
AWAY_SECONDS = 1200
# The start of a sleeping reader and the longest answer at six tokens a second. A shorter limit cuts a slow answer
# off and draws it again. Two such waits still fit into the run, five would not.
READER_SECONDS = 4800
READER_SLOW_ATTEMPTS = 2
JUDGE_SECONDS = 600
UNITS = 1_000_000_000


class AnswerBudget:
    def __init__(self, limit, models):
        self.limit = limit
        self.path = Path(os.environ["LME_SPEND_FILE"])
        # The query server writes the same file until the last query. This process owns it from
        # the first reader call, so the total is read then and kept here.
        self.total = None
        self.in_flight = 0
        # Neither endpoint has an exact entry in the shared table. An approximate
        # model family price could understate the bill for a custom reader.
        raw = os.environ.get("LME_ANSWER_PRICES")
        require(raw, f"Set LME_ANSWER_PRICES with a price for {' and '.join(models)}")
        self.prices = json.loads(raw, parse_float=Decimal, parse_int=Decimal)
        for model in models:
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


class Retries:
    """How often one call is made when a network error or transient HTTP error interrupts transport."""

    def __init__(self, slow=ATTEMPTS):
        self.slow = slow
        self.counts = Counter()
        self.since = None

    def wait(self, error):
        """Seconds to wait, or the error again after the last attempt, without what led to it."""
        self.since = self.since or monotonic()
        # A call that timed out has had its whole limit already.
        away = isinstance(error, (APIConnectionError, APIStatusError)) and not isinstance(error, APITimeoutError)
        self.counts[away] += 1
        attempt = self.counts[away]
        ceiling = AWAY_ATTEMPTS if away and monotonic() - self.since < AWAY_SECONDS else self.slow
        if attempt >= ceiling or (isinstance(error, APIStatusError) and
                                  error.status_code < 500 and error.status_code not in (408, 409, 429)):
            raise error from None
        print(f"{type(error).__name__}, attempt {attempt} of {ceiling}", file=sys.stderr, flush=True)
        delay = min(60, 2 ** (attempt - 1))
        if not isinstance(error, RateLimitError):
            return delay
        # Many calls wait for the same limit. A short Retry-After would use up every attempt in seconds.
        after = error.response.headers.get("retry-after")
        if after:
            try:
                delay = max(delay, float(after))
            except ValueError:
                try:
                    delay = max(delay, parsedate_to_datetime(after).timestamp() - time())
                except (ValueError, TypeError, OverflowError):
                    print("Invalid Retry-After header, using backoff", file=sys.stderr, flush=True)
        return min(65, delay + random())


def trajectories(path, wanted):
    # The upstream list loader also holds the entire Unicode JSONL file and its split lines.
    result = {}
    with open(path, encoding="utf-8") as source:
        for line in source:
            if line.strip():
                try:
                    row = json.loads(line)
                except ValueError as err:
                    raise RuntimeError(f"Invalid trajectory JSON in {Path(path).name}") from err
                key = row["id"]
                if key in wanted:
                    require(key not in result, f"Duplicate trajectory {key}")
                    result[key] = row
    require(result and result.keys() == wanted, "Incomplete trajectory history")
    return result


def ask(args, rows, params, haystacks):
    """Time one query for each question, and give the text the harness would pass on."""
    wanted = {tid for row in rows for tid in haystacks[row["id"]]}
    pool = trajectories(args.data_root / "trajectories.jsonl", wanted)
    for row in rows:
        memory = AgentOSMemory(params)
        for tid in haystacks[row["id"]]:
            memory.insert(pool[tid])
        image = resolve_question_image(args.data_root, row.get("image"))
        start = perf_counter()
        items = memory.query(row["question"], image)
        seconds = perf_counter() - start
        memory.close()
        harness_ceiling = int(getattr(harness, "DEFAULT_MEMORY_CONTEXT_MAX_TOKENS", 200_000))
        kept, _, tokens = harness.truncate_memory_context(
            items, max_tokens=harness_ceiling, question_id=row["id"])
        yield row, "".join(item["value"] for item in kept), {
            "seconds": seconds,
            "items_returned": len(items),
            "items_kept": len(kept),
            "tokens_kept": tokens,
            "over_target_budget": int(tokens > params["maxTokens"]),
        }


def mean(rows, key):
    return sum(row[key] for row in rows) / len(rows) if rows else None


def report(args, name, summary, results):
    print(json.dumps(summary))
    write_json(args.output_dir / f"{name}_summary.json", summary)
    write_json(args.output_dir / f"{name}.json", {**summary, "results": results})


def search_check(args, ids, params, haystacks):
    by_id = {row["id"]: row for row in load_questions(args.data_root, args.domain)}
    rows = [by_id[key] for key in ids
            if metrics.eval_name(by_id[key]["eval_function"]).startswith("norm_phrase_set_match")][:args.sample or None]
    require(rows, "No development phrase questions for this domain")
    results = []
    for row, text, timing in ask(args, rows, params, haystacks):
        _, options = metrics.parse_eval_function_spec(row["eval_function"])
        found = metrics.norm_phrase_set_match(text, row["answer"], **options)
        # For reading a miss afterwards. These fields leave the runner only inside the sealed records.
        normal = metrics.normalize_phrase(text, **{k: v for k, v in options.items() if k not in ("separators", "require_non_empty")})
        phrases = set(metrics.split_phrases(row["answer"], **{k: v for k, v in options.items() if k != "require_non_empty"}))
        missing = [phrase for phrase in phrases if re.search(r"\b%s\b" % re.escape(phrase), normal) is None]
        results.append({"id": row["id"], "all_phrases": found, **timing, "question": row["question"],
                        "answer": row["answer"], "missing": missing, "context": text})
    report(args, "search", {
        "count": len(results), "all_phrases_fraction": mean(results, "all_phrases"),
        "mean_query_seconds": mean(results, "seconds"),
        **{f"mean_{key}": mean(results, key) for key in ("items_returned", "items_kept", "tokens_kept", "over_target_budget")},
    }, results)


def conclusion(brief, choice=False):
    """The verdict of a support analysis, read the way the scorer reads an answer. Returns empty
    when the analysis ends unresolved rather than guessing."""
    matches = list(re.finditer(
        r"^[\s*_#>-]*(Supported answer|Conclusion|Unresolved)[\s*_]*:[\s*_]*(.+)",
        brief,
        re.M,
    ))
    if matches:
        kind, tail = matches[-1].group(1), brief[matches[-1].start(2):]
        if kind.lower() == "unresolved":
            return ""
        raw = tail.strip()
    elif "\\boxed{" in brief:
        raw = brief
    else:
        return ""
    text = metrics.extract_boxed_answer(raw)
    letter = choice and re.match(r"\W*(?:(?:[Oo]ption|[Cc]hoice)\s+)?([A-Z])(?=\s*(?:[^\w\s]|$))", text)
    return letter[1] if letter else text


def brief_check(args, ids, params, haystacks):
    """Score the analysis verdict with the official scorer. It leaves the reader out, so a
    change to the memory is measured in minutes, without the reader's own noise and without a GPU."""
    require("brief" in params and params.get("briefModel") != "none", "This setting writes no brief to check")
    budget = AnswerBudget(int(args.max_usd * UNITS), (JUDGE,))
    by_id = {row["id"]: row for row in load_questions(args.data_root, args.domain)}
    rows = [by_id[key] for key in ids][:args.sample or None]
    results = []
    for row, text, timing in ask(args, rows, params, haystacks):
        # A brief can start a paragraph with a record's id too. A record's own line ends after its kind.
        brief = re.split(
            r"\n\n\[\S+\](?: \[Session #\d+ of \d+\])? "
            r"(?:page record|kind of page|site record|page|change|steps|notes|layout)"
            r"(?: \([^)\n]*\))?(?: on page \S+?)?(?: \([^)\n]*\))?(?:, \d+ characters)?"
            r"(?:\nSession goal: [^\n]*)?\n",
            text,
            maxsplit=1,
        )[0]
        results.append({"row": row, "context": text, "brief": brief, "conclusion": conclusion(brief, metrics.eval_name(row["eval_function"]) == "mc_choice_match"), **timing})
    # The query server and the judge share one spend file, one after the other.
    AgentOSMemory.shutdown()
    meter_judge(budget)
    judge = {"evaluator_model": JUDGE, "evaluator_base_url": None, "evaluator_api_key": os.environ.get("OPENAI_API_KEY"),
             "evaluator_reasoning_effort": "medium", "evaluator_max_completion_tokens": JUDGE_OUTPUT,
             "evaluator_timeout_seconds": JUDGE_SECONDS}
    for result in results:
        row = result.pop("row")
        result.update(id=row["id"], type=row["question_type"], question=row["question"], answer=row["answer"], right=False)
        if not result["conclusion"]:
            continue
        try:
            result["right"] = harness.score_prediction({
                "eval_name": metrics.eval_name(row["eval_function"]), "eval_function": row["eval_function"],
                "question_item": row, "answer_gold": row["answer"], "is_unknown": metrics.is_unknown(result["conclusion"]),
                "response_parsed_boxed": result["conclusion"], "response_raw": result["conclusion"],
            }, judge)[0]
        except (ValueError, TypeError, KeyError, IndexError, AttributeError):
            result["unscored"] = True
            print(f"No readable judgement for {row['id']}, counted as wrong", file=sys.stderr, flush=True)
    flawed = [r for r in results if r["type"].endswith("-abs")]
    plain = [r for r in results if not r["type"].endswith("-abs")]
    report(args, "brief", {
        "count": len(results), "right": mean(results, "right"),
        "ordinary": mean(plain, "right"), "ordinary_count": len(plain),
        "false_premise": mean(flawed, "right"), "false_premise_count": len(flawed),
        "no_conclusion": sum(not r["conclusion"] for r in results),
        "unscored": sum("unscored" in r for r in results),
        "mean_query_seconds": mean(results, "seconds"), "mean_tokens_kept": mean(results, "tokens_kept"),
        "by_type": {kind: [sum(r["right"] for r in results if r["type"] == kind), sum(r["type"] == kind for r in results)]
                    for kind in sorted({r["type"] for r in results})},
    }, results)


def meter_judge(budget):
    """Reserve and settle every call of the official judge."""
    # Each attempt needs its own reservation, so the retries are made here and not inside the SDK.
    metrics.OPENAI_MAX_RETRIES = 0
    # The scorer discards usage after parsing the message. Account for it at
    # the client's create boundary so the official judge prompt stays intact.
    judge_client = metrics._create_openai_client

    def metered_judge(**kwargs):
        client = judge_client(**kwargs)
        create = client.chat.completions.create

        def metered_create(**request):
            request["timeout"] = JUDGE_SECONDS
            upper = budget.bound(request)
            retries = Retries()
            while True:
                try:
                    with budget.reserve(request["model"], upper) as settle:
                        response = create(**request)
                        settle(response)
                        return response
                except (APIConnectionError, APIStatusError) as error:
                    sleep(retries.wait(error))

        client.chat.completions.create = metered_create
        return client

    metrics._create_openai_client = metered_judge


def answer(args, ids, params, haystacks):
    ids = ids[:args.sample or None]
    budget = AnswerBudget(int(args.max_usd * UNITS), (READER, JUDGE))
    budget.check(len(ids), params["maxTokens"])
    if args.preflight:
        return
    for name in ("READER_BASE_URL", "READER_API_KEY", "OPENAI_API_KEY"):
        require(os.environ.get(name), f"Set {name} for the answer stage")
    wanted = {tid for key in ids for tid in haystacks[key]}
    register_memory(AgentOSMemory)
    run_eval.METHODS.update(METHODS)
    harness.OPENAI_MAX_RETRIES = 0
    run_eval.build_memory_config = lambda args, data_root: {
        "memory_type": AgentOSMemory.memory_type, "memory_params": params,
    }
    harness.load_trajectories = lambda path: trajectories(path, wanted)

    # run_eval builds a separate argument list and exposes neither timeout.
    harness_main = harness.main

    def timed_harness():
        # Keep run_args.json consistent with the timeout enforced at the judge client.
        sys.argv.extend(["--evaluator-timeout-seconds", str(JUDGE_SECONDS),
                         "--timeout-seconds", str(READER_SECONDS)])
        return harness_main()

    harness.main = timed_harness
    # Keep the address out of run_args.json.
    client = harness.create_async_client
    try:
        routing = json.loads(os.environ.get("LME_READER_ROUTING") or "null")
    except ValueError:
        raise RuntimeError("Invalid LME_READER_ROUTING JSON configuration") from None

    def reader_client(base_url, api_key_env, api_key_file):
        return client(os.environ["READER_BASE_URL"], api_key_env, api_key_file)

    harness.create_async_client = reader_client

    kept = args.output_dir / "reader_replies.jsonl"

    async def strict_reader(client, args, messages):
        request = harness.build_reader_request(args, messages)
        if routing:
            request["extra_body"] = {**(request.get("extra_body") or {}), "provider": routing}
        upper = budget.bound(request)
        retries = Retries(slow=READER_SLOW_ATTEMPTS)
        while True:
            # No await between the last check and reserve. All readers share one event loop.
            while budget.in_flight and budget.total + upper > budget.limit:
                await asyncio.sleep(1)
            try:
                with budget.reserve(request["model"], upper) as settle:
                    response = await client.chat.completions.create(**request)
                    settle(response)
                    break
            except (APIConnectionError, APIStatusError) as error:
                # Preserve upstream BadRequestError recovery while redacting any echoed prompt body.
                status_code = getattr(error, "status_code", None)
                if status_code == 400 or (status_code is None and isinstance(error, harness.BadRequestError)):
                    try:
                        redacted = harness.BadRequestError(
                            "Reader rejected the request (HTTP 400)",
                            response=getattr(error, "response", None),
                            body=None,
                        )
                    except TypeError:
                        redacted = harness.BadRequestError(400)
                        redacted.args = ("Reader rejected the request (HTTP 400)",)
                    raise redacted from None
                await asyncio.sleep(retries.wait(error))
        choices = getattr(response, "choices", None)
        message = getattr(choices[0], "message", None) if choices else None
        text = harness.extract_text_from_response_message(message) if message else ""
        if not text:
            # The harness reads the thinking from `reasoning` when an answer ends inside it. Some hosts call that field `reasoning_content`.
            thinking = getattr(message, "reasoning_content", None)
            text = thinking.strip() if isinstance(thinking, str) else ""
        require(text != "", "Model returned empty text")
        usage = harness.extract_usage_dict(response)
        # The harness writes its records at the very end. Until then this is the only copy.
        with open(kept, "a", encoding="utf-8") as replies:
            replies.write(json.dumps({"messages": sha256(json.dumps(messages).encode()).hexdigest(), "text": text, "usage": usage}) + "\n")
        return text, usage

    meter_judge(budget)
    harness.call_reader_model_async = strict_reader
    sys.argv = [
        "evaluation.run_eval", "--method", args.method, "--data-root", str(args.data_root),
        "--tier", args.tier, "--domain", args.domain, "--output-dir", str(args.output_dir),
        "--reader-model", READER, "--reader-api-key-env", "READER_API_KEY",
        "--reader-base-url", "READER_BASE_URL", "--evaluator-model", JUDGE,
        "--max-completion-tokens", str(READER_OUTPUT),
        "--evaluator-max-completion-tokens", str(JUDGE_OUTPUT),
        "--reader-max-concurrent-requests", str(READERS_AT_ONCE),
        "--prompt-build-max-workers", str(args.prompt_build_max_workers),
        "--question-ids", *ids,
    ]
    run_eval.main()
    print(f"Run spend including outstanding reservations USD {budget.used() / UNITS:.9f}")
    if args.final:
        report_final(args, ids, params)


def report_final(args, ids, params):
    """Mark a complete final run, the only kind to build a package from. The settings were tuned on
    the development questions, so the others are the fairer figure."""
    try:
        tuned = set(json.loads(subprocess.check_output(
            ["node", HERE / "dev-split.mjs", "--questions", args.data_root / "questions.jsonl", "--domain", args.domain])))
        rows = [json.loads(line) for line in (args.output_dir / "per_question.jsonl").read_text(encoding="utf-8").splitlines() if line.strip()]
    except ValueError as err:
        raise RuntimeError("Invalid JSON in final run records") from err
    parts = {"development": [r for r in rows if r["question_id"] in tuned],
             "held_out": [r for r in rows if r["question_id"] not in tuned]}
    require(sorted(r["question_id"] for r in rows) == sorted(ids), "The records do not cover every question")
    summary = {name: {"questions": len(part), "right": sum(bool(r["score_bool"]) for r in part) / (len(part) or 1)} for name, part in parts.items()}
    write_json(args.output_dir / "final_run.json", {
        "method": args.method, "tier": args.tier, "domain": args.domain, "questions": len(rows), "commit": os.environ.get("GITHUB_SHA"),
        "settings": {key: value for key, value in params.items() if key != "index"}, "reader": READER, "judge": JUDGE, "accuracy": summary,
        # The reader had the records alone for these.
        "without_brief": sum("## Support Analysis" not in json.dumps(r.get("memory_context")) for r in rows)})
    print(json.dumps({"final_run": summary}))


def main():
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument("--stage", choices=["search-check", "brief-check", "answer"], required=True)
    parser.add_argument("--method", choices=METHODS, required=True)
    parser.add_argument("--domain", choices=["web", "enterprise"], required=True)
    parser.add_argument("--tier", choices=["small", "medium"], default="small")
    parser.add_argument("--data-root", type=Path, required=True)
    parser.add_argument("--index", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--notes-model", default=NOTES)
    parser.add_argument("--override", default="{}", help="JSON with settings to change for a tuning run")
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
    require(not args.final or args.sample == 0, "A final run answers every question. Leave --sample at 0")
    # Only this allowlist can populate the harness arguments. An empty list means all upstream.
    command = ["node", HERE / "dev-split.mjs", "--questions", args.data_root / "questions.jsonl",
               "--domain", args.domain]
    if args.final:
        command.append("--final")
    ids = json.loads(subprocess.check_output(command))
    require(ids, "No permitted questions")
    require(not args.final or len(ids) == WHOLE[args.domain], f"A final run needs all {WHOLE[args.domain]} questions")
    setting = args.method.removeprefix("agentos_")
    params = json.loads((HERE / f"{setting}.json").read_text(encoding="utf-8"))
    override = json.loads(args.override or "{}")
    sampling = [name for name in ("READER_TEMPERATURE", "READER_TOP_P", "READER_TOP_K", "READER_MIN_P") if os.environ.get(name)]
    require(not args.final or (not override and not sampling and args.notes_model == NOTES and "qwen3.5-9b" in READER.lower()),
            f"A final run uses the setting as committed. Leave out --override, --notes-model and {', '.join(sampling) or 'another reader'}")
    numbers = {"maxTokens", "candidates", "reranked", "briefRounds", "briefTokens", "briefLast", "briefLimit", "briefWords", "briefReadings"}
    words = {"briefModel", "briefEffort", "briefLook", "briefTier"}
    require(isinstance(override, dict) and override.keys() <= numbers | words
            and all(type(override[key]) is int and override[key] >= (key != "briefRounds") for key in override.keys() & numbers)
            and all(type(override[key]) is str and override[key] for key in override.keys() & words),
            f"--override takes whole numbers for {', '.join(sorted(numbers))} and names for {', '.join(sorted(words))}")
    params.update(override, index=str(args.index.resolve()), notesModel=args.notes_model)
    if args.stage == "search-check":
        # It looks at the records a search returns, so nothing writes a brief.
        params["briefModel"] = "none"
    if override:
        print(f"Tuning run with {json.dumps(override, sort_keys=True)}", flush=True)
    if not args.preflight:
        args.output_dir.mkdir(parents=True, exist_ok=True)
    haystacks = load_haystack(args.data_root, args.tier)
    stage = {"search-check": search_check, "brief-check": brief_check, "answer": answer}[args.stage]
    try:
        stage(args, ids, params, haystacks)
    except ValueError:
        if args.stage != "answer":
            raise
        raise RuntimeError("Evaluator returned an unreadable judgement") from None
    except OpenAIError as exc:
        # Provider messages can echo the supplied key or endpoint.
        raise RuntimeError(f"{type(exc).__name__} during {args.stage}, "
                           f"HTTP status {getattr(exc, 'status_code', 'unknown')}, "
                           f"code {getattr(exc, 'code', None)}") from None
    finally:
        shutdown = getattr(AgentOSMemory, "shutdown", None)
        if callable(shutdown):
            shutdown()


if __name__ == "__main__":
    main()
