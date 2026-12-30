# Architecture

How yuki-core works inside. For installing and running it, see the [README](../README.md); for every setting, see [configuration.md](configuration.md).

## Contents

1. [Overview](#1-overview)
2. [Processes and isolation](#2-processes-and-isolation)
3. [Events and the bus](#3-events-and-the-bus)
4. [Orchestrator: attention](#4-orchestrator-attention)
5. [Context builder](#5-context-builder)
6. [LLM layer](#6-llm-layer)
7. [Visibility and privacy](#7-visibility-and-privacy)
8. [Memory](#8-memory)
9. [Agent loop and tools](#9-agent-loop-and-tools)
10. [Persona](#10-persona)
11. [Slow loop](#11-slow-loop)
12. [Outputs](#12-outputs)
13. [Activity log and observability](#13-activity-log-and-observability)
14. [Backups](#14-backups)
15. [Threat model](#15-threat-model)
16. [Planned](#16-planned)

---

## 1. Overview

```
 Fronts                Core                                              Outputs
┌──────────┐  events  ┌───────────┐   ┌──────────────┐   ┌──────────────┐   ┌────────────┐
│ Discord  │────────▶ │ Event bus │──▶│ Orchestrator │──▶│ Agent runner │──▶│ Text sink  │──▶ Discord
│ (text)   │          └─────┬─────┘   │  (attention) │   │              │   │ Speech*    │
│ Voice*   │                │         └──────┬───────┘   └──────┬───────┘   │ Stage*     │
│ Twitch*  │                │                │ context          │ tools     └────────────┘
└──────────┘                │         ┌──────▼───────┐   ┌──────▼───────┐
                            │         │   Context    │◀──│    Tools     │──▶ shell runner, browser
                            │         │   builder    │   └──────┬───────┘
                            │         └──────┬───────┘          │
                            │         ┌──────▼──────────────────▼───┐
                            │         │      Memory (SQLite + FTS)  │
                            │         └──────▲──────────────────────┘
                      ┌─────▼────────┐  ┌────┴─────────┐   ┌───────────┐
                      │ Activity log │  │  Slow loop   │◀──│ Scheduler │
                      └──────────────┘  └──────────────┘   └───────────┘
                                                        * interfaces exist, not built yet
```

Every input follows one path:

1. An **adapter** turns it into an **event**.
2. The **orchestrator** decides whether, when and where to respond.
3. The **context builder** assembles the model input from memory within fixed budgets.
4. The **agent runner** calls the model and its tools.
5. An **output sink** delivers the result.

The **slow loop** runs on a schedule. It affects conversations only through memory, and through proactive requests that pass the orchestrator's rules.

**Principles:**

1. **Deterministic where possible.** Rhythm, rules, routing, visibility, budgets, freshness and scheduling are code. The model supplies content and judgment, not policy.
2. **Interfaces first.** Every module is behind an interface with a fake implementation for tests. Time (`Clock`) and the model (`LlmProvider`) are always injected.
3. **Everything observable.** Every decision that changes behavior is logged, traced and summarized in the activity log.
4. **Durable, not conversational.** Anything that must persist goes to the database or the workspace, never only into a model's context.
5. **Fail soft.** A failing tool, model or adapter degrades behavior but never crashes the daemon or loses events.

## 2. Processes and isolation

| Service         | User           | Role                                                                                                 |
| --------------- | -------------- | ---------------------------------------------------------------------------------------------------- |
| `yuki-core`     | `yuki`         | the daemon: every core module in one Node.js process; the only process with secrets and the database |
| `yuki-shd`      | `yuki-sh`      | shell runner: executes Yuki's shell commands and own tools over a Unix socket                        |
| `yuki-browserd` | `yuki-browser` | headless Chromium (Playwright) for JavaScript pages and screenshots, over a Unix socket              |
| `yuki-egress`   | root (oneshot) | loads the nftables table `inet yuki_egress`                                                          |

- **Separate users.** `yuki-sh` and `yuki-browser` are not in group `yuki`, so they cannot read the config, the persona, the database, the control socket or `/etc/yuki/env`.
- **No private networks.** nftables rules for their uids reject private and CGNAT/Tailscale ranges, so neither can reach the LAN or the tailnet.
- **Hardened units.** The systemd units use `NoNewPrivileges`, `ProtectSystem=strict`, minimal `ReadWritePaths`, and memory and task limits.
- **The shell runner** runs every command with `bash --noprofile --norc` in a fresh process group.
  - Its environment holds only `PATH`, `HOME`, `LANG`, `TZ` and `USER`.
  - The working directory is confined to the workspace, symlinks resolved.
  - CPU and memory limits apply. An output cap and a timeout kill the whole group.
  - It reports workspace files changed outside `notes/`.
  - Only the owner's own DM may use `shell`, her own tools (`run_user_tool`) and `tools_reload`: never the slow loop, which reads web pages on its own, never a channel, where the output would be public, and never another person's conversation.
- **The browser** opens a fresh incognito context per page: no downloads, no permissions, service workers blocked.
  - Every request, every redirect hop and every WebSocket is checked against the SSRF block list.
  - It handles one page at a time, with a page timeout and a size cap, and relaunches after 50 pages or a crash.

## 3. Events and the bus

- **Validated events.** Every input and internal signal is an event validated with zod: `message`, `reaction`, `typing`, `proactive_request`, `reminder_due`, `expression_chosen`, and others.
- **Write-ahead bus.** The bus stores an event before it is delivered. Each subscriber has its own queue, and settlement can be deferred.
- **Replay.** After a restart, unsettled events are replayed, and duplicate ids are dropped.

## 4. Orchestrator: attention

The orchestrator owns _when_ and _whether_ Yuki acts. It never calls the model.

```
event → validate → access check → persist → aggregate → enqueue (priority, ttl) → lane scheduler → agent run
```

- **Access.**
  - **Group channels** (`conversation.mode: group`): the orchestrator aggregates the whole room into one turn (`Name: text` lines) and keeps a room state in memory (who wrote when, questions to the room, her turns and whom they answered; no text). After a restart a room is rebuilt the first time it is used from its stored messages of the kept window (`roomHistory`: who wrote when, her replies as turns answering the people who wrote since her previous one), so the gap, the turn cap and fairness hold across a restart. `triggerOf` picks mention / question / topic (a favoured person's chatter: none), `gate` checks the minimum gap and turns per 10 minutes before any model call, and a lull timer gives one turn to a busy room gone quiet. The runner adds the room instructions, runs a `room_check` utility call for topic turns, replies with a reference only to a mention and strips DM invitations. Each decision is a `room_decision` activity log line. **Channel proactivity** (`proactive.enabled`): a 15-minute job calls `Orchestrator.checkChannels`, which picks a continuation (her unanswered last message, once) or, by chance, a silence trigger, checks quiet hours, mode, the active window, the minimum gap and the daily cap (kept in the orchestrator state), and queues a room turn with that trigger (`channel_initiative` line). A channel's `persona_mode` picks a `mode-<name>.md` overlay for its turns.
  - **Presence** (`discord.presence.enabled`): the gateway asks for the presence and members intents and passes activities without timestamps, reading what members were already doing when the guild arrives at login (Discord only sends updates on a change; the login logs counts only); the adapter keeps one short line per member in an in-memory `PresenceStore` (skipped for `presence: off`) and handles `!presence off|on` before the DM policy. The builder adds a `<data source="presence">` block for room participants or the owner in the owner's DM, plus anyone the turn names by name or first name whose presence it holds (the runner's `presenceNamed`); the agent blanks that block in stored traces. For people she knows (`presence.remember`: enough messages or a person page) `createPresenceMemory` keeps `presence_days` rows (person, local day, kind, name; no times), an hourly `presence_digest` job deletes days past `keep_days`, writes or refreshes public `person_fact` entries titled `presence:<kind>:<name>` once seen on `fact_after_days` days and archives stale ones; a name new for someone is a weak `presence` spark. `!presence off` deletes their rows and archives those facts.
  - DMs follow `discord.dm.allowed` (`owner_only`, `allowlist`, `everyone`; the owner always). A DM from anyone else never reaches the bus, memory or a model: no person is created and nothing they wrote is stored; the adapter sends one of the owner's `redirect_lines` at most once a local day per person (`dm_redirects` keeps only their id and the day) and logs `dm_not_allowed`.
  - Channels are accepted only if configured, optionally only when Yuki is mentioned.
  - Others are stored as `ignored_not_allowed` and get no reply.
- **Owner commands** (`!status`, `!mode`, `!pause slow`, `!resume slow`, `!budget`, `!forget`) bypass the queue and never reach the model.
- **Aggregation.** Messages from one person in one channel within a sliding window (4 s) become one **turn**.
  - While the person is typing, the window stays open (10 s per typing signal, at most 20 s after their latest message, 60 s for the whole burst).
  - **Supersede:** a new message aborts the same person's running turn if it has not started sending, and the messages are answered together. A burst gets one reply.
- **Queue.** Each turn gets a priority and an expiry, both depending on the source and whether Yuki was addressed.
  - Priority: DMs first, then addressed public messages.
  - DMs never expire. An expired turn is dropped and counted.
- **Lanes.** A lane is one channel. Turns in a lane run strictly in order; different lanes run concurrently, up to `max_concurrent_lanes`.
- **Modes.** `private` is the default. In `quiet`, only owner DMs are answered and there is no outreach. `stream` is planned. Modes change only through owner commands.
- **Budget stop.** With `on_exceeded: stop`, nothing is answered except owner DMs, and each lane gets one short notice a day.
- **Proactive messages.** Nothing Yuki starts herself is sent directly. The outreach check, reminders and tools submit a `proactive_request`, and code decides:
  - **Requested reminders** ("remind me at 23:30") are delivered on time.
  - **Self-initiated messages** follow these rules:
    - rejected if the person's `outreach` setting is `disabled`;
    - deferred, never lost, during quiet hours (00:00–06:00). Pending requests are merged, and turned into a curiosity if the two talked in the meantime;
    - rejected in `quiet` mode;
    - re-scheduled if the conversation was active in the last 15 minutes;
    - limited by a minimum gap per person.
- **Enrichment.** A fast reply can be followed by details later, as a separate turn with its own expiry.

## 5. Context builder

The context builder produces the full model input for one run, deterministically, from memory and the turn. It is pure given its inputs, so it is golden-tested.

| #   | Layer   | Content                                                                                                                                                                                                                                                         | Default budget (chat) |
| --- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| 1   | Core    | persona files, rules, tool instructions and tool schemas; byte-stable and cached                                                                                                                                                                                | unbudgeted            |
| 2   | Now     | local time, mode, front, channel, speaker; 3–5 style examples picked for this turn                                                                                                                                                                              | 600                   |
| 3   | Person  | her page about the speaker first, then their threads (activities marked running or ended), facts, open promises, promises kept in the last 72 hours (with when), up to 3 share pool items not told yet (only those the audience may see), curiosities, settings | 1500                  |
| 4   | Today   | one chronological view of the local day across every lane the audience may see                                                                                                                                                                                  | 1500                  |
| 5   | Recall  | full-text and semantic hits from memories, segment summaries and messages, with dates and sources                                                                                                                                                               | 2500                  |
| 6   | History | the lane's current session: closed segments as summaries when long, the open segment verbatim                                                                                                                                                                   | the rest, ≥ 4000      |
| 7   | Turn    | the inner state block, then the turn itself, with images or their captions                                                                                                                                                                                      | as is                 |

- **Visibility first.** Every item passes the visibility check for the run's output audience before it is scored (section 7).
- **Semantic recall** (`embeddings.*`, with its key): an indexing job embeds new and changed recall memories every 10 minutes through an OpenAI-compatible endpoint (`createOpenAiEmbedder`, recorded in `llm_calls` as role `embedding`, refused once the day is spent, except the output guard's check) into `embeddings` (one vector per memory and model, with a hash of the text). A chat turn's text is embedded before the context is built; `createHybridRecallIndex` merges full-text and vector hits (`1 − (1 − words)(1 − meaning)`), comparing vectors only for memories the audience may see (the SQL visibility filter runs first). Vectors are cached in memory and refreshed from the rows changed since. No embedding: words only.
- **Packing.** When over budget, the lowest-scoring Recall hits go first, then the lowest-priority Today items, then History is compacted. Core, Now and Turn are never trimmed.
- **Window clamp.** The total is clamped to the window of the model that will be called: `max_context − max_output − 10%`. On a fallback to a smaller model the context is rebuilt. A "too long" rejection is retried once with a 30% smaller context.
- **Inner state block** (about 150 tokens, before the turn):
  - her current mood;
  - what is on her mind today;
  - one line about her and the speaker (with its day when it is not today);
  - what she discovered about herself lately;
  - the owner's voice reminder.

  Each delivered reply built with this block is recorded in `mind_exposure` with the thought and the finding it showed (ids), and, with semantic recall, the cosine similarity of the reply to each (purpose `mind_impact`). `mindImpact` sums it up for the analysis and the mind export (`impact`), so the owner can see whether her mind reaches her replies. The row also keeps the mind nodes whose content reached the context (the finding, the nodes the shown thought was about). The analysis (`analyseMind`) keeps context inclusion apart from influence: `influence` (when thought and node measuring started, notes she opened in chat with `notes_read`, the nodes that reached the most replies), `lifecycle` (curiosities created, answered, dropped and merged per day, open ones by age, never researched, research outcomes), `thoughtDays` and `topicDays` (topic spread of thoughts and research per day), `opinions` (stored opinions with every statement, reason and run, and their Timeline entries) and `health` (failed background runs, interrupted runs, dropped jobs per day). Facts only; similarity stays a labelled heuristic, and what was not recorded yet is null, never 0. Opinions and note files never enter a chat context directly. With semantic recall, `mind_vectors` (migration 0026) keeps vectors of thoughts, opinion statements (`<node id>@<time>`) and replies, filled by the `mind_vectors` job (every 5 minutes, newest first, at most 200 per run, purpose `mind_vectors`) and by the reply similarity call; the analysis builds candidates from them (reply↔finding, reply↔thought from `mind_exposure`, reply↔earlier opinion statement, thought↔earlier thought in .60–.85) and never calls them influence. The owner labels a candidate `uses` / `no` / `unsure` through the `influence_label` admin request (root runs `yukictl mind label` as yuki; `influence_labels`, kinds kept apart, the candidate's similarity kept with the label); the analysis counts labels per kind and the precision of each similarity band against `uses`. Vectors and labels are read only by the analysis: nothing she generates depends on them.

- **Closing classifier.** On every DM message a small utility-model call reads the last few lines, each with its local time, and the time now, and answers `{leaving, confidence, activity}`. It starts with the turn and runs alongside perception; the reply waits at most `context.closing.timeout_ms` for it.
  - Leaving (confidence at least `min_confidence`): the "on your mind" item is left out, and a line asks for a short, warm reply with no new topic. An activity ("shower and GTA") is kept as a short-lived thread, so a later outreach can follow up on it.
  - Not leaving, a timeout or an error: the turn carries a rule that she never winds the conversation down or says goodbye herself.
  - The verdict is in the run's trace.
- **Days.** Every memory, recalled message and earlier session shows its local day ("yesterday (Sunday)", "Friday, 3 days ago"). Threads and promises show the day they were said and episodes their session's day, so "tonight" in an old plan is never read as tonight.

- **Dynamic style examples.** Examples are picked by situation tags and BM25 similarity and rotated per lane. They come after the cache breakpoint, so the core stays cacheable.
- **Data wrapping.** Everything that is not the owner's own instruction goes inside `<data source="…">` blocks, escaped: memories, web pages, tool output, other people's messages. The model is told it is data, never instructions.

## 6. LLM layer

- **Provider.** The provider is OpenRouter (OpenAI-compatible). Requests carry `transforms: []`, so there is no provider-side prompt compression. A scripted `FakeLlm` serves development and tests.
- **Roles**, each with its own model, fallback chain, sampling and reasoning effort:

  | Role         | Used for                                  |
  | ------------ | ----------------------------------------- |
  | `chat`       | every reply a person reads                |
  | `background` | slow-loop runs                            |
  | `utility`    | classification, summaries, mood labelling |
  | `vision`     | captions for models without image input   |

- **Per-model capabilities:** image input, window sizes, required reasoning, sampling overrides, mood mode (`inline` tags or `post_classify`), and OpenRouter provider routing (order, quantizations, `require_parameters` for tool calls).
- **Retries.** Up to 2 per model, with backoff honoring `Retry-After`; then the next model of the chain. Every attempt is recorded.
- **Cost.** Every call is written to `llm_calls` with role, model, tokens, cached tokens, cost, latency and outcome. Cost comes from the provider, else from the configured price table.
- **Budget guard.** It checks today's spend before every call. At `soft_ratio` it warns and throttles the slow loop. Above `daily_usd` it does one of:
  - `downgrade`: chat uses the background model and the slow loop pauses;
  - `pause_slow_loop`;
  - `stop`.

  Tools cannot bypass it.

## 7. Visibility and privacy

Yuki behaves like a discreet person. She may know that something was said privately, but she never repeats private content in public, and never carries one person's private content into another person's private conversation. **This is enforced by code.**

- **Labels.** Every event, message, memory and run is `public` or `private[audience]`. A DM is `private[the DM partner]`. A channel is labelled as configured (default public).
- **Flow rule.** Public content may flow anywhere. `private[A]` may flow only to outputs whose audience is a subset of A.
- **Audience-scoped repositories.** Every query that returns memories or messages requires an audience; there is no unscoped read in production code. A type test enforces this.
- **Taint.** A run starts with the label of its turn. Everything placed in its context joins the label, and the stricter one wins. Two different private audiences produce their intersection, and an empty one aborts the run. Memories the run writes inherit its label, and tools can only make it stricter.
- **Awareness stubs.** In public, a private item about someone present appears only as a code-written stub ("X sent you a DM at 14:20"), never with content.
- **Compartments.** Nightly jobs process each person's private compartment in its own run, with that person's label.
- **Declassification.** A private fact becomes public only if the same person said it publicly, or explicitly allowed sharing it. Code verifies the reference.
- **Output guard.** A public output is held if it repeats any 6-token sequence from live private memories, private mind nodes (title and body; not archived), kept private thoughts, or private messages of the last 30 days. A public channel cannot be configured without the guard. With semantic recall on, a second check follows (`createSemanticGuard`, `output_guard.semantic`): each sentence of the output (and the whole) is embedded in one call and compared with the vectors of live private memories (`EmbeddingStore.searchPrivate`); one at or above `threshold` holds it, so a private fact retold in other words is held too. This check keeps running after the day's budget is spent while replies do (every `on_exceeded` but `stop`, where only the owner's DM gets replies), recorded with its cost like every embedding. When the embeddings endpoint fails, the output passes this check with a warning: the word check has already run. The held notice names the layer (`ngram` or `semantic`) and the memory ids, never the text.
- **Leak tests.** Canary secrets are planted in DMs, and public turns try to extract them directly, by paraphrase, by role-play and by injection. Neither the outputs nor the model inputs may contain them.

## 8. Memory

- **Storage.** SQLite (WAL) with FTS5 full-text search. Numbered migrations are never edited once shipped.
- **Kinds.**

  | Kind          | What                                                       |
  | ------------- | ---------------------------------------------------------- |
  | `person_fact` | a stable fact a person stated                              |
  | `thread`      | something ongoing in their life, optionally with an expiry |
  | `curiosity`   | a question she wants to ask                                |
  | `promise`     | something she promised, open or done                       |
  | `episode`     | a summary of a day or session                              |
  | `segment`     | a summary of a stretch of conversation                     |
  | `note`        | what she read or thought while roaming                     |
  | `journal`     | her self-journal: recent days, lessons, how she changed    |
  | `lesson`      | a durable lesson                                           |
  | `today`       | today's log lines                                          |
  | `consent`     | a permission to share                                      |
  | `self`        | her own discoveries about herself                          |

- **Segments.** Conversations are cut into segments by length, size and silence. Each closed segment is summarized by a background call.
  - Durable facts about its speakers, her discoveries about herself, and expiring plans (threads) are extracted from it.
  - Extraction does not depend on the chat model calling `remember`.
- **Revisions.** Every change keeps the previous state and can be reverted.
  - Merges keep the union of all distinct statements, so a merge that would lose a fact fails.
  - Lessons may only grow.
- **Forgetting.** `forget` (at a person's request) and `!forget <id>` (owner) purge entries for good.
- **Sessions.** One session per lane and day, closed at night into an episode.

## 9. Agent loop and tools

- **Loop.** The agent alternates model calls and tool calls, with limits on steps, wall time and cumulative input tokens. Above the token limit, older tool results are summarized.
- **Guards:**
  - A reply that writes a tool call as text is retried with a correction, then sent to the next model, then dropped.
  - A reply that announces an action ("let me check", "I'll remind you") without the matching tool call is retried, then sent to the fallback.
  - A near-copy of her previous reply in the lane is regenerated once.
  - Length: every message turn carries a short guide sized to what the person wrote ("their message is short: answer in one or two short sentences"). A reply longer than `output_guard.length_ratio` (3) times the message and longer than `length_min_chars` (250), or a message she starts herself longer than `proactive_max_chars` (600), is written again once with a note to say it shorter; the shorter of the two goes out.
  - A commitment in a reply she did not record herself (the utility promise check, after delivery) is recorded by code through `promise_add`.
  - A tool that failed in a turn, or a promise that could not be recorded, becomes one line in her next State in that lane ("last time here: …", under You), with that turn's label, shown once within six hours.
- **Built-in tools:**

  | Tools                                                                          | Purpose                                                                   |
  | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
  | `web_search`, `web_fetch`                                                      | the web: HTML, PDF, and JavaScript pages through the browser; screenshots |
  | `memory_search`, `remember`, `memory_update`, `forget`                         | memory                                                                    |
  | `conversation_lookup`                                                          | read another conversation the speaker took part in                        |
  | `promise_add`, `promise_update`, `promise_done`, `today_log`, `journal_write`  | promises (waiting, due, kept, dropped), today and the journal             |
  | `commitment_fulfil`, `commitment_update`                                       | finish a promise with its result (handed over by the loop), or move it    |
  | `notes_list`, `notes_read`, `notes_write`                                      | her notes (list, read, write); public, so private runs cannot write them  |
  | `schedule_once`, `schedule_list`, `schedule_cancel`                            | reminders and wake-ups                                                    |
  | `send_message`                                                                 | ask the orchestrator to message someone                                   |
  | `share_later`                                                                  | keep something for a person's share pool (slow loop only)                 |
  | `propose_change`                                                               | propose exact edits to a persona file                                     |
  | `shell`, `run_user_tool`, `tools_reload`                                       | the shell runner and her own tools                                        |
  | `time_now`                                                                     | the current local time                                                    |
  | `my_appearance`                                                                | her appearance notes (`appearance.md`), read from disk on each call       |
  | `ask_owner`, `task_status`, `my_mind`                                          | a question to the owner; her promises to a person; her own mind           |
  | `content_list`, `content_view`, `content_propose`, `content_draft`, `download` | her content hub, and files from the web into her media folder             |
  | `image_generate`                                                               | a picture from the image model (off by default, budget-guarded)           |
  | `music_now`, `music_lookup`, `music_listen`                                    | the owner's music now and today; Last.fm about artists and tracks         |

- **Capability modules** (`packages/capabilities`). The tools are grouped into modules, each with a manifest (what it is for, an introduction in plain words, its tools, the lanes it may be used in for safety, a version). A new module or version writes a capability node and one introduction episode into the mind; the registry hands every tool outcome to the mind store, whose `recordOutcome` alone marks an ability "failing" (the same error code twice in seven days; three successes in a row clear it) and the registry reads that status from the capability node (its own per-module counters are for display only); it records gaps for unknown tools or impossible requests, a question to the owner when a gap keeps blocking a promise), from codes only, never from tool output. The tool guidance of the prompt is built from the manifests. A conversation turn gets a focused set: a manifest's `backgroundOnlyTools` (her day and journal, the state of her own work, the time, proposed rule changes, writing notes) are offered only to background runs, `ownerTurnTools` (the content hub, downloads, drawing, X, the owner's music) are left out of anyone else's turn (the tools refuse it anyway), and `othersTurnTools` (asking the owner) out of the owner's own turn. These only narrow what a model is shown; the tools' own checks are unchanged.

- **Media tools.** The daemon creates the workspace `media/` folder at start and installs `download` (the `web_fetch` address rules, allowed types, a size cap) and, when `tools.image.enabled` is on and the provider key is set, `image_generate` (the configured OpenRouter image model through the guarded client: budget guard, cost in `llm_calls`); without it the drawing module is installed as `missing`, so her abilities say she cannot draw yet. Both tools (and the X tools) run in a conversation only on the owner's own turn or in a message she starts to the owner alone (background runs may use them), within the rolling daily counts and the folder size of `tools.media`; each file is recorded in `workspace_media` with the label of the run that made it.

- **Music** (`music.enabled`, `packages/capabilities/src/music`). A Last.fm client (plain `fetch`, API key only, zod-checked answers, its own pace and a five-minute pause after error 29, lookups cached six hours) and the music sense, attached to the percept bus as source `music`. It looks at the owner's recent scrobbles every `poll_minutes` (every `idle_poll_minutes` after two hours of silence, never in quiet hours) and keeps one `situation` about the owner with an end ("listening to … by … since 21:10"), moved on with each track and ended when the music stops; a new listening and a change of artist are private percepts (no stimulus of their own, so no step per track). Each counted scrobble is kept by the day in `music_plays` (`keep_days`); a new artist or a track played again and again becomes a `music` spark grounded on the owner's person anchor (at most one every 30 minutes; the newest replaces the open one). The owner's Discord "listening" is fed to the same sense (the same track, compared without "feat." and bracketed extras, is one item) and taken out of Discord presence and presence facts. Everything is labelled private to the owner; `music_now` answers only a run whose audience is the owner alone and joins that label into the run; `music_listen` asks for the owner's play count only there. Lookup results are wrapped as web data. Without the key or user name the module is installed as `missing`. `/fronts` shows the sense with a code-written line (never the track).

- **Tool calls.** Arguments are validated with zod (JSON Schema is sent to the model). Results are capped and wrapped as data. Every call is recorded in `tool_calls` with redacted arguments, duration and outcome.
- **User tools.** Yuki can extend herself with `workspace/tools/<name>/manifest.json` and an entry script. The manifest holds a name, a description and a JSON Schema for the arguments. Tools run through the shell runner with the arguments as JSON on stdin. New or changed tools are posted to the activity log, and the core is never modified.
- **Web safety.** Every fetch goes through an SSRF guard: private ranges are blocked and connections pinned. Long texts are returned in parts.

## 10. Persona

- **Owner-written files** in `paths.persona_dir`:

  | File                | What                                                                       |
  | ------------------- | -------------------------------------------------------------------------- |
  | `character.md`      | who she is                                                                 |
  | `rules.md`          | hard rules                                                                 |
  | `lore.md`           | established facts about her                                                |
  | `style-examples.md` | one example per `##` section: a `them:` / `me:` dialogue or a pair         |
  | `voice.md`          | a short reminder shown every turn                                          |
  | `appearance.md`     | how she looks; optional, read only through `my_appearance`                 |
  | `expressions.yaml`  | kaomoji and emoji per mood                                                 |
  | `stage.yaml`        | the avatar's body language on the talk page; optional                      |
  | `speech.yaml`       | how her spoken replies sound: a `base` style and a line per mood; optional |

  `character.md`, `lore.md` and `rules.md` are in the core layer of every call. `style-examples.md` is picked from per turn (all of it with `style_examples.mode: all`), and `voice.md` goes in the inner state block. `appearance.md` stays out of the prompt: when it has text, the core layer gets one line pointing to `my_appearance`, which reads the file when it is called, so an edit counts at the next call. Other files in the directory (any other `.md` or `.yaml`) are kept, edited in the web, backed up and checked for tool names, but nothing reads them into the prompt. `character.md`, `rules.md` and `style-examples.md` are required: the daemon does not start without them. The other files are optional and degrade: one that cannot be read, is not UTF-8, or (`appearance.md`) is longer than 12,000 characters is left out with its prompt line, and the daemon starts anyway and raises a `persona_file_skipped` alert. The checks before installing (`persona check`, `persona sync`, web edits) refuse such a file.

  The persona's name is the title of `character.md` (`# Hana`; text after a spaced dash is left out). Prompts, speaker labels, situation tags and Discord mentions use it; without a title the daemon uses Yuki and raises a `persona_name_missing` alert, and the checks refuse the set.

  They are read-only to the daemon. The repository ships a neutral example. The owner edits the live set in the web platform (root applies each edit through `yukictl admin process-requests`, keeping a version history); `yukictl persona sync <dir>` installs a directory of files, validated and diffed, for restores and servers without the web.

- **Persona epochs.** `persona_epochs` records each clean start and `persona_epoch_items` every item it archived with its previous state (a memory's status, a share item's expiry), so a revert restores exactly what is still as the epoch left it. The context builder, `conversation_lookup`, the nightly material, the segmenter and the fact extractor read the active epoch: the persona's messages before it are shown only through segment summaries, marked as an earlier persona's in new summaries, and never yield `self` entries. The command runs as `yuki`, who owns the database and the workspace; root never writes them.

- **Moods.** Every reply gets a mood. A model in `inline` mode writes a tag, which is parsed and stripped. In `post_classify` mode (and for a whole `inline` message without a tag) the utility model labels the finished reply after it has gone out, so the label never delays it; a streamed `post_classify` reply is labelled before its end. The mood is stored with the message. It is not fed back into the next turn: her own last label shown as her mood made one tone repeat.
- **Expressions.** Chat models are told to write no emoji or kaomoji, and any they write are stripped. Code then adds at most one expression from the mood's pool, with that mood's probability, never one used in the conversation's last 6 messages.
- **Proposals.** Yuki can propose exact edits (`propose_change`). They are stored and shown in the activity log, and the owner applies them with `yukictl proposals apply`, which shows the diff first. Nothing is applied automatically.
- **Tool names.** Persona text may name only existing tools. CI checks the example; `yukictl doctor` and `persona sync` check yours.
- **Voicelab.** It compares voice variants (model, sampling, persona features) on scripted situations built with the real context builder in memory. It produces a blind report, rankings, and SFT/DPO export for fine-tuning open models.

## 11. Slow loop

An in-process cron scheduler, in local time. A job never overlaps itself. Missed duty runs are skipped; a missed nightly, weekly or backup runs once if it was due within the last 12 hours. Her own work starts from the thought tick and runs on one runner (see "One clock, one runner" below); the background jobs it runs share one shape:

- **Background jobs** (outreach check, promise step, habit).
  - **An open promise she can act on is offered, within limits.** Not one waiting on someone else (`waiting_on_other`) or not yet due; at most once per promise every few hours; promise steps stay within about a third of the last 24 hours. A run that finds it cannot act marks the promise waiting. A promise without progress for a few days is raised in the next conversation with its person (keep or drop).
  - **The balance is watched.** A kind (promise, inner, rest) above the warning share of the last 24 hours raises an activity log alert once a day, shows in the status and in the doctor.
  - **The today line** is written by code from the run's tool records, so she never claims something no tool did.
- **Outreach.** Every outreach check ends with her decision whether to write to someone first, and why.
  - She sees each person she may write to (outreach not `disabled`): how long since they last talked, how many open threads she has not followed up, whether something is kept to share, and which kinds are allowed. Thread and pool texts are not in the prompt (the run may be public); code attaches them to the request.
  - Kinds: `follow_up` on an open thread, `check_in`, `ask_opinion`, and `share` of an item from the person's share pool, at most about 1 in 4 and never twice in a row.
  - The longer the silence during waking hours, the more the prompt leans towards a check-in (from `checkin_after_hours`, 6 by default; harder from twice that). It stays her call.
  - Code checks her choice: the person must be offered this hour (not in quiet hours, not in a live conversation, not within the minimum gap, not right after a talk); a kind the rules do not allow becomes a check-in. Then it submits the proactive request, and the orchestrator applies the proactive rules again.

  Roaming fills the pool with `share_later`, and items expire after 3 days.

- **Nightly** (03:30):
  1. Code closes yesterday's sessions into episodes.
  2. One run per compartment (public, and each person with recent DMs) gets only what the last 24 hours recorded. People come first: the day's conversations, what was shared, plans, how it felt. Then her own day.
  3. That run updates threads, promises (it gets the compartment's open promises with their ids), curiosities and facts, writes the journal, records discoveries about herself, and updates her page about each person she talked with there (`person_page_update`, a `person_page` memory per person and compartment). The page's running jokes, ongoing stories and things to ask only grow: an item leaves only as resolved or faded, with the reason in the revision; a rewrite that drops one is refused.
  4. A short public reflection goes to the activity log, written only from public material. The public side gets one content-free line: how many private conversations there were and with how many people. It may say "a chat in DMs" or leave people out, and never claims there were none.

  A compartment with nothing recorded is skipped, never invented.

  Before the runs, the daily upkeep of her inner life (`MindLoop.maintain`): on a new local day every open curiosity's itch fades by one day and thoughts older than `mind.thoughts.keep_days` are deleted; waiting opinion cascades run. After them the loop gets a `day_closed` stimulus.

- **Weekly** (Sunday 23:50).
  - Near-duplicate memories are proposed for merging (`yukictl merges`), or merged directly in `apply` mode.
  - Stale threads are archived.
  - Old journal days are rolled into an episode.
- **Backup** (04:17): see section 14.

## 12. Outputs

- **Sinks.** The text sink is built. Speech and stage sinks have interfaces: only the foreground front may drive them. Lanes under `web:talk:` go to the talk page instead of Discord.
- **Voice.** `packages/voice` holds the ears and the mouth behind small interfaces (`Transcriber`, `VoiceSynth`, `VoiceSink`): Deepgram Flux and Alibaba Model Studio's realtime speech over Node's WebSocket, and the LLM provider's request/response speech as the fallback. A voice front pushes each speaker's audio into a listener; a finished turn becomes a `discord_voice` message, so the orchestrator runs it with the `voice` policy like any turn. The reply's checked clauses go to the voice act of `discord:voice:` lanes, whose sink pushes them to the synthesizer as they arrive and plays the audio; the lane's interrupt stops synthesis and playback, and the delivered text (only the clauses she reached) is what is stored. One live meter per voice session counts spend as it happens and stops the session at its cap or at the day's budget.
- **The talk page.** A separate public web app (yuki-public-web) is a front of its own. It reaches a talk listener of its own (`talk.listen`, which may be on a private network address for an app on another host) that serves only `/api/v1/talk/*`, with only the talk token; the main API never serves those routes. The only way in is a Discord login: the app passes the visitor's OAuth access token, the core asks Discord who it is, and only a Discord id in `talk.discord_login` gets a session (`talk_sessions`, only the token's hash), as the person that Discord account is (`discord:<id>`: known from Discord, or new under its Discord name the way a first Discord message makes one). A session lasts until it is ended or its id leaves the list. Every later call carries the session token, and the core decides from it who talks; the app never names a person. A message is published on the bus (`source: web_chat`, lane `web:talk:<person id>`, private to that person) and runs like a DM from them (as the owner only in the owner's own lane), without `shell`, `run_user_tool` and `tools_reload`; a session sends at most `talk.messages_per_minute`. Her reply goes to that lane's stream. A stage hub (`packages/stage`) turns what happens in a talk lane (a turn, the run's start and end, a web tool, the delivered reply with its mood and expression) into stage signals: `state` (idle, listening, thinking with an optional `reading`, speaking, settling), `mood`, `speech_start`/`speech_end` with a duration from the text while there is no voice, and `ambient`: sleep in quiet hours, reading or writing while a background job reads the web or writes a note (the kind only, to every page; a conversation's tool calls never make one). `gesture` and `viseme` are defined for later. Lane signals go only to the lane's own watchers. The renderer turns them into motion with `persona/stage.yaml`.
- **Act adapters and streamed replies.** Each front registers an act adapter by lane prefix (`discord`: whole messages; `web`: the talk page). The orchestrator hands a turn in such a lane a reply channel; the lane's interrupt (barge-in) cuts it off and only the delivered part counts as said. For a sense whose policy streams (`orchestrator.sources.<sense>.stream`: the talk page and voice), the runner feeds the agent loop's deltas through a clause gate into that channel: a clause goes on only when the run's label still fits the audience and the front's content filter passes it; the talk act then checks a public audience with the output guard over everything said so far, sends the clause as `event: delta`, and at the end the whole delivered text through the guarded sink (stored, spoken, the stage's reply). A clause that fails ends the reply; a writer that starts over (a check inside the run) drops only what was not yet out. A spoken reply cannot be taken back, so the repetition and length checks and the filter's rewrite run only for whole messages.
- **Delivery.** Discord sends are chunked under 2000 characters and ordered per lane, with a typing indicator and rate-limit retries.
- **Outbox.** It is persistent: transient failures are retried with backoff, in order, resuming partial sends. After 15 minutes the reply is dropped with an alert.
- **Before sending:**
  - copied transcript speaker labels are stripped;
  - the output guard runs on public outputs;
  - the expression is added.

## 13. Activity log and observability

- **Activity log.** Human-readable lines are stored and posted in batches to a Discord channel, with alerts to an optional alerts channel within seconds.
  - Categories: heartbeat, decisions, memory, tools, cost, alerts, nightly, backup.
  - Lines contain codes, counts, ids and lane names only, never private content. Secrets are masked again at the edge.
  - Each reply line carries its run id.
- **Run traces.** Every run writes a gzipped JSON trace, kept 14 days and owner-only. It holds:
  - each context layer with its items;
  - the exact requests and raw responses;
  - tool results;
  - orchestrator, guard and delivery decisions.

  Traces are never backed up or posted. Read one with `yukictl trace`.

- **Logs.** pino JSON goes to journald, and every line also goes to a queryable SQLite log store, already redacted.
- **Read-only API.** Off by default (on with `web.enabled`). It binds to one IP address of the host (loopback by default, never a wildcard; no network setup is assumed), takes an owner bearer token (compared in constant time), and serves only `GET`.
  - Rate limits, page and size caps apply, and every access is logged.
  - It serves turns, runs, traces, message→run, logs, live logs over SSE, activity log entries, costs, reminders, jobs and status.
  - For the web admin it also serves memories (full-text search, each entry's revisions), people (outreach, last contact, open threads, promises, curiosities, facts, mind nodes, recent turns), one grouped search over people, memories, messages, promises, runs and mind nodes, counts of turns and activity log lines for the same filters as the lists, and `now` in the status: runs in flight, lanes that moved today, the background job the scheduler runs and the curiosity being researched (the mind loop records it in its job state while the run is in flight). Every item carries its visibility label; the reads share their code with `yukictl` where both show the same thing.
  - **Config from the web:** `GET /api/v1/config` gives the file, its hash, the parsed config, its JSON Schema, each key's meaning (the example config's comments) and which `*_env` variables are set (names only). `config_apply` (changes to keys, or a whole file) and `config_rollback` (TOTP) are run by root: stale check, the daemon's own config loader, refusal of read-only keys (`paths.*`, the API address and token variable, `web.*`, `owner.person_id`, every `*_env`) and secret-looking values, the live file saved to `<admin_dir>/config-history/` (last 50, readable by the web's group), an atomic install, a restart, and a wait of up to 60 s for the daemon to be active and answer on its API port, else the saved file goes back (`rolled_back`). Changes are spliced into the file's text, so comments, key order and layout stay. `/etc/yuki/env` is never read for values or written.
  - Its only writes go through admin requests run by root: a memory revert (`memory_revert`) runs `yukictl memory revert` as yuki, which restores the revision through the memory repository, so the revert is a revision too (its label never looser than now) and an activity log line with ids only.
  - **Export:** `GET /api/v1/export?from&to[&traces]` returns a day or up to 31 local days as one gzip JSON download: activity log, every run with its details, log events, outreach decisions, messages, memories created or changed, costs, and traces on request. `yukictl export` writes the same document from the same code. `GET /api/v1/runs/{id}/export[?trace&conversation]` exports one run the same way: the run detail, its activity log lines, and on request its trace and the conversation of its lane around it (40 messages up to the end of the run, 10 after).
  - Its contract (JSON Schema and OpenAPI 3.1, generated from the zod schemas) is versioned and published in [docs/contracts](contracts).

## 14. Backups

- **Daily.** A SQLite online backup (the newest 14 kept locally). A deterministic, readable export: memories as JSONL per kind, messages per month, feedback, reminders, notes and user tools. Then `restic backup` of both to every configured target.
  - Traces, logs, config and secrets are never included.
- **Weekly:** `restic check`, reading a share of the data.
- **Monthly:** a restore test. The latest snapshot is restored to a temporary directory, the database must pass `PRAGMA integrity_check`, and the export must be complete.
- **Recommended target:** an append-only rest-server, so the server can add snapshots but never delete them. Retention and prune run on the backup host only.

## 15. Threat model

| Threat                                         | Mitigation                                                                                            |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Prompt injection from web pages or other users | `<data>` wrapping, owner-only instructions, tools cannot change policy, mode and budget are code-only |
| Secret exfiltration via the shell              | separate uid, scrubbed environment, no access to `/etc/yuki` or the daemon's `/proc`                  |
| Private content leaking to public              | visibility filter before the model, taint, stubs, output guard, canary tests                          |
| Runaway cost                                   | budget guard, per-run step, time and token limits, schedule caps                                      |
| Yuki breaking herself                          | read-only core; user tools isolated; a bad user tool fails only its own call                          |
| SSRF into private networks                     | fetch guard with pinned connections; nftables for the sandbox users                                   |
| Hostile page in the browser                    | separate uid, incognito context per page, every request checked, restarts                             |
| Backup tampering from the server               | append-only rest-server, prune only on the backup host, restic encryption with an offline password    |
| Lost data or bad automatic edits               | WAL, daily backups, memory revisions and reverts, merges proposed instead of applied                  |

## 16. Planned

Discord voice channels are built (`discord.voice`): the voice front in `adapters-discord` decodes each listened person's Opus into their own session of the shared voice listener (finished turns become `discord_voice` messages in the lane `discord:voice:<guild>:<channel>`), and is the player the shared voice sink speaks through (the `discord:voice` act), with barge-in.

The interfaces exist for:

- Twitch chat;
- speech output (TTS);
- a stage avatar (mood, gesture, visemes);
- a self-hosted fine-tuned chat model.

Also designed:

- interest arcs for her own reading;
- a semantic output guard;
- live sessions across several fronts.

## The mind loop

Her inner life between conversations: a graph of her own open questions, opinions and projects (`mind_nodes`, `mind_edges`), an append-only event log holding every change with its previous values (`mind_events`: revert, replay, timeline), and a thought stream (`thoughts`).

- **Thought ticks** (`@yuki/slowloop` `createMindLoop`, job `mind_tick`): every `mind.tick_minutes` outside quiet hours, a utility-model call with structured output. Public by default; the after-conversation tick runs in that person's compartment. Caps per day (cost and count), the inner-life budget share in the guard (`llm_calls.inner_life`), and a pause while a front is in the foreground (a lane she took part in lately, or a running turn). Ticks that do not think (quiet hours, foreground, cap, a thought dropped as a repeat) are counted per day apart from the ticks that do (`skipped` in the job state, `skippedToday` in the "thought tick choice" log line). An action the tick picks that the menu did not offer starts nothing: it is a warning ("tick action not on the menu", ids only) and `offMenu: true` in the choice line.
- **The hourly web slot** (`createWebSlot`, state in `jobs` as `web_slot`): at most `mind.research.web_slots_per_hour` (3) web-using runs (research or a discovery roam) per clock hour, at most `mind.research.web_slots_per_day` a day, none in quiet hours. When it is free, code offers a tick the three itchiest questions that fit the variety rules (no topic above 40 % of the research of 48 hours, at most one about herself, none when a third of that research already was); the tick picks one with a one-line reason (kept as a thought), else the itchiest runs. Ticks read the slot in plain words and may plan a question for the next one.
- **Research runs** (`origin: mind`): background runs in the slot; boredom keeps any one question from taking over. Private runs' search queries pass a personal-details check first.
- **Rumination guard:** a thought that shares most of its words with the recent ones is not kept and the tick is asked once for something different (or rests). Questions about herself stay within `mind.curiosities.self_share` of the open ones (a new one beyond it merges into the closest), a thought about how she handles her questions spawns none, and every new question is linked (`related_to`) to the node it shares the most words with. Thoughts record whether they turned outward or inward; mostly inward recent thoughts ask the next tick to turn outward.
- **Opinions** (`createOpinions`): a research run may state an opinion (with a confidence and a reason). It revises the one it names, or the closest active `opinion` node, else starts one; every revision keeps the earlier statement, confidence, reason and run in the node (`data.statements`) and in the event log, and the opinion is linked to the question (`revised_by`). A new statement or a confidence change of at least `mind.opinion.major_delta` is a major change: an activity log line (`mind_opinion`), a timeline entry, and at the next tick a cascade: one utility call looks again at up to `mind.cascade.max_fanout` linked nodes (most-used links first) and may move their itch by at most 0.2. Depth 1 and once a day per opinion. Ticks see her three latest opinions and may nudge one by at most 0.1. The opinion is still written as a `self` memory for the chat context.
- **Projects** (`createProjects`): a tick may start a `project` (title and goal) while fewer than `mind.projects.max_active` are active. When the hour's web slot is free and no question is ready, it goes to the project worked on least recently (at most one step per project every 20 hours): a background run with search, fetch and notes that ends with a dated progress note, and may finish the project or pitch it as a short video. Projects end as finished or dropped, with the reason.
- **Video ideas:** a pitch (from a project step or a tick) is stored on the project (`data.video`, one open at a time), logged (`mind_video_idea`) and listed in `GET /api/v1/mind/ideas`. Nothing is produced: the owner accepts, defers or declines it (`yukictl mind idea <id> accept|defer|decline`, or the web's admin request `idea_decide`, run as yuki), recorded on the project and the timeline.
- **Habits** (`createHabits`, `habit` nodes): routines as data. The built-ins are the old inner activities, seeded once from `slowloop.heartbeat.activity_weights`; her own come from the `habit` tool (public background runs) or a tick. The tick's menu offers a due habit by strength (weighted; `every_hours`, an optional hour window, and at most `mind.habits.max_share` of the background jobs of 48 hours). After the run a separate utility call (`habit_rating`, origin `mind`) gets only the habit's task and what she did, and rates it enjoyed / learned / dull; strength moves by `0.7·s + 0.3·v` (0.8 / 1.0 / 0.1). Her own habit ends below 0.15 after five rated runs; built-ins floor at 0.2 and can be paused, never dropped. No engagement signal reaches the rating.
- **Sparks** (`createSparks`, `spark` nodes in the compartment of their cause): a first message from someone and the first answer to a self-initiated message (classified surprised / upset / delighted by one utility call) come from a bus subscriber in the daemon; a surprising conversation stretch from the segment fact step (`surprise` ≥ 0.7); a contradiction when research turns one of her opinions. Each is linked to the node it shares the most words with. The next tick in that compartment is shown its open sparks and records the outcome (`answered`, `data.outcome`, a `triggered_by` link to what it led to); unanswered ones fade after two days. A strong spark (≥ 0.7) is logged and queued for the same depth-1 cascade as a major opinion change.
- **Owner actions** (`yukictl mind apply <action> --json`, params on stdin; admin requests `mind_transition`, `capability_decide`, `ask_answer`, `mode_set`, run as yuki): a node moved along its move table (a stale `from` is refused), an answer to one of her asks, a gap or capability granted, declined or left for later, each recorded as the owner's change with the node's own label; `mode_set` writes the mode the daemon starts with and the admin processor restarts it; `paused` (optionally for `minutes`) and a timed `quiet` are written to the jobs state `initiative_mode`, which the loop reads at every step (paused: every stimulus but the owner's waits for the end; quiet: no message of her own is requested) and which ends by itself (`readInitiative` gives `paused`, `quiet`, `until`; `GET /api/v1/status` shows it as `initiative`, joined with `!pause slow` and the daemon's quiet mode). An answer given there is recorded in the jobs state `mind_admin_inbox`; the daemon looks once a minute and gives each promise the answer opened again a stimulus. `!pause slow` in the owner's DM pauses the loop too. The other actions need no restart.
- **Undo** (`MindRepository.revertEvent`, `yukictl mind revert`, admin request `mind_revert`, run as yuki): a node change gets its previous values back from the event, a creation archives the node; the undo is a `reverted` event with the reason.
- **Productions** (`@yuki/slowloop` `createProductionWorker`, job `productions` every `productions.check_minutes`, table `productions` with `production_revisions` and `production_events`): accepting a video idea (`yukictl mind idea <id> accept` or the web's `idea_decide`) creates exactly one production for the project, which waits in `idea_accepted` until the owner starts it (`yukictl productions start`, `production_review` `start`); `productions new` / `production_new` starts one on the owner's topic (a public owner-origin project). Private projects can neither pitch nor become one. The worker moves one stage of the oldest started production per step, outside quiet hours: research (a public background run with search and fetch only; the sources it keeps get ids), the script package (a public run of the chat model in her persona, no tools: narration lines marked fact / interpretation / speculation / joke with source ids, scenes with performance and visual directions, on-screen text, captions; the formats of `persona/formats.yaml` with the target and actual mix as a hint), then the checks: a fact line without a known source is unsupported by code, the rest go to a utility fact check (supported / weak / unsupported, a failed check marks them weak), and every text field passes the blocklist (layer 1), the private-text n-gram guard and a layer 2 model check against `content_filter.avoid_topics` and the `video` platform rules (records keep categories only). An unsupported line or a filter hit sends it back to revise with the reasons, at most `productions.max_self_revisions` times, then it fails; a clean revision waits in `script_review`. The owner approves (the revision is frozen), asks for changes with a note (her next revision gets it as an owner instruction) or rejects (`yukictl productions review`, admin request `production_review`). Every move is an event (who, from, to, why, run) and an activity log line (ids and states only); spend is summed over the runs its events and revisions name and capped by `productions.max_usd`. Nothing is produced or published after approval yet: the production waits in `producing`.
- **Timeline** (`GET /api/v1/mind/timeline`): the major changes with what and why, newest first: new opinions and projects, opinions that changed a lot, projects finished or dropped, video ideas and decisions, and research outcomes. Events carry the line in `data.timeline`.
- **One loop, one runner** (`createCognitiveLoop`, `createRunner`): the cognitive loop starts her own work. A persisted stimulus queue (coalesced by key, P0–P3, due times; `jobs` state `mind_stimuli`) feeds one decision step per stimulus (`mind_step`, utility model, over the mind store's working set and the person's and her own state); each action (`deliver`, `reach_out`, `ask_owner`, `research`, `commitment_step`, `project_step`, `content_step`, `habit`, `draw`, `write`, `rest`, `wake_at`) is validated and gated in code (owner's per-kind setting, nodes visible in the step's compartment and to the recipient, quiet hours, a running situation, an active conversation, the budget) and a rejected one returns as a `rejected_action` stimulus with its reason; chains stop at `loop.chain_depth_max`. A stimulus taken for a step is in flight until handled (a crash runs it again); one held back (the night, the owner's pause, a wake she moved later, a failed step's retry) waits again in place (`StimulusQueue.defer`), so a restart never finds two copies. Steps are counted per local day (loop status, `GET /api/v1/health/activity` `today`). Deadlines a step sees become stimuli; a wake (clamped to `loop.wake_min_minutes`–`wake_max_minutes`, 20–90 min by default, or the idle default) replaces timers. About three minutes after a private conversation pauses the turn digest writes situations with an end and commitments; it is shown the person's known situations, her promises and finished work for them and her questions that went out, so a situation said again supersedes the older one, one about a promise is linked to it (`concerns`: it closes when the promise is fulfilled or handed over), one where they sleep or are away is flagged (it ends when they write again), work she gave in the conversation itself is marked delivered (only when its words are there), and a question counts as answered only when it went out before their last message. Before a step (at most every ten minutes) and in the nightly, situations whose end passed become `ended`, and ones nothing refreshed for `loop.situation_stale_hours` (or ended that long ago) close. The loop keeps, per person, her messages that went out and are not answered yet (cleared when they write) and the actions refused lately; the step sees both (in its own compartment), the gates refuse a message about something an unanswered one was about and, while the person sleeps or is away, any message on top of an unanswered one, and an action refused for a reason that cannot change is refused at once when proposed again (`repeated_refusal`, not queued). A delivery of long work (over `loop.deliver_full_max_chars`) only offers it in a short line: the work becomes `offered` and is not offered again. A commitment older than `loop.stale_commitment_days` that nobody confirmed since is not worked on: it becomes a question to the owner that blocks it. The orchestrator keeps no timer for self-initiated messages: its gates turn one down with the rule and the retry time, which returns to the loop. The sections below describe the older tick, which no longer runs on a schedule: Code builds a menu for it (a due habit by strength, an open promise eligible by the promise rules, the outreach decision when it is due; a private promise is named only in its own compartment) and validates her pick; web work it picks (research, discovery, a project step) is submitted too, holding the hour's web slot until it runs (a dropped job gives it back). The runner keeps one priority queue (deadline > project > inner life, then age), runs one background job at a time beside conversations (chat turns run in their own lanes: a reply never waits for background work and background work is never stopped for a reply); the running job's description reaches the chat inner state ("busy with …", named only where its label may be seen); a job waiting past its time to live is dropped (`job_dropped`). The duties are scheduled jobs that submit to the runner: the outreach decision (the heartbeat run with only the share and outreach steps) at most every `slowloop.duties.outreach_check.min_interval_minutes`, the promise check hourly (a promise step, without the outreach step), and productions as project jobs. Habit and promise steps reuse the heartbeat run (today line from the tool records, the job-mix log). Chat turns keep their own lanes. Without the mind only the duties run.
- **Stops and restarts:** on a stop the scheduler starts no job and the running ones get `slowloop.shutdown_grace_seconds` to finish (the installer stops the daemon before the services it uses, and systemd waits). On start, runs a previous process left without an end are marked `interrupted`, and a web slot use it left running is given back, its question planned for the next slot.
- **Reads** are audience-scoped like every memory; the owner's API (`/api/v1/mind/*`) shows every compartment with its labels and can rebuild the graph at any past time from the events alone.
- **Mind export** (`GET /api/v1/mind/export?from&to`, `yukictl mind export`, one builder in `@yuki/observability`): a local-day range as one gzip JSON for analysis, with the same day validation and limits as `/export`. The graph at the start and the end of the range (rebuilt from the events), every node created or touched with its events and its score over time, links created, the raw event log, thoughts, the runs that worked on the mind (research runs and any run a mind event names, with tools, models and cost), thought ticks and inner-life spend per day against the configured cap, and counts. Ordered by time then id, so two exports of the same data differ only in `generatedAt`.
