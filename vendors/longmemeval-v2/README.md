# AgentOS Page Atlas memory for LongMemEval-V2

The [official harness](https://github.com/xiaowu0162/LongMemEval-V2/tree/2cc8c540bdb87fe6761629b585e727e1c4704520) inserts a per-question trajectory history, times `memory.query()` and passes the returned context items to a fixed reader (`Qwen/Qwen3.5-9B`). Each question sees only its inserted sessions. Insert rebuilds the view from compressed session artifacts; saving and loading a harness memory directory are unsupported.

Retrieval, cross-session page merging, control-premise verification, grounded support analysis instructions, quote provenance verification, and BPE token-budgeted context packing come from `@framers/agentos/memory/page-atlas` (alongside `@framers/agentos/cognition/rag` `BM25Index`, `LocalCrossEncoderReranker`, and `@framers/agentos/memory` `reciprocalRankFusion`), installed into `vendors/agentos`. The workflow builds the commit in `AGENTOS_COMMIT`, which is the one of release [0.28.4](https://github.com/framerslab/agentos/releases/tag/v0.28.4).

## Run in Actions

Open **LongMemEval-V2** and choose **Run workflow**. Start with `small`, `evidence` or `fast`, one question per domain and `final` off. GitHub hosts one job for `web` and one for `enterprise`. Both use the same pinned dataset (`f152293e235517d504809563c833d7190b8c713b`). The default download is about 1.2 GB and includes question images. Turn on `screenshots` only when trajectory screenshots are required. Each job extracts its own archives one at a time.

1. **Index** builds the selected tier's sessions. It caches completed work even when a later call fails. Zero dollars works when the cache already contains every required session.
2. **Search check** measures how often the retrieved text contains every expected phrase and reports mean query time on development questions, with zero reader or judge calls.
3. **Brief check** scores the `Supported answer:` verdict of `## Support Analysis` with the official scorer on development questions, without the reader or a GPU. An `Unresolved:` verdict scores as unanswered rather than guessing.
4. **Answer** runs the upstream `evaluation.run_eval` harness at its default `--memory-context-max-tokens 200000` ceiling, sending the packed context items and any question image to the fixed reader and scoring answers with `gpt-5.2`.

Set `OPENAI_API_KEY` for session notes, embeddings, support-analysis calls, and judging. Answer runs also require `READER_BASE_URL` and `READER_API_KEY` for an OpenAI-compatible reader endpoint.

The workflow **LongMemEval-V2 reader** deploys the fixed reader on Modal: [`reader/modal_reader.py`](reader/modal_reader.py) serves `Qwen/Qwen3.5-9B` at revision `c202236235762e1c871ad0ccb60c8ee5ba337b9a` on `nvidia/cuda:12.8.0-devel-ubuntu22.04` (Python 3.12) with `huggingface_hub==2.9.0`, `vllm` pinned via `uv --exclude-newer 2027-01-01T05:00:00Z`, `--max-model-len 65536`, and `--reasoning-parser qwen3` (thinking enabled). It uses `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET`, scales down after one idle minute, and starts with the first answer of a run. Another OpenAI-compatible host of the same model can take its place: set `READER_BASE_URL` and `READER_API_KEY`, and its prices in `LME_ANSWER_PRICES`. It has to answer at `/models`, which the workflow asks before the memory queries, and to think by default, because the harness asks for thinking only by not switching it off. When an answer ends inside the thinking, the harness reads the field `reasoning`, and the adapter also accepts the name `reasoning_content`. Run one answer job at a time so concurrent runs do not queue behind two GPUs. `LME_READER_MODEL` sets the served model identifier (`Qwen/Qwen3.5-9B` by default).

The workflow uploads aggregate metrics, timing, run arguments, stage summaries, and spend totals even after a failure or cancellation. The spend file tracks billionths of a dollar, including outstanding reservations. **Leave `upload_records` off unless the benchmark's answers may be shared.** When `LME_RECORDS_KEY` is configured, full run records or session artifacts upload as a single encrypted archive (`openssl enc -aes-256-cbc -pbkdf2 -iter 200000`).

## Costs and limits

Set `max_usd` once for the workflow dispatch. Search checks, answer runs, and new indexing require a positive allowance. When both domains run, each job receives half; a single-domain run receives the full amount. Within a job, indexing, queries, the reader, and the judge draw from one shared spend file. Dispatch a new run with a fresh allowance after an interruption.

- **Index** pays for optional session notes and stored `text-embedding-3-small` (`256`-d) slice embeddings (`keyFor` v12 `*.json.gz`, preserved across Small `200`-session and Medium `1,473`-session caches). At the [repository rates](../_shared/harness.mjs), one million embedding tokens cost $0.02, one million `gpt-6-luna` input tokens cost $0.10, and one million output tokens cost $0.50 (batch notes use half those rates).
- **Search check** and the **`evidence` setting** pay only for query embeddings at query time. BM25 scoring, Reciprocal Rank Fusion, Page Atlas merging, deterministic control-premise checks, and ONNX cross-encoder reranking run locally on CPU.
- **Grounded synthesis settings (`fast`, `balanced`, `accurate`)** run on standard OpenAI API processing by default (no 2x priority `service_tier: "fast"` purchase unless explicitly overridden with `briefTier` during tuning).
- **Answer** adds the fixed reader and `gpt-5.2` judge. Set the Actions variable `LME_ANSWER_PRICES` to a JSON object keyed by the reader model name (`Qwen/Qwen3.5-9B` by default) and `gpt-5.2`, each with positive `promptPer1k` and `completionPer1k` USD rates. If the reader sits behind a router, `LME_READER_ROUTING` passes a provider routing constraint without altering messages or sampling parameters.

Before answering, `run.py` bounds worst-case reader and judge spend (`maxTokens + 2048` input and `20000` output tokens for the reader; `4096` input and `4096` output tokens for the judge) against remaining balance. Each API call reserves serialized request bytes plus maximum completion tokens upfront and settles actual reported usage on completion. HTTP 4xx errors other than 408 release the reservation.

A reader call may take 80 minutes and a judge call ten. Eighty minutes cover the start of a sleeping reader and an answer of 20,000 tokens at six tokens a second, so a slow answer is not cut off. A call is made again only when the connection fails or the server answers `408`, `409`, `429` or `5xx`: up to 20 times within 20 minutes, and after a time-out once for the reader and four times for the judge. The harness repeats such calls itself, up to ten times. When a connection breaks after the server has begun to write, the repeated call draws a new answer, so the log names every repeat. Empty reader responses raise `require(text != "", "Model returned empty text")` immediately without resampling (matching unmodified upstream `evaluation/harness.py`), and malformed judge outputs similarly raise without resampling.

## Operating points and architecture

| Setting | Method | Query-time pipeline |
| --- | --- | --- |
| `evidence` | `agentos_evidence` | Pure retrieval (`24` hybrid candidates, top `12` reranked by local ONNX cross-encoder, zero query-time LLM calls) |
| `fast` | `agentos_fast` | `40` hybrid candidates + single-pass `gpt-6-luna` (`effort: "none"`, `40,000`-token window) `## Support Analysis` on standard tier |
| `balanced` | `agentos_balanced` | `80` hybrid candidates + single-pass `gpt-6-luna` (`effort: "low"`, `80,000`-token window) `## Support Analysis` on standard tier |
| `accurate` | `agentos_accurate` | `80` hybrid candidates + single-pass `gpt-6-luna` (`effort: "medium"`, `80,000`-token window) `## Support Analysis` on standard tier |

The files `evidence.json`, `fast.json`, `balanced.json`, and `accurate.json` define these four operating points.

- **Page Atlas (`@framers/agentos/memory/page-atlas`), and what the query time holds.** Repeated visits to the same page across sessions are merged into canonical page records (`P1`, `P2`, ...), shared site chrome (`S1` when `>= 12` site pages share `> 85%` arrival controls), and structural sibling comparisons (`K1`, ...). Each session is merged into the page records when the harness inserts it, which it does not time for any method. Settling the pages, the site chrome and the comparison of sibling pages runs inside the timed `memory.query()`, before the search (`set_query_context()` performs only opaque trace-ID bookkeeping; an explicit `finalize()` helper is also available for unit tests).
- **Per-record completeness metadata (no global reader header).** Context items carry zero fixed global reader-instruction paragraphs; two queries over disjoint pages share zero boilerplate sentences. Each page record says in its header how complete it is: `(complete outline)` when no line, repeat or control was left out, `(table rows left out, and links in them; all other controls shown)` when only a long table was shortened, and `(excerpt)` otherwise. Session records carry their place in the order of insertion (`[Session #2 of 200]`). When the question names a control that no stored page shows, or that stands on another page, an automatic check says so in one sentence. With `evidence` that sentence comes before the records; otherwise the brief model gets it, and the reader only when there is no brief.
- **Grounded `## Support Analysis` and quote verification.** When a brief model is configured, `brief.mjs` uses `buildSupportAnalysisInstructions` to list observed facts with `[record_id]` citations and exact labels, explain concrete false-premise contradictions when a complete recorded page lacks an assumed control, and end with `Supported answer: ...` when established by the records or `Unresolved: ...` when evidence is absent. There is no second `settle()` retry and no indirect-evidence guessing prompt. Before returning, `verifyCitedQuotes` checks every double-quoted span of three or more characters on a line with a citation against the records cited there. It removes the quotation marks of one that it does not find and adds `(unverified quote)`, while `extractCitedRecords` restricts unbracketed tokens to already-read records.
- **Exact BPE token packing inside `query()`.** `packMemoryItemsByTokens` measures items with `gpt-tokenizer` BPE token counts (`safetyFactor: 0.90`, `templateOverheadTokens: 24`, `perItemOverheadTokens: 4`) so `9,000`-token budgets stay within `9,000` Qwen3.5 `AutoProcessor` tokens even on symbol-dense tables, allowing upstream `evaluation.run_eval` to run with its unmodified `200,000`-token ceiling and zero post-query truncations.

## Development split and question exposure disclosure

`dev-split.mjs` hashes question IDs with SHA-256 within each domain, selecting `45` development questions per domain (`90` total) and holding out `361` (`195` web + `166` enterprise). Only `answer --final` unlocks all `451` questions, refuses `--sample` and `--override`, requires `LME_RECORDS_KEY` with `upload_records` off, and writes `final_run.json` separating development and held-out accuracy.

Prior to frozen baseline tag `longmemeval-v2-final` (commit `1e3c613c0dfd1263094f87f1a234d956953391a1`), code and review transcripts exposed part of the held-out question text, and part of the held-out split is lexically close to the development split. [`held-out-seen.json`](held-out-seen.json) lists every affected ID across four mutually exclusive groups covering all `451` questions:

| Group | Questions | Description |
| --- | ---: | --- |
| Development split | `90` | `45` web + `45` enterprise questions selected by SHA-256 hash (`dev-split.mjs`) for tuning, `search-check`, and `brief-check` |
| Held-out close variants | `52` | Held-out questions sharing `>= 70%` of distinct words with a development question (`3` also share the same normalized answer) |
| Held-out other wording-seen or uncertain | `111` | Remaining held-out IDs whose wording appeared in transcripts/reviews (`115` total in `wording_seen`, `35` in `answer_seen_too`) or could not be ruled out (`13` in `cannot_tell`) outside the `52` close variants |
| Held-out no exposure found | `198` | Held-out questions in none of `wording_seen`, `answer_seen_too`, `cannot_tell`, or `close_variant_of_development_question` |

## CI commands and single-file submission bundle

Use Node 22, root workspace dependencies, and `@framers/agentos` (with `./memory/page-atlas`) installed inside `vendors/agentos`. Set `PYTHONPATH` to the pinned `xiaowu0162/LongMemEval-V2` checkout (`2cc8c540bdb87fe6761629b585e727e1c4704520`).

```bash
V=vendors/longmemeval-v2
D=/mnt/lme/data
I=/mnt/lme/index
export LME_SPEND_FILE=/mnt/lme/spend.json

node "$V/build-index.mjs" --input "$D/trajectories.jsonl" --domain web \
  --haystack "$D/haystacks/lme_v2_small.json" --index "$I" --max-usd "$MAX_USD"

python "$V/run.py" --stage search-check --method agentos_evidence --tier small \
  --domain web --sample 1 --data-root "$D" --index "$I" --max-usd "$MAX_USD" \
  --output-dir /mnt/lme/results/agentos_evidence_web_small

python "$V/run.py" --stage answer --method agentos_balanced --tier small \
  --domain web --sample 1 --data-root "$D" --index "$I" --max-usd "$MAX_USD" \
  --output-dir /mnt/lme/results/agentos_balanced_web_small
```

To build a single standalone, importable Python module satisfying `leaderboard/submission_utils.py:require_single_file` for Step 2 submission packaging:

```bash
node vendors/longmemeval-v2/bundle-single-file.mjs --out agentos_page_atlas_memory.py
```

Package completed domain pairs in Step 1 from the upstream harness checkout:

```bash
python leaderboard/build_submission_step_1_single_operating_point.py \
  runs/agentos_balanced_web_small runs/agentos_balanced_enterprise_small \
  agentos_small balanced small --method agentos
```
