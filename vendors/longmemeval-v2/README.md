# AgentOS memory for LongMemEval-V2

The [official harness](https://github.com/xiaowu0162/LongMemEval-V2/tree/2cc8c540bdb87fe6761629b585e727e1c4704520) inserts a history, times a memory query and passes the evidence to a fixed reader. Each question sees only its inserted sessions. Insert rebuilds the view from compressed session files. Saving and loading a harness memory are unsupported.

It is built on the BM25 index and the rank fusion of AgentOS 0.27.7. The page records and the evidence brief are code of this folder. They are not part of the AgentOS package.

## Run in Actions

Open **LongMemEval-V2** and choose **Run workflow**. Start with `small`, `fast`, one question per domain and `final` off. GitHub hosts one job for web and one for enterprise. Both use the same pinned dataset. The default download is about 1.2 GB and includes question images. Turn on `screenshots` only if you need the trajectory images. Each job extracts its own archives one at a time.

1. **Index** builds the selected tier's sessions. It caches completed work even when a later call fails. Zero dollars works only if the cache already contains every required session.
2. **Search check** measures how often the retrieved text contains every expected phrase and reports mean query time. It uses development questions only. It makes no reader or judge calls.
3. **Brief check** scores the conclusion of the evidence brief with the official scorer, without the reader. It uses development questions only and needs no GPU, so a change can be measured in a few minutes.
4. **Answer** sends the retrieved text and any question image to the official reader. The scorer calls the judge where required. Both evaluation stages build missing index files first.

Set the secret `OPENAI_API_KEY` for notes, embeddings, controller calls and judging. Answer also needs `READER_BASE_URL` and `READER_API_KEY` for an OpenAI-compatible reader.

The workflow **LongMemEval-V2 reader** puts the fixed reader on Modal: [`reader/modal_reader.py`](reader/modal_reader.py) serves the released Qwen3.5-9B weights with vLLM, as its model card describes, with thinking on. It needs the secrets `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET`. The reader stops after one idle minute, and an answer run wakes it first. Start one answer run at a time. The requests of several would wait for each other until some time out. The variable `LME_READER_MODEL` holds the name the endpoint knows the model by (`Qwen/Qwen3.5-9B` by default). Hosts behind a router differ. One we tried answered without thinking, so results from a router are not comparable with a served copy.

The workflow tries to upload available aggregate metrics, timing, run arguments, the search summary and the spend total even after a failure or cancellation. The spend file counts billionths of a dollar, including outstanding reservations. **Leave `upload_records` off unless the benchmark's answers may be shared.** Turning it on uploads the available evaluation directory, including partial records, or the compressed session files for a successful index run. The cache is separate from these downloads.

When the secret `LME_RECORDS_KEY` is set, every search check and answer run also uploads its full records as one encrypted file, and an index run its session files (`openssl enc -aes-256-cbc -pbkdf2 -iter 200000`). That is how we read the misses of a development run without publishing the benchmark's answers.

## Costs and limits

Set `max_usd` once for the whole workflow. Search checks, answers and any new indexing require a positive amount. Each domain gets half, and a run of one domain gets all of it. The jobs cannot borrow from each other. Within a job, indexing, queries, the reader and the judge spend from the same balance. Dispatch a new run with a fresh allowance after interruption. The harness holds reader replies in memory until generation finishes. A stopped answer run cannot resume. When one domain of a run fails, repeat that domain alone with the input `domain`. The official packaging takes the two domains from different runs.

- **Index** pays for notes and stored embeddings. At the [repository rates](../_shared/harness.mjs), a million embedding tokens cost $0.02. A million Luna input tokens cost $0.10 and a million output tokens cost $0.50. Batch notes use half those rates, and a brief written in OpenAI's [fast mode](https://developers.openai.com/api/docs/guides/fast-mode) costs twice as much.
- **Search check** adds query embeddings, and **brief check** also the calls that write the briefs and the judge. BM25, fusion and the premise check run locally.
- **Answer** adds the reader and judge. Neither has an exact entry in the shared table. Set the Actions repository variable `LME_ANSWER_PRICES` to a JSON object keyed by the exact reader name (`Qwen/Qwen3.5-9B` by default) and `gpt-5.2`. Each entry needs positive numeric `promptPer1k` and `completionPer1k` rates in USD per thousand tokens. Use the rates for your endpoints. The brief check needs the judge's rates alone. Missing rates stop the run.

If the reader's endpoint is a router, set the variable `LME_READER_ROUTING` to its provider object, for example `{"quantizations":["bf16"],"require_parameters":true}`. It limits which hosts may answer. The messages and the sampling stay the harness's own.

Before indexing and again before answering, the launcher estimates one reader and one judge call per selected question. It allows the text budget plus 2,048 input tokens for the reader and 4,096 input tokens for the judge. It includes both output limits of 20,000 and 4,096 tokens. If the estimate exceeds the remaining balance, the run stops.

Each request reserves serialized input bytes plus framing and maximum output at the configured rates. Reported usage replaces the reservation. HTTP 4xx responses except 408 release it. A timeout, connection failure or server error keeps it because the provider may have billed the call. Up to sixteen readers run together. A reader short of funds checks every second while other calls can still return money. A large request, especially one with an image, can stop the run below the cap. Verify rates before spending.

Reader and judge requests have a 600-second timeout per attempt. After rate limits, connection errors, HTTP 408, 409 and server errors a call is made up to twenty times. The delay doubles up to a minute and follows a longer Retry-After up to 65 seconds, which bridges an outage of about a quarter of an hour. Once twenty minutes have passed since the first failure, five attempts are the limit. Timeouts, missing choices and empty reader text have a count of their own, with five attempts. Each attempt counts toward the allowance, and a reply without text keeps its reservation. Missing or zero prompt or completion usage stops the call with its reservation intact. The launcher releases the reservation and stops on a reader HTTP 400. The upstream harness alone would score such a request as an empty answer and continue. A reply with no text ends the upstream run, and here the reader is asked again, up to five times in all. A judgement the scorer cannot read is asked for again in the same way.

The index builder paces embedding batches by their token counts. Query embeddings use half the input bytes as an estimate. During search a rate limit permits at most five attempts with waits up to 15 seconds. A request in a query that is not answered in 10 seconds (4 for an embedding) is sent again at once, then with more patience, and all of them share a 165-second deadline inside the bridge's 180-second limit.

## Selection and retrieval

The splitter sorts IDs by SHA-256 within each domain. It takes 45 per domain for development and holds out 361. Both tiers use the same IDs. Only `answer --final` enables all 451 questions. It takes no `sample` and no `overrides`. The workflow also refuses a final run without the secret `LME_RECORDS_KEY`, so that the records of the run survive, or with `upload_records` on. It builds no index, so the one that the settings were tried on has to be in the cache. A final run writes `final_run.json`, with the accuracy on the held-out questions by themselves. Build a package only from runs that have that file. `sample` limits the selected questions per domain. Zero keeps all selected questions. The search check samples after selecting ordered and unordered phrase questions. It uses the scorer's normalization and separators and ignores order for coverage.

The way a question is read, the prompts and the settings were tuned on the 90 development questions. They also handle the answer format these questions ask for, such as offered choices. The page writer knows how ServiceNow and Magento write labels and addresses.

The held-out accuracy is less independent than it may look. 52 of the 361 are close variants of a development question: of all the different words in the two texts, at least 70% stand in both. Three of the 52 have the same answer, upper and lower case aside. The wording of at least 100 held-out questions, and the answers of at least 30, were seen while the module was written, most of them in one code review. [held-out-seen.json](held-out-seen.json) lists their ids. Three review comments that named held-out questions led to changes every setting uses. They concern how page names are found in a question, what the writer concludes when no record shows a page, and the room that the menus named in a question get in a page record. Reviews also ran the lookup of page names and the premise check over all 451 questions. Before the final runs no brief was written, no reader asked and no answer scored for a held-out question. All questions of a domain ask about the same sites, and the histories of the medium tier share almost all of their sessions.

| Setting | What a query does | Time target |
| --- | --- | ---: |
| fast | Luna reads 40,000 tokens of records without a reasoning step and writes an evidence brief | Under 1.5 s |
| balanced | Luna reads 80,000 tokens with a short reasoning step | About 2 s |
| accurate | The same with a longer reasoning step | About 3.5 s |

The files `fast.json`, `balanced.json` and `accurate.json` hold these settings. All of them send their requests in OpenAI's fast mode, which costs twice the standard rate. A brief check costs about 0.7 cents a question for the fast setting and 1.4 cents for the other two, the judge included.

**Page records.** Many sessions record the same page. Searching the copies filled the evidence with one page and left out the others a question compares. The atlas ([atlas.mjs](atlas.mjs)) merges every recording of a page into one record when a session is inserted. It starts with a typical outline, then lists what else was seen there, grouped by the action that brought it up. The record says how many sessions it comes from, so what it lacks was not seen on that page, unless the record says that it leaves something out. Links that differ in a number alone count as one. It names the actions that brought more up, gives the menu or dialog a question names at length, and counts the controls it has no room for. Links in the rows of a table stand in the record for the recording whose outline it shows, up to the eighth row. The others are kept with the step where they were seen. When one address showed two states, such as an empty form and a saved one, the record names what the other state has and lacks. It counts the fields of a form and names the required and read-only ones.

An address is not always a page. Every item of a catalogue can share one address, and so can every record of a form. The titles tell them apart. Records share the name of their form and are merged. Items share nothing but the name of the site and stay separate. A member whose name holds a digit shares an address with others like it, and only the page that carries the name in its title is told apart. Pages below it, such as the comments of two such members, are merged.

**Site records.** Nearly every page of a site repeats its header, menu and footer. They are kept once, in a site record, and left out of the page records. A sidebar that only most pages have stays where it is. An outline that is too long loses its middle, because the sidebar stands at the end, and says how much it leaves out.

**Kinds of page.** Profiles, products or boards have an address each and share most controls. A kind record compares such siblings by what all of them show and what only some do. That tells an owner's view from a visitor's. Controls that the same pages have are listed together. A page that has siblings brings the record of its kind along, and the first sessions found bring the list of all their steps.

**Search.** Keyword scores are the ones AgentOS's `BM25Index` gives for the inserted history, with its tokenizer and constants. They are computed from packed counts, and the spec compares them with the library's. Rank fusion combines them with the embeddings. Each search takes its turn in the pool, and no session gets more than an eighth of the places, or three of a few, while others wait. The list of all steps that the first four sessions bring along is not counted. Every page, form or list the question names is looked up by itself: “the Berths, Crews and Permits grids” brings three records, however often one of them was recorded.

**Evidence brief.** The fixed reader is a small model. It answers well from a page it is shown and tends to say "unknown" when the evidence is spread out or contradicts the question. So another model reads the records first ([brief.mjs](brief.mjs)) and writes down what they establish, with the ids of the records and a conclusion, which is a proposed answer in the form the question asks for. The brief and the records it cites go to the reader. A conclusion that leaves the question open is sent back once, because nobody after the writer can look further, and it may then rest on indirect evidence, which the brief says. The reader mostly follows the proposed answer, so the accuracy is largely that of Luna reading these records. If the provider refuses a request or stays out of reach, the reader gets the records alone. The server prints how often that happened, and `final_run.json` counts the questions without a brief. Ten queries in a row without vectors or a brief end the run, and so do twelve that an outage cost. The reader has not been asked by then, so that domain can be run again. All of it happens inside the timed query, as it does for the official baselines that run a model at query time.

The writer can also look things up before it writes. It can open a page, search again, or read the steps of a session. The override `briefRounds` turns that on. In the brief check it took three more seconds and answered no more of the development questions, so no setting uses it. The same holds for `briefReadings`: three readings at once, each with the records in another order, and one more reply that weighs their briefs when most do not conclude the same. Readers of the same records agreed in most cases, also when they were wrong. Reading twice as many records helped more than either.

Slices stay in memory, so a timed query reads no file but the question's picture. The server prints the time spent in each part of its queries when it stops. Its estimate of 3.2 characters per token decides how much it returns, and the harness applies the reader's tokenizer after the timer stops. Only one worker builds prompts, so a timed query cannot wait behind another insert or query.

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
