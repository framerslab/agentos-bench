# AgentOS memory for LongMemEval-V2

The [official harness](https://github.com/xiaowu0162/LongMemEval-V2/tree/2cc8c540bdb87fe6761629b585e727e1c4704520) inserts a history, times a memory query and passes the evidence to a fixed reader. Each question sees only its inserted sessions. Insert rebuilds the view from compressed session files. Saving and loading a harness memory are unsupported.

## Run in Actions

Open **LongMemEval-V2** and choose **Run workflow**. Start with `small`, `fast`, one question per domain and `final` off. GitHub hosts one job for web and one for enterprise. Both use the same pinned dataset. The default download is about 1.2 GB and includes question images. Turn on `screenshots` only if you need the trajectory images. Each job extracts its own archives one at a time.

1. **Index** builds the selected tier's sessions. It caches completed work even when a later call fails. Zero dollars works only if the cache already contains every required session.
2. **Search check** measures how often the text kept by the official reader tokenizer contains every expected phrase. It times retrieval before truncation and reports mean query time, items returned, items kept and tokens kept. It uses development questions only and makes no reader or judge calls.
3. **Answer** sends the retrieved text and any question image to the official reader. The scorer calls the judge where required. Both evaluation stages build missing index files first.

Set the secret `OPENAI_API_KEY` for notes, embeddings, controller calls and judging. Answer also needs `READER_BASE_URL` and `READER_API_KEY` for an OpenAI-compatible reader.

The workflow **LongMemEval-V2 reader** puts the fixed reader on Modal: [`reader/modal_reader.py`](reader/modal_reader.py) serves the released Qwen3.5-9B weights with vLLM, as its model card describes, with thinking on. It needs the secrets `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET`. The reader stops after four idle minutes, and an answer run wakes it first. The variable `LME_READER_MODEL` holds the name the endpoint knows the model by (`Qwen/Qwen3.5-9B` by default). Hosts behind a router differ: one we tried answered without thinking, so results from a router are not comparable with a served copy.

The workflow tries to upload available aggregate metrics, timing, run arguments, the search summary and the spend total even after a failure or cancellation. The spend file counts billionths of a dollar, including outstanding reservations. **Leave `upload_records` off unless the benchmark's answers may be shared.** Turning it on uploads the available evaluation directory, including partial records, or the compressed session files for a successful index run. The cache is separate from these downloads.

When the secret `LME_RECORDS_KEY` is set, every search check and answer run also uploads its full records as one encrypted file, and an index run its session files (`openssl enc -aes-256-cbc -pbkdf2 -iter 200000`). That is how we read the misses of a development run without publishing the benchmark's answers.

## Costs and limits

Set `max_usd` once for the whole workflow. Search checks, answers and any new indexing require a positive amount. Each domain gets half. The jobs cannot borrow from each other. Within a job, indexing, queries, the reader and the judge spend from the same balance. Dispatch a new run with a fresh allowance after interruption. The harness holds reader replies in memory until generation finishes. A stopped answer run cannot resume.

- **Index** pays for notes and stored embeddings. At the [repository rates](../_shared/harness.mjs), a million embedding tokens cost $0.02. A million Luna input tokens cost $0.10 and a million output tokens cost $0.50. Batch notes use half those rates.
- **Search check** adds query embeddings and any Luna calls. BM25, fusion, the premise check and the cross-encoder run locally.
- **Answer** adds the reader and judge. Neither has an exact entry in the shared table. Set the Actions repository variable `LME_ANSWER_PRICES` to a JSON object keyed by the exact reader name (`Qwen/Qwen3.5-9B` by default) and `gpt-5.2`. Each entry needs positive numeric `promptPer1k` and `completionPer1k` rates in USD per thousand tokens. Use the rates for your endpoints. Missing rates stop the run.

If the reader's endpoint is a router, set the variable `LME_READER_ROUTING` to its provider object, for example `{"quantizations":["bf16"],"require_parameters":true}`. It limits which hosts may answer. The messages and the sampling stay the harness's own.

Before indexing and again before answering, the launcher estimates one reader and one judge call per selected question. It allows the text budget plus 2,048 input tokens for the reader and 4,096 input tokens for the judge. It includes both output limits of 20,000 and 4,096 tokens. If the estimate exceeds the remaining balance, the run stops.

Each request reserves serialized input bytes plus framing and maximum output at the configured rates. Reported usage replaces the reservation. HTTP 4xx responses except 408 release it. A timeout, connection failure or server error keeps it because the provider may have billed the call. Up to eight readers run together. A reader short of funds checks every second while other calls can still return money. A large request, especially one with an image, can stop the run below the cap. Verify rates before spending.

Reader and judge requests have a 600-second timeout per attempt. Rate limits allow up to ten attempts, following Retry-After or doubling the delay with jitter, capped at 65 seconds. Connection errors, HTTP 408, 409 and server errors allow up to five attempts. Each attempt counts toward both limits. Missing choices or empty reader text also get up to five attempts and keep the reservation. Missing or zero prompt or completion usage stops the call with its reservation intact. The launcher releases the reservation and stops on a reader HTTP 400. The upstream harness alone would score an empty reply and continue.

The index builder paces embedding batches by their token counts. Query embeddings use half the input bytes as an estimate. During search a rate limit permits at most three attempts with waits up to eight seconds. All API requests for a query share a 165-second deadline inside the bridge's 180-second limit.

## Selection and retrieval

The splitter sorts IDs by SHA-256 within each domain. It takes 45 per domain for development and holds out 361. Both tiers use the same IDs. Only `answer --final` enables all 451 questions. `sample` limits the selected questions per domain. Zero keeps all selected questions. The search check samples after selecting ordered and unordered phrase questions. It uses the scorer's normalization and separators and ignores order for coverage.

| Setting | Search | Text target | Time target |
| --- | --- | ---: | ---: |
| fast | Embed the question and rerank locally | 10,800 tokens | Under 1 s |
| balanced | One Luna call suggests searches, and Luna writes an evidence brief from 32,000 tokens of records | 14,000 tokens | About 5 s |
| accurate | Up to three rounds can search or open session parts, and Sol writes the brief from 70,000 tokens | 24,000 tokens | Under 60 s |

The evidence brief is the part that helps most with questions built on a false assumption. The fixed reader is a small model and tends to answer "unknown" to them. A larger model reads more records than the reader is given, checks what the question takes for granted against them, and writes what they establish. The brief goes to the reader ahead of the records. Its time counts as query time, as for the official baselines that run a model at query time.

The last two settings send any question image to Luna. Balanced logs a malformed decision and searches the original question. Accurate retries once per round before doing the same. The reader receives the question image in every setting.

Keyword scores use AgentOS's `BM25Index` tokenizer and constants. The spec compares scores with the library. Documents tied at the cutoff can differ. Rank fusion combines lexical and dense results. A local cross-encoder reserves up to 96 of its 256 tokens for the question. Slices stay in memory. The server prints the time spent in each part of its queries when it stops.

The server estimates 3.2 characters per token and returns items of at most 1,200 characters, preferring line endings in the last third. Blank lines separate records. A marker identifies a record cut by the character budget. After timing, the harness can remove more whole items to fit the reader token limit. Only one worker builds prompts so a timed query cannot wait behind another insert or query.

The premise check uses whole labels on observed pages. It normalizes case, punctuation and spacing. A quotation alone does not establish a control name. The check skips substring requests, choices, examples and ambiguous page references. If a named control is absent, it suggests nearby labels by shared character pairs. For a known page it can point to another page that shows the label. Goals, thoughts and generated notes do not count as page evidence.

## CI commands

Use Node 22, the root dependencies and the pinned package under `vendors/agentos`. Set `PYTHONPATH` to the pinned harness checkout with its requirements and CPU PyTorch installed for Python 3.11. Set `MAX_USD` to the domain's share. Use a new spend file for each job and keep it across stages in that job. Keep the index directory across runs.

```bash
V=vendors/longmemeval-v2
D=/mnt/lme/data
I=/mnt/lme/index
export LME_SPEND_FILE=/mnt/lme/spend.json
node "$V/build-index.mjs" --input "$D/trajectories.jsonl" --domain web \
  --haystack "$D/haystacks/lme_v2_small.json" --index "$I" --max-usd "$MAX_USD"

python "$V/run.py" --stage search-check --method agentos_fast --tier small \
  --domain web --sample 1 --data-root "$D" --index "$I" --max-usd "$MAX_USD" \
  --output-dir /mnt/lme/results/agentos_fast_web_small

python "$V/run.py" --stage answer --method agentos_balanced --tier small \
  --domain web --sample 1 --data-root "$D" --index "$I" --max-usd "$MAX_USD" \
  --output-dir /mnt/lme/results/agentos_balanced_web_small
```

Use a fresh output directory each time. Repeat for `enterprise` in its own job. The third method is `agentos_accurate`. Add `--preflight` to the answer command to check the estimate without calling a model.

Use `--notes-model none` on both builder and runner to omit notes. The builder's `--batch` option saves the job ID and polls for up to 24 hours. Resume with the same flags and directory after interruption. A terminal partial failure saves usable notes and lists the sessions to retry. Restart to build the missing notes. Previously submitted usage is reported separately.

## Package completed runs

Step 1 needs both full answer directories, including their runtime inputs and records. Use the same `--method agentos` for every setting. From the harness checkout, with both directories under `runs/`, run the following command for the fast setting on the small tier.

```bash
python leaderboard/build_submission_step_1_single_operating_point.py \
  runs/agentos_fast_web_small runs/agentos_fast_enterprise_small \
  agentos_small fast small --method agentos
```
