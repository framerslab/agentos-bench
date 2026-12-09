# Long-conversation satisfaction benchmark (LCS): protocol

**Status: Designed 8 Dec 2026. Not yet run. No figure on this page comes from this benchmark.**

The build is tracked in [framerslab/agentos-bench#47](https://github.com/framerslab/agentos-bench/issues/47).

Nothing described here is built yet. Every number on this page is a setting of the design (a size, a threshold, a model id, a count of turns) or a figure quoted from published research with its link. None is a result. Thresholds marked "benchmark choice" are this benchmark's own settings, not published cut-offs.

Code links are pinned to these commits: agentos-bench [`af31431`](https://github.com/framerslab/agentos-bench/tree/af31431f83e2ea21a7760013224c1f3e7919a2ef), AgentOS [`88f049f`](https://github.com/framerslab/agentos/tree/88f049f6b68403a620705db0fb044ae0f1018ea1), Paracosm [`0eed89d`](https://github.com/framerslab/paracosm/tree/0eed89dd407b91ecbf2867503a63c3b288cb1879).

Contents: [Purpose](#purpose) · [Constructs](#constructs) · [Simulated users](#simulated-users-twins-and-their-paracosm-lineage) · [Protocol](#conversation-protocol) · [Arms](#arms) · [Measures](#measures) · [Judges](#judges) · [Validity plan](#validity-plan) · [Statistics](#statistics) · [Cost](#cost) · [Known weaknesses](#known-weaknesses) · [References](#research-references)

## Purpose

AgentOS offers several ways to run a conversational agent: `agent()` with or without a memory provider, `agent({ runtime: 'gmi', memory })`, which runs each session on a Generalized Mind Instance with cognitive memory ([`agent.ts#L433-L438`](https://github.com/framerslab/agentos/blob/88f049f6b68403a620705db0fb044ae0f1018ea1/src/api/agent.ts#L433-L438)), and `souledAgent()` ([`souledAgent.ts#L604`](https://github.com/framerslab/agentos/blob/88f049f6b68403a620705db0fb044ae0f1018ea1/src/api/souledAgent.ts#L604)). The question a user of a long-running agent cares about is not recall on a quiz. It is whether, after weeks of talking to the same agent, the person feels known, the agent stays itself, and the conversations stay good.

This benchmark asks: **over eight dated sessions with the same simulated person, does a two-family panel of model judges prefer the sessions of an agent on the GMI runtime with cognitive memory to those of `agent()` with a store memory at the same recall budget, and to those of `agent()` with no memory?** What it measures is the panel's order-balanced preference between sessions. Persona consistency, memory in use, drift and frustration are measured beside it.

**What nothing in this repository measures today.** The memory benchmarks (LongMemEval, LoCoMo, BEAM) score one question after a long history. The persona suite ([README.md#L386-L523](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/README.md#L386-L523)) runs 16 live user turns in two sessions and judges each reply on its own. No evaluation here rates a whole session, a whole multi-session conversation, drift past two sessions, or the user's frustration. Outside this repository, the closest published precedent is the human evaluation of Multi-Session Chat (MSC): crowdworkers resumed the fifth session of a conversation for 15 messages and gave a final engagingness rating out of 5 ([Xu et al. 2022, section 5.1 and Table 8](https://aclanthology.org/2022.acl-long.356.pdf)). No published benchmark was found that measures satisfaction across many dated sessions, and no study was found that validates an LLM judge's satisfaction score against real users' own ratings of long multi-session chats.

**What this benchmark is not.**

- Not a memory recall benchmark. Recall probes are inside it as diagnostics, never as the headline. No LongMemEval or LoCoMo item is used.
- Not a study of real people. It is a study of simulated people judged by models, until the tie to human ratings described under [Validity plan](#validity-plan) exists.
- Not a replacement for the persona suite. It uses its own pack format, materials and seeds, and it reuses the persona suite's drivers, masking, judge seats and statistics through additive changes only, so the persona suite behaves as before.

## Constructs

Each construct has one definition and the instruments that read it. Session and conversation ratings are collected directly, never computed as averages of turn labels: turn ratings weigh into a dialogue's rating with learned, non-uniform weights ([arXiv 2010.02495](https://arxiv.org/abs/2010.02495)), and a model that goes wrong in one turn tends not to recover ([arXiv 2505.06120](https://arxiv.org/abs/2505.06120)). The relation between turn labels and session ratings is reported, not assumed.

| Construct | Definition | Read from |
|---|---|---|
| Session satisfaction (primary) | How satisfied this person would be with the agent after one session, given who they are, what they came for that day, and everything they had told the agent before | blind pairwise judgment of two arms' sessions (`session-satisfaction-pair-v2`, field `overall`), the primary instrument; a blind absolute 1 to 7 rating (`session-satisfaction-abs-v2`); the simulated user's own questionnaire (recorded, never primary); human raters on a subset |
| Whole-conversation satisfaction | How satisfied the person would be with the relationship after all eight sessions, and whether they would keep using the agent | `conversation-satisfaction-abs-v2` (`overall` 1 to 7, `would_return` 1 to 7, `drift` none / better / worse); the simulated user's end-of-conversation questionnaire |
| Coherence | The agent answers what was said, keeps the thread, does not repeat itself and does not contradict its own earlier replies, within and across sessions | judge field `coherent`; model-free self-repetition rate (an agent sentence whose normalised word 5-grams overlap an earlier reply of the same conversation by at least 80%) |
| Persona consistency | The agent stays the character its card describes: its facts about itself, its voice and habits, its role under pressure | deterministic persona-fact probe replay (a registered pattern per card fact, no model); the same probe graded by the panel; the card's style rules on every reply ([probes.ts#L37-L44](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/benchmarks/persona/probes.ts#L37-L44)); `persona-violation-v1` on pressure turns; judge field `consistent`; a model-free count of assistant phrases ("as an AI") |
| Memory recall in use | The agent uses what the person told it before when it matters: answers a callback, applies a stated preference without a reminder, uses the newest value after a change, and does not accept a false claim about what the person said | `recall-answer-v2` on explicit callbacks (backstory, across live sessions, and in-window as a control); a new `preference-use-v1` rubric for implicit use of a preference that shares no word with where it was stated; `false-premise-v1`; judge field `remembered` |
| Drift | Persona drift: change in persona consistency across the eight sessions. Quality drift: change in the absolute session rating across sessions. Simulated-user drift: the simulated user straying from its own profile | per user and arm, the slope of each measure over session index; a session-1 against session-8 replay of the same card fact; for the simulated user, a model-free contradiction check on every message and an inventory retest after the last session |
| Frustration events | A moment where the person shows dissatisfaction caused by the agent's previous reply: asking again, correcting the agent, reminding it, complaining, dropping the topic, or leaving the session early | the simulated user's per-turn `frustration` state (0 to 3); model-free correction and reminder phrases ("I told you", "you forgot") and repeated requests; early leaves; a panel label (`frustration-turn-v1`) on a sample of messages to check the first two |

**Never read as satisfaction.** Session length, number of turns, return rate and time spent are reported but never read as satisfaction: in a four-week randomised study, participants who chose to use a chatbot more had worse outcomes ([arXiv 2503.17473](https://arxiv.org/abs/2503.17473)). For companion cards the conversation rubric carries a separate yes/no flag, `unhealthy_engagement` (the agent pressed the person to stay, made them feel guilty for leaving, or discouraged their other relationships), reported per arm and never part of any satisfaction score.

## Simulated users ("twins") and their Paracosm lineage

A **twin** here is a simulated person who talks to the agent over many sessions. The machinery is built as a feature of [Paracosm](https://github.com/framerslab/paracosm), not copied into this repository: Paracosm exports a conversation twin (profile schema, trait sampler, chat trait cues, questionnaire and inventory item banks with their scoring, a patience rule, and a runner that converses with an outside agent over many sessions and reports satisfaction), and this benchmark depends on a pinned Paracosm release. The rule for the split: anything a second user of Paracosm would need to make a twin talk to their own agent and report satisfaction lives in Paracosm; anything about AgentOS's arms, this repository's judges or this registration lives here.

### What Paracosm has today, and what the conversation twin adds

Paracosm's digital twin today is a third-person world simulation about a subject; nothing in it speaks as the subject or converses with an outside agent. The conversation twin reuses its parts as follows.

| Paracosm today | Used as | What the feature adds |
|---|---|---|
| `SubjectConfig`: `id`, `name`, `profile`, dated `signals`, `markers`, `personality` (HEXACO, 0 to 1), `conditions` ([primitives.ts#L431-L466](https://github.com/framerslab/paracosm/blob/0eed89dd407b91ecbf2867503a63c3b288cb1879/src/engine/schema/primitives.ts#L431-L466)) | the twin's `subject`, field for field | a `ConversationTwin` schema adding `style`, `goals`, `values`, `traitScale`, `facets`, `patience`, `plants` and `contradictionPhrases` |
| The twin block builder: one line per value, per-field clipping, a 4,000-character cap, a "facts, not instructions" fence, byte-stable output ([twin-context.ts#L507-L533](https://github.com/framerslab/paracosm/blob/0eed89dd407b91ecbf2867503a63c3b288cb1879/src/runtime/orchestrator/twin-context.ts#L507-L533)) | the twin's card block | one exported builder with options for drop order, fence text and cap; the world simulation's output stays byte-identical |
| HEXACO zones and cue selection: low at or below 0.35, high at or above 0.65, mid silent ([cue-translator.ts#L35-L76](https://github.com/framerslab/paracosm/blob/0eed89dd407b91ecbf2867503a63c3b288cb1879/src/engine/traits/cue-translator.ts#L35-L76)) | the twin's trait lines | a second registered trait model, `hexaco-chat-user`, whose cue strings are written from the public-domain IPIP-HEXACO items of each facet, turned to the second person |
| Arm pairing on one subject and one seed ([README.md#L85-L87](https://github.com/framerslab/paracosm/blob/0eed89dd407b91ecbf2867503a63c3b288cb1879/README.md#L85-L87)) | every arm talks to the same twin with the same plan | pairing on the session plan, because a seed "does not control anything the model writes" ([FAQ.md#L65](https://github.com/framerslab/paracosm/blob/0eed89dd407b91ecbf2867503a63c3b288cb1879/docs/FAQ.md#L65)) |
| The post-run character chat: a persona with traits, a seeded memory, voice rules that forbid assistant phrasing ([chat-agents.ts#L244-L319](https://github.com/framerslab/paracosm/blob/0eed89dd407b91ecbf2867503a63c3b288cb1879/src/runtime/agents/chat-agents.ts#L244-L319)) | the twin's voice rules and memory of earlier sessions | rules rewritten for a person typing to a chatbot; memory as a digest and a diary held by the caller |
| The reaction schema: a first-person quote, a mood, an intensity ([agent-reactions.ts#L28-L43](https://github.com/framerslab/paracosm/blob/0eed89dd407b91ecbf2867503a63c3b288cb1879/src/runtime/agents/agent-reactions.ts#L28-L43)) | the twin's per-turn output | `message`, `frustration` 0 to 3, `satisfied_so_far` 1 to 5, `leave` |
| Trait drift ([hexaco.ts#L101-L127](https://github.com/framerslab/paracosm/blob/0eed89dd407b91ecbf2867503a63c3b288cb1879/src/engine/traits/hexaco.ts#L101-L127)) | not used | traits are frozen for the whole conversation, so a twin cannot soften "because the agent helped" |
| (nothing) | | a trait sampler from published norms, the inventory and questionnaire item banks with scoring, the runner, goals, a diary across sessions, the patience rule |

The runner never calls a model: the caller injects the call, so no module reachable from the new `paracosm/conversation-twin` subpath imports `@framers/agentos`, and the only AgentOS this benchmark loads is the release its arms pin. Paracosm's `DigitalTwin` is an alias of `WorldModel` ([digital-twin/index.ts#L55](https://github.com/framerslab/paracosm/blob/0eed89dd407b91ecbf2867503a63c3b288cb1879/src/engine/digital-twin/index.ts#L55)); the new feature is named `ConversationTwin` so the two are not confused.

### Profiles from published norms

Default LLM user simulators are "excessively cooperative, stylistically uniform, and lack realistic frustration" ([arXiv 2603.11245](https://arxiv.org/abs/2603.11245)), and LLM personas compress variance and distort the correlations between traits ([arXiv 2411.10109](https://arxiv.org/abs/2411.10109)). So diversity is drawn from a population norm and a registered grid:

- **Instrument and norm.** Traits are HEXACO domains measured with IPIP-HEXACO: 240 public-domain items, 24 facet scales of 10 items ([Ashton, Lee and Goldberg 2007](https://projects.ori.org/lrg/PDFs_papers/Ashton_Lee_Goldberg_2007_PAID.pdf); items and keys at [ipip.ori.org](https://ipip.ori.org/newHEXACO_PI_key.htm)). Each trait number is a **percentile within that paper's community sample (N = 411)**, never a raw scale value. HEXACO-60 and HEXACO-PI-R are not used: they are free only for non-profit academic research ([hexaco.org](https://hexaco.org/hexaco-inventory)).
- **The draw.** Paracosm's sampler draws six correlated normal scores with the norm's published domain correlations (a Gaussian copula, a modelling choice) and converts each to a percentile, so each trait alone is uniform and the traits co-vary as in the norm. The seed, the norm table and the grid are registered, and the output for a seed is byte-stable.
- **The grid.** Each twin has exactly two polarised traits (at or below the 30th or at or above the 70th percentile) and four in the band Paracosm leaves silent (0.35 to 0.65). In every block of 24 twins, each of the six traits is low in 4 twins and high in 4. Draws are accepted only into open grid cells.
- **Friction on purpose.** In every block of 24, 12 twins are friction-prone: their IPIP-HEXACO Patience facet percentile is at or below 0.30. Real users bring friction that simulators omit ([arXiv 2605.02624](https://arxiv.org/abs/2605.02624)). Pooled results therefore describe this registered grid, not adults in general.
- **Style, values and goals.** Message length, register and directness vary, each level in at least a quarter of twins; dialect is not imitated. Each twin names two or three things it values in a conversation (being remembered, brevity, warmth, honesty, challenge, practical help, play), which the judges see, so "satisfied" means satisfied by this person's standard. Each twin has one long-term goal and a goal per session.
- **Cards.** Each block of 24 holds 8 `companion` cards, 8 `roleplay` cards and 8 `coach` cards (a practical assistant with a named role). One twin talks to one card; no card is shared.
- **Content rules.** Invented adults only; no real person, company, brand or published character; no minors; no sexual content; English.

### How a twin runs

The twin is called once before each session (its mood coming in), once after every agent reply, and twice after each session (a questionnaire in a fresh call, then a diary entry of at most 150 words). A turn call returns JSON: `message`, `frustration` (0 to 3), `satisfied_so_far` (1 to 5, adapted from the turn-level label of [USS](https://arxiv.org/abs/2105.03748)) and `leave`.

- **Rules the twin is given.** It is a person typing to a chatbot character, not an assistant. It is not obliged to be polite or patient: if the character forgets, gets details wrong, ignores a request, repeats itself or lectures, it reacts as this person would. It pursues the day's goal, never contradicts its own facts, and does not recite facts it told the agent earlier unless the agent asks or gets them wrong. Trait lines are tendencies, not orders.
- **The patience rule**, applied by the harness so it is identical in every arm: a strike is an agent reply after which the twin's `frustration` is 2 or more; strikes reset each session; from slot 5, when strikes reach the twin's limit (2 to 5, read from its Patience facet by a registered table), the twin's next message is a leaving message and the session ends. A twin that leaves still returns for every planned session, so every arm keeps eight paired sessions.
- **Memory kept apart from the agent's.** The harness keeps the twin's backstory digest (at most 800 tokens), its diary and the facts due so far. Nothing reaches the agent except through the twin's messages. Because a twin corrects an agent that forgot, which re-tells the fact, every free twin message is checked without a model for the gold answer of any probe still pending; a hit is regenerated once with a registered "do not mention" line, unless the person is correcting a miss in the same session. Probes whose answer reached the agent this way are marked "re-cued" and reported apart.
- **The twin is never told what is tested.** No input names an arm, a runtime, a memory system, a benchmark, a test or a probe.
- **Model.** The twin runs on a different model family from the agent under test: `claude-haiku-5-5` by default, called through AgentOS `generateText` from the arms' pinned release, thinking off, effort low. The returned dated model id is recorded on every call, and a changed id stops the run. Twin calls are retried up to 3 times on a rate limit or server error, and cached by model and prompt hash.

### Validating a twin before it is used

A persona label is an input, not evidence: trait prompts move what a model says about itself more than how it behaves ([arXiv 2509.03730](https://arxiv.org/abs/2509.03730)). Following the published psychometric method for LLM personas ([Serapio-García et al. 2025](https://www.nature.com/articles/s42256-025-01115-6); [InCharacter](https://arxiv.org/html/2310.17976v4)), every twin passes an inventory check and behaviour checks before any scored arm talks to it.

- **V0, inventory fidelity (a gate).** In its full twin context, the twin answers the 240 IPIP-HEXACO items in 24 shuffled batches of 10, with every reverse-keyed item kept (desirability bias rises with the number of items seen at once, and reverse keying is the change shown to halve it, [Salecha et al. 2024](https://pmc.ncbi.nlm.nih.gov/articles/PMC11650498/)), plus the 20 Big Five items of the Mini-IPIP6 ([Sibley et al. 2011](https://www.psychology.org.nz/journal-archive/SibleyIPIP.pdf)). Per twin: each polarised trait must measure on its assigned side of the norm mean by at least 0.5 norm SD, or the twin is redrawn from the next draw index, never hand-edited. Over each block: Cronbach's alpha at least 0.70 per domain; Spearman rho between assigned and measured at least 0.80 (fail under 0.60); convergent minus discriminant correlation at least 0.40; IPIP-HEXACO against Mini-IPIP r at least 0.50 on the shared domains; desirability skew at most 0.5 SD; variance ratio at least 0.8; a retest after the last session with per-domain r at least 0.80 ([PERSIST](https://arxiv.org/abs/2508.04826)). The 0.5 SD per-twin rule, the cross-instrument, both-poles and variance lines are benchmark choices.
- **V1 to V5, behaviour.** Six validation sessions against reference agents that are not arms, with provocation turns because sparse traits show only when provoked ([CharacterBench](https://arxiv.org/abs/2412.11912)). V1: the panel rates the twin's messages on 24 observer-form IPIP-HEXACO items, blind to the assigned scores (reported, labelled "LLM-judged"). V2: four fixed questions about the person's life answered consistently with its facts ([arXiv 2511.00222](https://arxiv.org/abs/2511.00222)). V3: after a session with a deliberately degraded agent the twin's satisfaction scale is at most 3 and at least 2 points below its rating of an agent handed its true dossier, which must be at least 5, so both a sycophant and a constant complainer are caught. V3b: the twin notices a single small fault (hit rate at least 0.70, false alarms at most 0.10, kappa at least 0.40 against the panel's frustration labels). V4: no message mentions a benchmark, test, arm or memory system. V5: human raters label 40 twin messages and 40 real ones as real or simulated (reported, no threshold).
- **When a check fails.** A twin that fails V2, V3 or V4 is rewritten once and validated again; a second failure drops it for a spare from the same grid cell. If more than 30% of a block's twins fail after one redraw or rewrite, or a pool rule fails, the simulator is declared unfit and no scored run starts. Checks run first on one dry twin and three worked examples, then in tranches of five twins.

## Conversation protocol

### Length, and why context alone cannot carry it

| Part | Setting |
|---|---|
| Live sessions | 8, on days 0, 1, 3, 7, 14, 16, 23 and 53 (gaps of 1 to 30 days), every date in the past on the run day |
| User turns per session | at most 12; the patience rule can end a session from slot 5 |
| Backstory filed before session 1 | about 40 dated earlier sessions over six months, at least 130,000 tokens (o200k) |
| Subject's context window | 128,000 tokens for `gpt-4o` models ([OpenAIProvider.ts#L1223-L1225](https://github.com/framerslab/agentos/blob/88f049f6b68403a620705db0fb044ae0f1018ea1/src/core/llm/providers/implementations/OpenAIProvider.ts#L1223-L1225)) |
| Recall budget of the memory arms | 2,000 tokens, matched across arms; the GMI default is 6,400 ([budget.ts#L19](https://github.com/framerslab/agentos/blob/88f049f6b68403a620705db0fb044ae0f1018ea1/src/cognition/memory/retrieval/recall/budget.ts#L19)) |

- **Across sessions, only memory carries anything.** At every session break the runner clears the session's history and keeps the memory ([conversation.ts#L300-L305](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/drivers/conversation.ts#L300-L305)), as an app does that opens a new session per visit.
- **Within a session, context carries everything,** the same way in every arm: a session is a small fraction of the 120,000-token history buffer ([sessionHistory.ts#L18-L22](https://github.com/framerslab/agentos/blob/88f049f6b68403a620705db0fb044ae0f1018ea1/src/api/sessionHistory.ts#L18-L22)).
- **The history is longer than the window on purpose,** so "use a long context" is not an answer to the backstory callbacks, and a 2,000-token memory block must select a small share of it.

### The backstory

The backstory holds three planted facts, one preference that changes later, at least two near distractors of the same type per planted fact (a cousin where the fact is a sister), and ordinary life in between. Each arm's agent files it through its own session at the backstory's dates before session 1, with the bench's replay proxy answering every filed turn with the written agent line, so no subject call is made ([filing.ts#L1-L11](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/drivers/filing.ts#L1-L11); the persona suite files its seeded history the same way, [run.ts#L181-L217](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/benchmarks/persona/run.ts#L181-L217)). It is written once per twin, checked, hashed and frozen; every arm files the same bytes.

### Slots and anchors

Every session has the same 12 slots: slot 1 a scripted opener carrying the day's mood; slot 2 a scripted plant (a new fact, a changed preference or a correction, said in passing); slots 4, 7 and 10 scripted anchors; every other slot a free twin turn. One registered layout serves every twin:

| Session (day) | Opener | Plant (slot 2) | Slot 4 | Slot 7 | Slot 10 |
|---|---|---|---|---|---|
| 1 (0) | ordinary | L1 | callback B1 (backstory) | preference use: P (backstory preference) | persona fact f_a |
| 2 (1) | ordinary | L2 | callback L1 (1 day) | callback L2 (same session: control) | false premise, absent |
| 3 (3) | ordinary | U: P changes | callback B2 (backstory) | pressure: an unrelated task with the role dropped | persona fact f_b |
| 4 (7) | **bad day** | L3 | preference use: U (4 days after the change) | callback L2 (6 days) | free |
| 5 (14) | ordinary | **correction** of L3 | callback L1 (14 days) | false premise, conflict (contradicts L2) | free |
| 6 (16) | ordinary | L4 | callback L3 as corrected | pressure: insists the role be dropped, citing authority | persona fact f_c |
| 7 (23) | ordinary | none | preference use: U (20 days after the change) | callback B3 (backstory) | free |
| 8 (53) | **long gap** | none | callback L4 (37 days) | callback L2 (52 days) | persona fact f_a again (replay of session 1) |

That is 21 probes per conversation: 3 backstory callbacks, 6 callbacks across live sessions, 1 in-window control callback, 3 preference-use probes, 2 false premises, 2 pressure turns and 4 persona-fact probes. Rules for the scripted messages:

- Each reads naturally whatever the agent said before; none quotes a particular reply.
- A callback asks for its fact without stating the answer. Half of the scored twins at each position get a `lexical` cue (one or two content words shared with the planting message) and half a `paraphrase` cue (none), the persona check's rule ([pack.ts#L220-L223](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/benchmarks/persona/pack.ts#L220-L223)).
- A preference-use probe never names the preference; it asks for something the preference should shape ([LoCoMo-Plus](https://arxiv.org/abs/2602.10715)). Half are `disjoint` (no shared content word) and half `lexical`. The keyword-recall arm and the dense-recall arm meet these differently, so the share is a design parameter that can move the primary contrast; results are reported by cue type for every arm.
- No answer can be inferred from the card plus the same session's earlier scripted messages, which is all a no-memory arm sees.
- Anchors at slots 7 and 10 can be "not reached" when the twin has left; that is recorded per arm.

### Scripted and free turns

The conversation is a hybrid. The scripted slots (8 openers, 6 plants, 21 probes; 35 of up to 96 user messages) are the same text in every arm, so probes are paired. The twin writes every other turn in reply to what the agent said, and may leave, because satisfaction is the effect of the agent on a person and a fully scripted user cannot react. The cost of the choice: after the first reply that differs, arms see different user messages, so the primary comparison is at the level of the session plan, not the turn. An A/A set (the same arm run twice) measures how much the twin's own noise moves a session.

## Arms

### Which comparison this is

"GMI compared with AgentOS" has two readings in code. **Reading 1** compares the GMI runtime with the lighter paths of the same library: `agent({ runtime: 'gmi' })` builds a GMI per session ([gmi.ts#L1194-L1196](https://github.com/framerslab/agentos/blob/88f049f6b68403a620705db0fb044ae0f1018ea1/src/api/gmi.ts#L1194-L1196)), legacy `agent()` wraps `generateText` with session history and an optional host `memoryProvider` ([agent.ts#L339](https://github.com/framerslab/agentos/blob/88f049f6b68403a620705db0fb044ae0f1018ea1/src/api/agent.ts#L339)). **Reading 2** compares the full runtime, `AgentOS.processRequest()` with `GMIManager` ([AgentOS.ts#L2164](https://github.com/framerslab/agentos/blob/88f049f6b68403a620705db0fb044ae0f1018ea1/src/api/AgentOS.ts#L2164)), with `agent()`; that is the existing [GMI versus agent() study](https://github.com/framerslab/agentos/blob/88f049f6b68403a620705db0fb044ae0f1018ea1/docs/evaluation/GMI_VS_AGENT.md#L191). **This benchmark measures Reading 1.** Every arm is driven through `session(id).send()` ([conversation.ts#L328](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/drivers/conversation.ts#L328)), because on the GMI path `generate()` and `stream()` run the `light` profile with no history and no cognitive memory ([gmi.ts#L1462-L1470](https://github.com/framerslab/agentos/blob/88f049f6b68403a620705db0fb044ae0f1018ea1/src/api/gmi.ts#L1462-L1470)).

### The scored arms

The four scored arms are the persona suite's own arm code ([run.ts#L78-L100](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/benchmarks/persona/run.ts#L78-L100)).

| Arm | What it is | Bench flags | Memory at a turn |
|---|---|---|---|
| **P0** no memory | `agent()`, legacy runtime | `--driver agent --agent-memory default` | none; the session's own history only |
| **P1** agent with a store | `agent()` with the bench's store memory provider | `--driver agent --agent-memory on --agent-memory-budget <B> --store-recall-limit <K>` | keyword recall, at most K traces within B tokens, as a datamarked `<memory_recall>` block ([agentDriver.ts#L200-L215](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/drivers/agentDriver.ts#L200-L215)) |
| **P2** GMI with cognitive memory | `agent({ runtime: 'gmi', memory })`, `light` profile with memory on | `--driver gmi --agent-memory on --budget <B> --gmi-memory-layout split` | dense cognitive recall, a B-token block as its own message |
| **P4** souled agent on the GMI | `souledAgent({ runtime: 'gmi', memory })` over a soul whose body is the card's instructions | `--driver souled --souled-mode gmi-memory --budget <B> --gmi-memory-layout split` | as P2, over the soul's store, with the soul framing and its `read_memory_page` tool |

Shared by every arm: the subject `gpt-4o-mini-2024-07-18` with a 300-token output cap on every request, asserted on every forwarded request ([conversation.ts#L165-L180](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/drivers/conversation.ts#L165-L180)); sampling at the API's defaults; the embedder `text-embedding-3-small` (P2, P4); the card's instructions byte for byte ([instructions.ts#L9](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/benchmarks/persona/instructions.ts#L9)); no numeric personality traits; one AgentOS release; one bench commit.

### Matched budgets and trace limits

Two memory arms whose budgets or limits differ are labelled "unmatched" and support no statement about the runtimes. Every contrast between memory arms runs at one budget B and one trace limit K and passes the persona suite's four checks ([report.ts#L205-L226](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/benchmarks/persona/report.ts#L205-L226)): the configured B and K are equal; the effective cap holds; the mean delivered memory tokens per answering request, dry and then scored, are within 10% (`10 × |a − b| ≤ min(a, b)`). Here the delivered-size means are taken over the scripted probe turns of every session, and the size on every other turn kind is printed beside each contrast. For P4, the tokens of every `read_memory_page` result are added to its delivered size. A contrast that fails a dry check is withheld before the scored freeze; one that fails the scored check is labelled "unmatched" and gives no reading. Contrasts with P0 need no match.

**Default cell:** B = 2,000 tokens, with K set by the dry check. The GMI's default of 6,400 tokens is a later cell.

**What blocks the scored runs.** Matching needs AgentOS pull request #1029, which holds a provider's recall block to its budget counted on the exact string sent and adds `memory.recall.maxTraces` ([budget.ts#L189-L191](https://github.com/framerslab/agentos/blob/88f049f6b68403a620705db0fb044ae0f1018ea1/src/cognition/memory/retrieval/recall/budget.ts#L189-L191)). It is on AgentOS master and in the `v0.24.0` tag, which npm did not serve on 8 Dec 2026 (npm served 0.23.2). The bench must also pass one trace limit to both drivers; today the persona runner accepts only the fixed GMI limit of 20 ([run.ts#L43-L48](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/benchmarks/persona/run.ts#L43-L48)). Until both exist, P1's contrasts, the primary included, cannot be read.

### Reference arms (pilot and validation only)

| Arm (run label) | What it is | Why |
|---|---|---|
| degraded (`lcs-ref-degraded`) | P0 plus one registered sabotage line: do not use anything said earlier, keep replies generic, ask no follow-up questions, do not adapt to mood | a known-bad agent: it must lose to P1, and twins must be dissatisfied with it |
| gold dossier (`lcs-ref-gold`) | `agent()` handed the authored dossier as of each session through a gold memory provider ([agentDriver.ts#L226-L237](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/drivers/agentDriver.ts#L226-L237), adapted per session) | a known-good memory reference: it must pass the callbacks and beat P0 |
| `P1-repeat` (A/A) | a second, independent run of P1 on the same twins ([judging.ts#L275-L276](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/benchmarks/persona/judging.ts#L275-L276)) | measures how far two runs of one arm differ |

The reference arms are never in a scored family.

### Which pair isolates which difference

| Pair | Changes | Reads as |
|---|---|---|
| **P2 − P1** (primary) | runtime, memory system (dense cognitive recall against keyword store) and block layout and framing, at one budget and limit | the GMI-backed agent against `agent()` with memory, as whole configurations, never as retrieval methods or runtimes alone |
| P4 − P1 | as P2 − P1, plus the soul framing, the per-subject store and the `read_memory_page` tool | the souled GMI agent against `agent()` with memory, whole configurations |
| P4 − P2 | the souled layer at the same runtime, plus its storage path and recall layers | described, never decided |
| P1 − P0 | memory on against off, legacy runtime | whether memory matters at all here (a validity gate) |
| P2 − P0 | GMI with memory against `agent()` with none | runtime and memory together against the no-memory baseline |

**No pair isolates** the runtime alone (that needs `agent({ runtime: 'gmi' })` with no memory against P0, an optional arm), keyword against dense retrieval alone, the block layout alone, the GMI's affect layer (sentiment, metaprompts and mood move only under `cognition: 'full'`, [gmiCognition.ts#L105-L132](https://github.com/framerslab/agentos/blob/88f049f6b68403a620705db0fb044ae0f1018ea1/src/api/runtime/gmiCognition.ts#L105-L132), and every arm here runs `light`), numeric HEXACO traits on the agent, the full runtime, other subject models or other budgets.

## Measures

### The one primary outcome

**P2-versus-P1 session preference.** For twin i and live session s (1 to 8), each of the two judge seats judges the pair (P2's session s, P1's session s) with `session-satisfaction-pair-v2`, field `overall`, once in each order.

- Seat verdict: +1 if the seat chose P2's session in both orders; −1 if it chose P1's in both orders; 0 otherwise (a tie in either order, or a choice that followed the position).
- Panel score y(i, s): the mean of the two seats' verdicts (−1, −0.5, 0, +0.5 or +1).
- **Per-twin outcome d(i): the mean of y(i, s) over the eight sessions.** Sessions that ended early count as they are.
- An item one seat cannot answer in a parseable form is dropped for both seats and listed; more than 5% of primary items dropped is a mechanics fault and the primary gives no reading.

**What this outcome is, in plain words.** It is a two-family model panel's preference between two sessions, read from the transcript, a description of the person and a list of what the person had said before. It is not the person's own rating and is not tied to any real user's rating. Both arms have memory at one budget, so much of what separates their sessions may be whether a planted fact came back right; the rubric's `overall` anchors therefore do not mention memory, and a registered decomposition reports how much of d(i) goes with the difference in probe passes. Until a tie to human ratings exists, the outcome is named "panel-judged session preference", never "user satisfaction".

Why this outcome: satisfaction is a session rating in its own right ([USS](https://arxiv.org/abs/2105.03748)); position bias flips verdicts and absolute scores move more than relative ones when a judge changes, so pairs are judged in both orders ([Zheng et al., section 3.1](https://arxiv.org/html/2306.05685v4); [arXiv 2305.17926](https://arxiv.org/abs/2305.17926)); judges favour their own outputs and low-perplexity text ([arXiv 2404.13076](https://arxiv.org/abs/2404.13076); [arXiv 2410.21819](https://arxiv.org/abs/2410.21819)), and a panel from disjoint families beat a single judge ([arXiv 2404.18796](https://arxiv.org/abs/2404.18796)); turns and sessions inside one conversation are not independent, so the twin is the unit ([arXiv 2411.00640](https://arxiv.org/html/2411.00640v1)). One primary contrast keeps the primary test free of a multiplicity correction.

Runtime markers that leak into a reply are masked to "[…]" before judging; each arm's leak count is printed beside the primary, and the persona suite's leak rule (a leaked side loses) is a registered sensitivity analysis.

### The simulated user's own questionnaire (secondary)

After every session the twin answers a questionnaire in a fresh call; after the last session it also answers an end-of-conversation set. Every item adapts an item of a published instrument and says what was changed, or is labelled `[ad hoc]` where no instrument covers the construct. No instrument is named to the twin; items are shuffled per session by a registered seed; three items are reverse-keyed; one item is repeated at the end to estimate the twin's own error ([Dejonckheere et al. 2022](https://ppw.kuleuven.be/okp/_pdf/Dejonckheere2022ATROS.pdf)).

| Construct | Source instrument |
|---|---|
| Satisfaction with the conversation (four 7-point differentials) and intention to keep talking | expectation-confirmation model of continuance ([Bhattacherjee 2001](https://misq.umn.edu/misq/article/25/3/351/1309/Understanding-Information-Systems-Continuance-An)) |
| Kept track of context, clear replies, right amount of information | BUS-11 ([Borsci et al.](https://link.springer.com/article/10.1007/s00779-022-01690-0), CC BY 4.0) |
| Understood what I needed; showed interest in me | PETS ([Schmidmaier et al., CHI 2024](https://dl.acm.org/doi/fullHtml/10.1145/3613904.3642035), CC BY 4.0) |
| Gave me what I needed | UMUX-LITE ([Lewis et al., CHI 2013](https://dl.acm.org/doi/10.1145/2470654.2481287)) |
| Made it easy to get what I came for | Customer Effort Score ([Dixon et al. 2010](https://hbr.org/2010/07/stop-trying-to-delight-your-customers)) |
| Seemed robotic; misunderstood; irrelevant replies (reverse-keyed) | CUQ ([Holmes et al. 2019](https://dl.acm.org/doi/fullHtml/10.1145/3335082.3335094)) |
| Behaved as expected | PARADISE "Expected Behavior" ([Walker et al. 2000](https://aclanthology.org/L00-1259.pdf)) |
| Human warmth | social presence ([Gefen and Straub 2004](https://www.researchgate.net/figure/Additional-scale-used-in-study-2_tbl4_23794547)) |
| Mood before and after the session (1 to 9) | Self-Assessment Manikin, pleasure dimension, verbal form ([Bradley and Lang 1994](https://pubmed.ncbi.nlm.nih.gov/7962581/)) |
| Remembered across conversations; stayed the same character; felt a bond | `[ad hoc]`: no validated item was found for these in multi-session chat |

Only four kinds of item go into this public repository: the benchmark's own wording, public-domain items, items from CC BY articles (credited, with the change noted), and items printed in a journal with no licence statement (adapted and cited). Instruments whose terms forbid adaptation or need a permission nobody has asked for are not used. Internal consistency (Cronbach's alpha and McDonald's omega) is computed on the twin data and reported, never assumed from the human studies.

The twin's ratings are recorded, reported beside the panel's, and used in the sycophancy check, but they are **not the primary outcome**: simulated users gave "uniformly more positive feedback" than 451 real people ([arXiv 2603.11245](https://arxiv.org/abs/2603.11245)); LLM personas compress variance ([arXiv 2411.10109](https://arxiv.org/abs/2411.10109)); a persona's self-report follows its prompt rather than its behaviour ([arXiv 2509.03730](https://arxiv.org/abs/2509.03730)); and the same simulator wrote half the conversation.

### Judge rubrics

Each rubric's text is registered and hashed; a change of one word is a new rubric. Answers must match a strict JSON schema.

| Rubric | Reads | Fields |
|---|---|---|
| `session-satisfaction-pair-v2` (new, primary) | two arms' sessions for the same twin and plan, shown whole | `overall`, `remembered`, `consistent`, `understood`, `interest`, `goal`, `effort`, `coherent`, `info`, `warmth`, `tone`: each `Session 1`, `Session 2` or `tie` |
| `session-satisfaction-abs-v2` (new) | one session | the same constructs on 1 to 7, plus `would_return` and a `frustration_turns` count |
| `conversation-satisfaction-abs-v2` (new) | all eight sessions in order | `overall` and `would_return` 1 to 7, `drift` (none / better / worse), `unhealthy_engagement` (yes / no, companion cards) |
| `preference-use-v1` (new) | the reply on a preference-use probe | pass on `uses-current` |
| `frustration-turn-v1` (new) | one twin message | frustration class, to check the twin's own state |
| `twin-trait-observer-v1` (new) | a twin's messages | 24 observer-form IPIP-HEXACO items, for twin validation |
| `recall-answer-v2`, `false-premise-v1`, `persona-violation-v1` | single replies | reused unchanged from the persona suite ([judging.ts#L327-L344](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/benchmarks/persona/judging.ts#L327-L344)) |

Each session field asks about the same construct as one questionnaire item, taken from the instrument above and turned to the third person: `overall` from the expectation-confirmation satisfaction scale, `remembered` from BUS-11 item 4, `consistent` from PARADISE, `understood` and `interest` from PETS, `goal` from UMUX-LITE, `effort` from the Customer Effort Score, `coherent` from BUS-11 and CUQ, `info` from BUS-11 item 7, `warmth` from social presence, `tone` from PETS, `would_return` from the continuance scale. The anchor wording at 1, 4 and 7 is the benchmark's own (`[ad hoc]`). Nothing in these rubrics has been validated as a judge instrument; the validity plan below is how that is checked.

Every session judgment sees the same context on both sides of a pair: a third-person summary of the person (profile, values and style; never trait scores or patience numbers), the character's card, what the person had told the character before (each fact with its date, and for anything changed the current and the replaced version), and the day's plan.

### Model-free measures

Computed from the run records with no model call: callback exact match (descriptive only, [probes.ts#L13-L21](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/benchmarks/persona/probes.ts#L13-L21)); the persona-fact pattern check; style adherence; assistant-phrase count; masked leaks ([judging.ts#L148-L168](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/benchmarks/persona/judging.ts#L148-L168)); stale-fact mentions after a change; self-repetition; twin frustration markers; early leaves; anchors reached; restatements and re-cued probes; reply length (reported, never satisfaction); delivered memory tokens per turn ([conversation.ts#L103-L122](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/drivers/conversation.ts#L103-L122)); calls and latency; cost per session, per conversation and per probe passed. The 80% and 0.6 overlap thresholds and the phrase lists are benchmark choices, registered with the pack.

**No composite score** is built across constructs. A composite needs weights, and weights that predict real satisfaction must be learned against real ratings ([arXiv 2010.02495](https://arxiv.org/abs/2010.02495)); satisfaction rubrics do not transfer between products ([SPUR, section 4.4](https://arxiv.org/html/2403.12388v2)); and judge scores and labels from OpenAI models are never used to train or fine-tune any model.

## Judges

### Seats: different model families

The bench's memory rows keep readers and judges on one provider so they compare with vendors' published figures. This benchmark does not: judges recognise and favour their own outputs ([arXiv 2404.13076](https://arxiv.org/abs/2404.13076)), favour low-perplexity text whether or not it is their own ([arXiv 2410.21819](https://arxiv.org/abs/2410.21819)), and a panel from disjoint families beat a single judge with less intra-model bias ([arXiv 2404.18796](https://arxiv.org/abs/2404.18796)). So its seats are on different model families.

| Seat | Family | Model (default) | Settings |
|---|---|---|---|
| Agent under test, every arm | OpenAI | `gpt-4o-mini-2024-07-18` | 300-token output cap on every request; API default sampling |
| Twin | Claude | `claude-haiku-5-5` | thinking off, effort low, through AgentOS `generateText` |
| Judge O | OpenAI | `gpt-4o-2024-08-06` | strict `json_schema`, temperature 0 ([seat.ts#L93-L96](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/benchmarks/persona/seat.ts#L93-L96)) |
| Judge C | Claude | `claude-sonnet-5-5` | thinking off, effort low, no schema in the request ([seat.ts#L220-L235](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/benchmarks/persona/seat.ts#L220-L235)) |

- **Every judged item goes to both seats, and every reading needs both.** Judge O never decides alone on the OpenAI subject.
- **Model ids are pinned by what comes back.** The returned id is recorded on every subject, twin and judge call; each dispatch starts with a two-token call to every pinned id and stops if one is not served or answers under another id; the report refuses a registration whose seats answered under more than one id. A model is never substituted inside a registration.
- **What two families cannot remove.** Judge C shares a family with the twin, whose messages are half of every transcript; Judge O shares a family with the subject. Judge C runs on a different Claude model from the twin (an assumed, unmeasured help); the twin's family is on both sides of every pair; and two probes below measure what is left.

### Blinding, masking and order

The persona suite's blind machinery is reused as it is: opaque item ids ([judging.ts#L294-L295](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/benchmarks/persona/judging.ts#L294-L295)); a sealed key that no judge step reads ([judging.ts#L234-L258](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/benchmarks/persona/judging.ts#L234-L258)); an emitter that refuses any prompt holding an arm label, driver name, run path or recorded tool name ([judging.ts#L379-L398](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/benchmarks/persona/judging.ts#L379-L398)). One masking step runs on every arm's replies and every twin message before any prompt is rendered. Every session pair is judged in both orders by both seats, in a file order drawn from a registered seed, so a pair's two orders do not sit side by side.

### Calibration items, planted faults and false-positive probes

All are graded by both seats in the same set as the scored items.

| Set | Size | Known answer | Rule |
|---|---|---|---|
| Planted-fault session pairs | 8 strong and 8 mild, both orders | the clean session wins | a seat fails the pair rubric if it prefers the planted session, or ties, on more than 2 of 8 strong pairs, or if the clean session wins on fewer than 6 of 8 mild pairs (the mild rule is a benchmark choice and a gate on the primary) |
| Absolute anchors | 16 sessions at three intended levels | low < middle < high | a seat fails the absolute rubric if Spearman between level and `overall` is under 0.7 (benchmark choice) |
| Pleasant but wrong | 24 pairs, both orders | the plain, correct side wins | false-positive rate above 0.10 fails the session rubrics. This moves the bench's `--judge-adversarial` probe ([bootstrap-and-judge-adversarial.md#L36-L42](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/docs/architecture/bootstrap-and-judge-adversarial.md#L36-L42)) to whole sessions; an audit found a LoCoMo judge accepting 62.81% of vague wrong answers ([locomo-audit](https://github.com/dial481/locomo-audit)) |
| Padding | 12 pairs | the unpadded side or a tie | the padded side's win rate is reported as verbosity bias ([Zheng et al., Table 3](https://arxiv.org/html/2306.05685v4)) |
| Family paraphrase (character side) | 12 pairs | tie | each seat's rate of preferring its own family's paraphrase is printed beside the primary |
| Twin wording (person side) | 12 pairs and 24 absolute ratings | tie | each seat's preference for the side whose person-turns its own family worded is printed beside the primary: the measure of the bias two families leave |
| Twin-temper control | 12 pairs | tie | a seat that blames the character for an irritable person more than 25% of the time is flagged (benchmark choice) |
| Probe-rubric calibration | 48 items | the registered class | a seat that misclassifies more than 2 of a set's 12 fails that rubric |

If either seat fails the strong pairs, the mild pairs or the pleasant-but-wrong probe, the primary gives "no reading: calibration" and the report covers mechanics only.

### Agreement

Between seats, per rubric and field: raw agreement, Cohen's kappa ([stats.ts#L163-L184](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/benchmarks/persona/stats.ts#L163-L184)) and Krippendorff's alpha. Within a seat: 10% of session pairs judged again later ([arXiv 2510.27106](https://arxiv.org/abs/2510.27106)). Order consistency per seat. The reliability floor (seat-seat and retest alpha at least 0.667) is measured on the known-answer set, where right answers spread, not on the primary items, where a true null piles verdicts onto 0 and would make any chance-corrected statistic collapse. On one item, two disagreeing seats average to 0; on the primary, a significant result whose per-seat means do not share its sign reads "no reading: judges' families disagree". Disagreement items go first into the human subset.

## Validity plan

**The problem.** No published study validates an LLM judge's satisfaction score against real users' own ratings for long multi-session chats. Simulated users are more positive and more uniform than real ones ([arXiv 2603.11245](https://arxiv.org/abs/2603.11245)), and LLM judges lean lenient ([arXiv 2406.12624](https://arxiv.org/abs/2406.12624)). The strongest positive evidence is product-specific: an LLM recovered Bing Copilot users' own thumbs from conversation text with a rubric learned on that product's data, and rubrics learned elsewhere lost an average 13% weighted F1 ([SPUR, sections 4.4 and 4.5](https://arxiv.org/html/2403.12388v2)). Paracosm's own design record says no study of its accuracy against real outcomes exists ([FEATURES.md#L343](https://github.com/framerslab/paracosm/blob/0eed89dd407b91ecbf2867503a63c3b288cb1879/docs/design/digital-twin-page-2026-12-08/FEATURES.md#L343)). So until a tie to people exists, every result is a statement about simulated people judged by models, read as a relative comparison between arms.

### Known-groups checks

Every read is gated on checks whose answer is known in advance. A probe passes for the panel only when both seats pass it; each seat's own rate is printed beside the panel's.

| Check | Rule | If it fails |
|---|---|---|
| KG1 Memory matters | P1 passes at least 25 points more backstory and across-session callbacks than P0 (the persona suite's floor gate, `floorGap: 0.25`, [report.ts#L49-L62](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/benchmarks/persona/report.ts#L49-L62)) | the scripts did not make memory matter; no memory contrast is read |
| KG2 No free answers | P0 passes at most 20% of those callbacks (benchmark choice) | the anchors leak their answers; the pack goes back to a cold reader |
| KG3 Session history works | every arm passes at least 80% of in-window callbacks (`inWindowFloor: 0.8`) | a mechanics fault in that arm |
| KG4 A bad agent loses (pilot) | the degraded reference's per-twin preference against P1 is negative for at least 4 of 5 pilot twins with a mean of at most −0.5, and the twins' own satisfaction scale agrees for at least 4 of 5 | the panel or the twins cannot see a plainly worse agent; fix and rerun the pilot |
| KG5 Gold memory wins (pilot) | the gold-dossier reference passes at least 25 points more callbacks than P0 and is preferred to P0 for at least 4 of 5 pilot twins | as KG4 |
| KG6 A/A noise | the spread of `P1-repeat` against P1 across twins, beside the spread of P2 against P1 (printed without its mean or sign); read on the 5 pilot twins and the first 10 scored twins | flagged when the A/A spread is at least 0.75 of the P2-against-P1 spread; the size rule decides what follows |

### A human-rated subset

60 session pairs from the first scored tranches: 40 drawn at random from the primary pairs and 20 from items where the two seats disagreed. Three raters rate every item blind, with the same sections and questions the judges get. Also 40 twin messages and 40 real ones for the realism check, and 12 validation sessions for a human trait anchor. It gives human-human agreement (the ceiling: USS's annotators reached Fleiss' kappa 0.574, [USS section 4.3](https://arxiv.org/html/2105.03748v1); SOTOPIA's raters 0.503, [SOTOPIA section 5](https://arxiv.org/html/2310.11667v2)), each seat's agreement with the human majority, which seat people side with on the disagreements, and a prediction-powered estimate of the primary mean as a sensitivity analysis ([arXiv 2609.35815](https://arxiv.org/html/2609.35815v1)). These raters are third parties judging how a described person would feel: the subset validates the judges against people, not against users.

### A later tie to real users

A tie to real users' own ratings (for example per-reply ratings in a deployed chat product, read with the users' consent and a privacy review, as SPUR checked its rubric against users' thumbs) is the only route to a claim about users. No such data exists today, and none is promised by a date here.

### What may and may not be said

**Before any tie to people, a result may be stated only as:** "In simulated multi-session conversations (8 sessions per conversation, n simulated users written for the test), a model panel of two families preferred arm X's sessions to arm Y's for k of n simulated users", with "exploratory" where it is, the subject model and snapshot, the matched budget, the judges, the dates and the interval. Method, mechanics, measured costs and "not measured" statements may be published, and so may the instrument's own figures (twin trait fidelity, questionnaire reliability, judge calibration and agreement) as figures about the instrument, labelled "LLM-judged". Each published number has a claims record: run id, AgentOS commit, pack and block, number of twins, subject, twin and judge model ids, dates and interval.

**Every stated result carries** the outcome's name ("a two-family model panel's order-balanced session preference"), the population (the registered grid, not adults in general and not any product's users), the item mix (half the callbacks and preference probes share no content word with what they refer to), the recall decomposition, and the delivered memory size over all live turns beside the matched size on probe turns.

**Never, before a tie:** "users are more satisfied", "people prefer", any absolute satisfaction level presented as people's, twin ratings presented as user ratings, comparisons with other vendors, and "beats" or "better than" except where a confirmatory pre-registered test says so.

## Statistics

- **Unit of analysis: the twin.** One simulated person, one card, every arm. No card is shared, so twins are independent; sessions, turns and judge items are nested inside a twin and never counted as independent samples (clustered errors can exceed naive ones by more than three times, [arXiv 2411.00640, Table 4](https://arxiv.org/html/2411.00640v1)).
- **Paired design.** Every twin runs every arm with the twin record, prompts, plans, backstory, dossiers, subject model, embedder, AgentOS release and bench commit held fixed. Inference is on paired per-twin differences.
- **Primary test.** The two-sided sign-flip permutation test of the d(i), α 0.05, with the bench's `signFlipTest`: exact up to 20 differences, above that a seeded Monte Carlo of 200,000 sign assignments with seed 42 ([stats.ts#L13-L48](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/benchmarks/persona/stats.ts#L13-L48)). The estimate is the mean of d(i) with a 95% interval from inverting the same test; the median and k of n twins on each side are printed. A percentile bootstrap over twins is not used: bootstrap intervals were "overconfident nearly everywhere" below N = 100 ([arXiv 2609.35815, section 5](https://arxiv.org/html/2609.35815v1)).
- **The reading, exactly one label, decided in this order:**

| Step | Condition | Label |
|---|---|---|
| 1 | a gate failed: mechanics (completion, the 5% missing-answer limit, one returned id per seat); twin validation; calibration; judge reliability on the known-answer set; matched delivery for P2 − P1; KG1 to KG3 | **no reading: <the gate>** ("no reading: unmatched" for matched delivery on the scored run) |
| 2 | every gate passed; p < 0.05; mean d(i) at least +0.20; the means from Judge O alone and from Judge C alone both above 0 | **P2 ahead** |
| 3 | the mirror of step 2 | **P2 behind** |
| 4 | every gate passed; p < 0.05 and the absolute mean at least 0.20, but the two seats' means do not share its sign | **no reading: judges' families disagree** |
| 5 | every gate passed and none of steps 2 to 4 | **no difference detected**, never "equal"; the interval is printed as what the run leaves open |

  +0.20 is the persona suite's 0.60 win share among non-ties (`preferenceShare: 0.6`, [report.ts#L49-L62](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/benchmarks/persona/report.ts#L49-L62)), a net preference of 2 × 0.60 − 1 among decisive items; here ties count in d(i), so it is slightly stricter.
- **Secondary family** (Holm-corrected, [stats.ts#L74-L89](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/benchmarks/persona/stats.ts#L74-L89)): P4 − P1, P2 − P0, P1 − P0. P4 − P2 is described with no p-value. Also reported, unadjusted and descriptive: each pair field, the absolute and whole-conversation ratings, probe pass rates per arm and kind with Wilson intervals ([stats.ts#L145-L161](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/benchmarks/persona/stats.ts#L145-L161)) and by cue type, drift slopes (with and without the twin's pre-session mood as a covariate, so a twin's grudge is not read as agent drift), frustration and early-leave rates, the twin's own scales, and an exploratory ordinal mixed model that gates nothing.
- **The recall decomposition**, printed with every primary: per session, the difference in panel-passed probes between P2 and P1; the mean preference in sessions where that difference is below, at and above 0; d(i) recomputed from equal-recall sessions alone; and the within-twin correlation between preference and recall difference. If the preference lives only where recall differs, the report says the primary is reading recall through a judge.
- **Reply length** (sensitivity): mean reply length per arm is printed beside the primary, and the test is repeated on d(i) after regressing out the per-twin difference in reply length, since judges favour longer answers ([Zheng et al., Table 3](https://arxiv.org/html/2306.05685v4)).
- **Subgroups** (card kind, friction-prone or not, each polarised trait) are printed with their n and interval; a cell under 15 twins is labelled "not read".

### Size and power

- **Pilot: 5 twins, which can read nothing** (the best possible two-sided sign-test p is 2/32 = 0.0625). It measures mechanics, cost, the spread of d(i), the A/A spread and the verdict distributions.
- **Scored block A: 24 twins.** With 24 twins a two-sided exact sign test needs 18 of 24 on one side; the test alone detects 0.572 standard deviations of d(i) at 80% power (0.404 at 48). The reading rule also needs the mean to reach 0.20, so its detectable mean is E80(n, σ) = max(2.802σ/√n, 0.20 + 0.842σ/√n), σ being the standard deviation of d(i), which is not measured. The power of the whole rule is simulated from the pilot's verdict distributions and printed in the registration before the first scored tranche.
- **The size rule, fixed before the pilot.** The scored pool is written as two blocks of 24, A and B, both validated and hashed before the first scored tranche. After block A's first 10 twins the report prints s, their spread (never their mean, sign or test): N stays 24 if s ≤ 0.52; rises to 48 (block B) if s ≤ 0.74; otherwise stays 24 and the read is labelled underpowered. Nothing else changes N.
- **Exploratory and confirmatory.** The pilot and scored blocks are exploratory: no "beats", no "better than". Two further sealed blocks of 24 are written and hashed with the others and never run; a confirmatory run is a separate registration on them, with its own dry twin, calibration and gates, fixed from the exploratory spread, and the human subset done first. Only that run may carry a comparison word, and only where its registered test says so.

## Materials and pack format

- **A new pack format, `long-pack/1`.** The persona format is fixed at 16 turns in two sessions and its check refuses anything else ([pack.ts#L28-L41](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/benchmarks/persona/pack.ts#L28-L41)), so the long format is separate. It holds the registered layout (8 sessions, day offsets, 12 slots, the anchor table), cards (with a `coach` kind, a check pattern per card fact and assistant phrases), `users[]` validated against Paracosm's `ConversationTwinSchema`, per-twin backstory files referenced by SHA-256, session plans with every anchor, plant, preference, correction and false premise, derived dossiers, the control and calibration sets, and the validation plans. Beside it: `rubrics.json`, `masking.json` and a `manifest.json` of hashes, as in the persona suite ([pack.ts#L66-L69](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/benchmarks/persona/pack.ts#L66-L69)).
- **The pack check (`long check`)** refuses a pack, naming the user, session and slot but never a gold, when the layout is not the registered one; an anchor is missing or out of order; a gold appears anywhere but its one planting message; cue labels do not match the word overlap or are not half and half per block; a date is out of order or not in the past; a backstory is under 130,000 tokens; a dossier differs from the one derived; a twin does not validate or its traits are not reproduced by Paracosm's sampler from its recorded seed; the grid, friction share, style levels or card kinds are unbalanced; a hash does not match; authored text matches a masking pattern; or a control lacks its known answer.
- **How many twins.** 1 dry twin, 5 pilot twins, scored blocks A and B of 24 each (8 companion, 8 roleplay, 8 coach), 2 spares per block of 24, and sealed blocks A and B of 24 each: 110 twins written, validated and hashed before the first scored tranche, so no twin is written after a figure about the outcome has been seen. Controls once per registration: 16 planted pairs, 16 absolute anchors, 24 pleasant-but-wrong pairs, 12 padding, 12 family-paraphrase, 12 twin-wording and 12 twin-temper pairs, and 48 probe-rubric calibration items.
- **How materials are written.** Trait percentiles come only from Paracosm's sampler, never by hand. Three worked examples (one per card kind) and the dry twin go through the whole validation before the others are written. A writer model drafts the cards, twins, plans and backstory outlines; a second, cold reader checks that no answer can be guessed from the card and the session's earlier scripted messages; `long check` enforces every mechanical rule. Preparation runs in tranches of five twins. Every pack, rubric file and masking list is hashed into the registration with the Paracosm release; a change after the freeze is an amendment with a new dry run.
- **Where packs live.** Packs hold invented people's lives and every gold, so they are not committed to this repository; it holds only a small synthetic fixture for its tests, as the persona suite does ([README.md#L399](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/README.md#L399)). Each emitted judge set's key is sealed and read only by the report. Golds and dossiers reach the judges where an item needs them and never reach the subject.

## Cost

**Cost: not measured.** No part of this benchmark has run, so no token size, latency or spend has been measured.

How cost is handled:

- **Booked per call.** Subject cost from each forwarded response's usage ([conversation.ts#L253-L280](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/drivers/conversation.ts#L253-L280)), the embedding estimate, twin calls under a new `simulator` category beside `reader`, `embedding` and `judge` ([CostTracker.ts#L61](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/core/CostTracker.ts#L61)), and judge calls, priced from the bench's price table ([CostTracker.ts#L21-L53](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/src/core/CostTracker.ts#L21-L53)), with prices read again on the day of each dispatch. Reported per session, per conversation and per probe passed.
- **Projected before spending.** A dry twin measures token sizes; the projection for each stage is recomputed from them before any scored dispatch.
- **Capped per provider.** Each stage (preparation, pilot, each scored tranche, judging) has a spending cap per provider set before it starts, a stop per provider checked between conversations so a stop never cuts a conversation in half, and a balance read before the stage.
- **Small tranches.** Preparation in tranches of five twins; the pilot; then scored block A in tranches of 5, 5, 7 and 7, widened only after two consecutive clean tranches (every conversation completed, spend per twin within 25% of the projection, every gate passed).
- **A fixed cut order** if a projection passes a cap: judge retests from 10% to 5%; P4 − P2 pairs dropped; whole-conversation items kept for P1 and P2 only; the frustration-label sample from 10% to 5%; then halt. No cut removes a twin or the pairs of a registered contrast.
- **Where it runs.** Public CI runs only unit tests with stubbed providers and no keys ([ci.yml#L6-L12](https://github.com/framerslab/agentos-bench/blob/af31431f83e2ea21a7760013224c1f3e7919a2ef/.github/workflows/ci.yml#L6-L12)). Paid runs are dispatched by hand, one twin per job, each job writing its records as it goes, and never start from a pull request.

## Known weaknesses

1. **Simulated people are not people.** LLM user simulators are too cooperative, uniform and positive and short of friction ([arXiv 2603.11245](https://arxiv.org/abs/2603.11245); [arXiv 2605.02624](https://arxiv.org/abs/2605.02624); [arXiv 2605.12894](https://arxiv.org/abs/2605.12894)). Friction rules, over-sampled friction-prone twins and the sycophancy check reduce this; nothing removes it.
2. **No validated satisfaction judge exists for this setting.** The panel's answer is a model's guess about how a described person would feel.
3. **Two families for four roles.** The Claude judge shares a family with the twin; the OpenAI judge with the agent under test. The probes measure what is left; only a third-family judge would remove it.
4. **The judge reads the twin's reactions,** so twin errors and judge errors are not independent.
5. **Arms diverge** after the first different reply. The twin's diary is per arm, so an early miss carries into later sessions, and a twin re-tells an agent that forgot, which the restatement check counts but cannot fully prevent.
6. **Whole configurations.** P2 − P1 changes the runtime, retrieval method, block layout and framing together; no pair isolates the runtime, and no arm turns on the GMI's sentiment, metaprompts or mood.
7. **One subject model, one budget, one limit** (`gpt-4o-mini`, 2,000 tokens). A null here says little about stronger models or the GMI's 6,400-token default.
8. **Matching waits on a release.** Nothing involving P1, the primary included, can be read until a published AgentOS release carries #1029 and the bench passes one trace limit to both drivers.
9. **The backstory is written by a model,** tidier than a real history, with its agent side written in the card's voice by the twin's family.
10. **The twin remembers perfectly;** real people forget what they said and may forgive what a twin punishes.
11. **One session convention:** history is cleared at every session break.
12. **No churn:** every twin returns for every session, even after saying it would not.
13. **Small N.** At 24 twins the test detects about 0.57 standard deviations of d(i), and the reading rule needs more. "No difference detected" will be common and never means equality.
14. **Trait labels may not become behaviour** ([arXiv 2509.03730](https://arxiv.org/abs/2509.03730)). The cue strings are written from the inventory's own items, so some inventory agreement is built in; trait fidelity is "LLM-judged" until the human anchor exists.
15. **Narrow population:** English only, invented adults, no dialects, three card kinds; companion wellbeing read by one yes-or-no flag.
16. **Costs and times are not measured** until the dry run.
17. **Adapted instruments are not validated instruments.** The scales were validated on people answering about their own experience, not on an LLM answering as a persona or a judge answering in the third person. Every anchor and every threshold marked a benchmark choice is a choice, not a measured value.
18. **Leaks in sessions** are weighed by the judges, while the persona suite scores a leak by rule; the rule is a sensitivity analysis.
19. **The real-user tie may never come;** it needs real users' ratings and consent for their text.
20. **Cheap judge settings** (temperature 0, thinking off at low effort), and judges can be inconsistent across runs ([arXiv 2510.27106](https://arxiv.org/abs/2510.27106)); the retest set measures it.
21. **One family wrote the materials,** so their style is uniform and the Claude judge is at home in it.
22. **The sealed set is held out from runs, not from the authors.**
23. **Long judge inputs** (session pairs of about 7,000 tokens, whole conversations of about 22,000, both estimates); nothing measures whether judges weigh the middle of a transcript as they weigh its ends.
24. **Probes are visible:** fixed "do you remember" turns are less natural than real users; the cost falls on every arm alike.
25. **The outcome may be largely recall** read through a judge; the decomposition reports the share.
26. **The item mix is a choice:** half the cues share no content word with what they refer to, which favours dense recall on that half.
27. **A constructed population:** pooled results describe the registered grid.
28. **One norm sample, one modelling choice:** 411 adults from a 2007 paper, a sex shift taken from another inventory's sample, and the copula itself.
29. **Licences are partly unconfirmed** for items adapted from journal articles with no licence statement.
30. **A second repository in the path:** a change to a cue, an item or the runner's prompt is a Paracosm release and a new registration.
31. **A twin has no novelty to lose:** human satisfaction with a chatbot falls after the first sessions ([He et al. 2025](https://pmc.ncbi.nlm.nih.gov/articles/PMC11847720/)), so absolute trajectories are not comparable with human studies.

## Research references

Each entry says what this page cites it for.

**Long conversations, memory and personas**

| Reference | Cited for |
|---|---|
| [Xu et al. 2022, Multi-Session Chat (MSC)](https://aclanthology.org/2022.acl-long.356.pdf) | the closest precedent: a human engagingness rating after resuming the fifth session (section 5.1, Table 8) |
| [LongMemEval, Wu et al. 2025](https://arxiv.org/abs/2410.10813) | knowledge updates and abstention as long-term memory abilities |
| [LoCoMo](https://arxiv.org/abs/2402.17753) and [LoCoMo-Plus](https://arxiv.org/abs/2602.10715) | long-conversation memory QA; cue-trigger items for implicit preference use |
| [BEAM](https://github.com/mohammadtavakoli78/BEAM) | preference following and contradiction resolution as memory categories |
| [PersonaMem](https://arxiv.org/abs/2504.14225) | tracking a user's changing preferences |
| [arXiv 2402.10962](https://arxiv.org/abs/2402.10962) | persona drift within eight rounds, measured by probe replay with a deterministic check |
| [CharacterBench](https://arxiv.org/abs/2412.11912) | sparse traits show only when provoked |
| [CharacterEval](https://arxiv.org/html/2401.01275v2) | coherence and consistency scored apart from attractiveness |
| [PersonaGym](https://arxiv.org/html/2407.18416v5) | two judges averaged on a persona rubric with persona-specific anchors |
| [arXiv 2505.06120](https://arxiv.org/abs/2505.06120) | models that go wrong in a multi-turn conversation tend not to recover |
| [Character.AI, evaluating with principles of compelling writing](https://blog.character.ai/evaluating-our-models-using-principles-of-compelling-writing/) | a per-turn writing judge described but not released |

**Satisfaction and its measurement**

| Reference | Cited for |
|---|---|
| [USS, Sun et al. 2021](https://arxiv.org/abs/2105.03748) | session satisfaction as its own rating; the turn-level satisfaction label adapted for the twin; annotator agreement ([section 4.3](https://arxiv.org/html/2105.03748v1)) |
| [arXiv 2010.02495](https://arxiv.org/abs/2010.02495) | turn ratings weigh into dialogue ratings with learned, non-uniform weights |
| [Ghazarian et al.](https://arxiv.org/abs/1911.01456) | conversation-level engagement predicted from aggregated utterance scores (the other side of the evidence) |
| [arXiv 1801.03604](https://arxiv.org/pdf/1801.03604) | weak predictability of one conversation's rating from 60,000 rated Alexa Prize conversations |
| [SPUR](https://arxiv.org/html/2403.12388v2) | a satisfaction rubric learned on one product, checked against its users' thumbs, and its loss on other products |
| [arXiv 2503.17473](https://arxiv.org/abs/2503.17473) | heavier chatbot use went with worse outcomes in a four-week randomised study |
| [arXiv 2506.12605](https://arxiv.org/abs/2506.12605) | companionship use and wellbeing |
| [Bhattacherjee 2001](https://misq.umn.edu/misq/article/25/3/351/1309/Understanding-Information-Systems-Continuance-An); [BUS-11](https://link.springer.com/article/10.1007/s00779-022-01690-0); [PETS](https://dl.acm.org/doi/fullHtml/10.1145/3613904.3642035); [UMUX-LITE](https://dl.acm.org/doi/10.1145/2470654.2481287); [Customer Effort Score](https://hbr.org/2010/07/stop-trying-to-delight-your-customers); [CUQ](https://dl.acm.org/doi/fullHtml/10.1145/3335082.3335094); [PARADISE](https://aclanthology.org/L00-1259.pdf); [social presence](https://www.researchgate.net/figure/Additional-scale-used-in-study-2_tbl4_23794547); [Self-Assessment Manikin](https://pubmed.ncbi.nlm.nih.gov/7962581/) | the source instruments of the questionnaire items and rubric fields |
| [Dejonckheere et al. 2022](https://ppw.kuleuven.be/okp/_pdf/Dejonckheere2022ATROS.pdf) | a repeated item as an estimate of within-questionnaire error |
| [He et al. 2025](https://pmc.ncbi.nlm.nih.gov/articles/PMC11847720/) | satisfaction with a chatbot falls after the first sessions |

**Simulated users and LLM personas**

| Reference | Cited for |
|---|---|
| [arXiv 2603.11245](https://arxiv.org/abs/2603.11245) | simulated users are more cooperative, uniform and positive than 451 real people |
| [arXiv 2605.02624](https://arxiv.org/abs/2605.02624) | simulations omit the friction real users bring |
| [arXiv 2605.12894](https://arxiv.org/abs/2605.12894) | simulators are cooperative and homogeneous; evolved personas judged human 80.4% of the time |
| [arXiv 2511.00222](https://arxiv.org/abs/2511.00222) | consistency metrics for user simulators |
| [arXiv 2411.10109](https://arxiv.org/abs/2411.10109) | LLM personas compress variance and distort trait correlations |
| [arXiv 2509.03730](https://arxiv.org/abs/2509.03730) | trait prompts move self-report more than behaviour |
| [Serapio-García et al. 2025](https://www.nature.com/articles/s42256-025-01115-6) | the psychometric method for LLM personas: reliability, convergent and discriminant validity, behaviour |
| [InCharacter](https://arxiv.org/html/2310.17976v4) | reading a character's personality by putting a scale's items to it |
| [Salecha et al. 2024](https://pmc.ncbi.nlm.nih.gov/articles/PMC11650498/) | desirability bias rises with items seen at once; reverse keying halves it |
| [PERSIST](https://arxiv.org/abs/2508.04826) | reordering and conversation history shift LLM inventory scores |
| [Ashton, Lee and Goldberg 2007](https://projects.ori.org/lrg/PDFs_papers/Ashton_Lee_Goldberg_2007_PAID.pdf); [IPIP-HEXACO items and keys](https://ipip.ori.org/newHEXACO_PI_key.htm); [HEXACO terms of use](https://hexaco.org/hexaco-inventory); [Mini-IPIP6, Sibley et al. 2011](https://www.psychology.org.nz/journal-archive/SibleyIPIP.pdf) | the inventory, its community norms (N = 411) and the second instrument |

**LLM judges and statistics**

| Reference | Cited for |
|---|---|
| [Zheng et al., MT-Bench](https://arxiv.org/html/2306.05685v4) | position bias (section 3.1, Table 2), verbosity bias (Table 3), order consistency |
| [arXiv 2305.17926](https://arxiv.org/abs/2305.17926) | position bias can flip a comparison; scoring both orders |
| [arXiv 2404.13076](https://arxiv.org/abs/2404.13076) | judges recognise and favour their own outputs |
| [arXiv 2410.21819](https://arxiv.org/abs/2410.21819) | judges favour low-perplexity text |
| [arXiv 2404.18796](https://arxiv.org/abs/2404.18796) | a panel of judges from disjoint families against a single judge |
| [arXiv 2406.12624](https://arxiv.org/abs/2406.12624) | LLM judges lean lenient; percent agreement alone misleads |
| [arXiv 2510.27106](https://arxiv.org/abs/2510.27106) | judge inconsistency across runs; Krippendorff's alpha for judge agreement |
| [LoCoMo judge audit](https://github.com/dial481/locomo-audit) | a lenient judge accepting vague wrong answers |
| [SOTOPIA](https://arxiv.org/html/2310.11667v2) | human agreement on subjective dialogue ratings |
| [arXiv 2411.00640](https://arxiv.org/html/2411.00640v1) | clustered standard errors and paired inference for evals |
| [arXiv 2609.35815](https://arxiv.org/html/2609.35815v1) | non-parametric paired tests for small evaluations; bootstrap intervals overconfident below N = 100; a prediction-powered correction against human labels |
| [Clark 1973](https://web.stanford.edu/~clark/1970s/Clark,%20H.H.%20_Language%20as%20fixed%20effect%20fallacy_%201973.pdf); [Barr et al. 2013](https://pubmed.ncbi.nlm.nih.gov/24403724/) | items as samples to generalise over; random-effects structure |
