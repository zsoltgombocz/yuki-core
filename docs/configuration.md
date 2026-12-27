# Configuration reference

- **The config file.** Yuki reads one YAML file. On a server it is `/etc/yuki/config.yaml`, written by the installer. `yukictl` looks for `--config`, then `$YUKI_CONFIG`, then `/etc/yuki/config.yaml`, then `config/local.yaml`.
- **Validation.** The file is validated at start, and an invalid config stops the daemon with the exact path of the problem.
- **The full list.** [`config/example.yaml`](../config/example.yaml) has every key with a comment. A test keeps it complete. The tables below give the keys you are most likely to change.
- **Secrets never go in this file.** Keys ending in `_env` name an environment variable, which systemd loads from `/etc/yuki/env`.
- After a change, run `sudo systemctl restart yuki-core`.

## Top level

| Key        | Default                                                                           | Meaning                                                              |
| ---------- | --------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `timezone` | required                                                                          | IANA zone for every local notion: days, quiet hours, cron, reminders |
| `owner`    | required                                                                          | `person_id` (`discord:<user id>`) and `display_name` of the owner    |
| `log`      | `level: info`                                                                     | pino level                                                           |
| `paths`    | `/var/lib/yuki`, `/srv/yuki-workspace`, `/etc/yuki/persona`, `/etc/yuki/sessions` | `data_dir`, `workspace_dir`, `persona_dir`, `sessions_dir`           |

## `discord`

| Key                      | Default                                                                | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------ | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`                | `true`                                                                 | run the Discord front                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `token_env`              | `DISCORD_BOT_TOKEN`                                                    | env var with the bot token                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `presence.enabled`       | `false`                                                                | presence awareness: what members play, stream or listen to, in memory only, without times (needs the presence and members intents); `!presence off` opts out                                                                                                                                                                                                                                                                                                                                            |
| `presence.remember`      | `enabled` true, `min_messages` 20, `keep_days` 30, `fact_after_days` 3 | for people she knows: remembered by the day (no times), summed up as facts, new things become sparks; `!presence off` deletes it                                                                                                                                                                                                                                                                                                                                                                        |
| `dm.allowed`             | `owner_only`                                                           | who may DM her: `owner_only`, `allowlist` (you plus `dm.allowlist`) or `everyone`; you always may                                                                                                                                                                                                                                                                                                                                                                                                       |
| `dm.allowlist`           | `[]`                                                                   | Discord user ids allowed with `allowlist`                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `dm.redirect_channel_id` | none                                                                   | a channel to point others to (`{channel}` in a redirect line becomes its mention)                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `dm.redirect_lines`      | one neutral line                                                       | what someone who may not DM her gets: one line, at most once a day each, no model call; nothing they wrote is stored                                                                                                                                                                                                                                                                                                                                                                                    |
| `channels[]`             | `[]`                                                                   | `id`, optional `name`, `visibility` (`public`, or `private` with `audience`), `require_mention`, optional `persona_mode` (a `mode-<name>.md` overlay), `conversation` (`mode` addressed/group, `aliases`, `active_window_minutes` 15, `min_gap_seconds` 45, `max_turns_per_10min` 4, `lull_after_seconds` 120, `fairness_last_turns` 3), `proactive` (`enabled` false, `after_silence_minutes` 120, `min_gap_minutes` 180, `max_per_day` 3, `probability` 0.3, `continuation_after_minutes` 45 or null) |
| `log_channel_id`         | required                                                               | where the activity log is posted                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `alerts_channel_id`      | none                                                                   | optional channel for alerts                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

A public channel requires `output_guard.ngram: true`.

## `llm`

| Key                                         | Default              | Meaning                                                                                                       |
| ------------------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------- |
| `provider`                                  | `openrouter`         | `openrouter` or `fake` (development)                                                                          |
| `api_key_env`                               | `OPENROUTER_API_KEY` | env var with the key                                                                                          |
| `request_timeout_ms`                        | `60000`              | how long one model call may take; 5000–600000 (a smaller number would fail every call at once)                |
| `roles.<chat\|background\|utility\|vision>` |                      | `model`, `fallback` chain, `temperature`, optional `top_p`, `min_p`, penalties                                |
| `capabilities.<model>`                      |                      | `images`, `max_context_tokens`, `max_output_tokens`, `reasoning`, `sampling`, `mood_mode`, `provider` routing |
| `reasoning`                                 | chat `none`          | reasoning effort per role                                                                                     |
| `prices.<model>`                            |                      | USD per million tokens, used when the provider reports no cost                                                |
| `budget.daily_usd`                          | `2.50`               | hard daily limit (local day)                                                                                  |
| `budget.soft_ratio`                         | `0.8`                | warning and slow-loop throttling                                                                              |
| `budget.on_exceeded`                        | `downgrade`          | `downgrade`, `pause_slow_loop` or `stop`                                                                      |
| `budget.inner_life_share`                   | `0.3`                | the inner life (thought ticks, research, heartbeats) uses at most this share of `daily_usd`; replies go on    |

## `orchestrator`

| Key                           | Default          | Meaning                                                        |
| ----------------------------- | ---------------- | -------------------------------------------------------------- |
| `aggregation_window_ms`       | `4000`           | sliding window that merges one person's messages into one turn |
| `typing_hold_ms`              | `10000`          | typing keeps the window open this long per signal              |
| `typing_max_ms`               | `20000`          | …at most this long after the latest message                    |
| `burst_max_ms`                | `60000`          | a burst spans at most this long                                |
| `supersede`                   | `true`           | a new message replaces the same person's unsent running turn   |
| `max_concurrent_lanes`        | `3`              | lanes running at once                                          |
| `quiet_hours`                 | `00:00`–`06:00`  | self-initiated messages are deferred to its end                |
| `conversation_active_minutes` | `15`             | no self-initiated message right after conversation activity    |
| `proactive_min_gap_minutes`   | `60`             | minimum gap between two self-initiated messages to one person  |
| `default_mode`                | `private`        | `private`, `quiet` (`stream` later)                            |
| `ttl_seconds.<source>`        | DMs never expire | turn expiry per source                                         |

## `context`

| Key                                | Default                             | Meaning                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `budgets_tokens.chat`              | total 40000                         | token budgets per layer for replies (`now`, `person`, `today`, `recall`, `history_min`, `total`)                                                                                                                                                                                                                                                                                                     |
| `budgets_tokens.background`        | total 64000                         | the same for slow-loop runs                                                                                                                                                                                                                                                                                                                                                                          |
| `run_ceiling_tokens`               | chat 48000, background 96000        | cumulative input of one run; older tool results are summarized above it                                                                                                                                                                                                                                                                                                                              |
| `inner_state`                      | `true`                              | the inner state block before each turn                                                                                                                                                                                                                                                                                                                                                               |
| `state_block`                      | `true`                              | one State block from her mind (promises with their state and finished work, what is going on, what happened since the last talk, her own work, what she can do here) replaces Today, the promise and thread lists and the "You and …" lines; replies then aim at 12k tokens (20k at most) with at least 5k of verbatim History and recall only when asked for; `false` goes back to the older layers |
| `merge_private_lanes.enabled`      | `true`                              | a person's private lanes (Discord DM, talk page) as one conversation: History also holds their other private lane's messages, each line marked `[Discord DM · 21:40]` / `[web · 21:52]`; only lanes private to that one person, replies still go where the message came from                                                                                                                         |
| `merge_private_lanes.window_hours` | `6`                                 | how far back the other lane's messages are brought in                                                                                                                                                                                                                                                                                                                                                |
| `closing.enabled`                  | `true`                              | the closing classifier on DM messages (utility model)                                                                                                                                                                                                                                                                                                                                                |
| `closing.min_confidence`           | `0.7`                               | below this the person counts as staying                                                                                                                                                                                                                                                                                                                                                              |
| `closing.timeout_ms`               | `2500`                              | the reply waits at most this long for the classifier                                                                                                                                                                                                                                                                                                                                                 |
| `closing.activity_thread_days`     | `1`                                 | how long a "left for: …" thread stays open for follow-up                                                                                                                                                                                                                                                                                                                                             |
| `style_examples.mode`              | `dynamic`                           | `dynamic` (a few per turn) or `all` (the whole file in the core)                                                                                                                                                                                                                                                                                                                                     |
| `style_examples.count`             | `4`                                 | examples per turn                                                                                                                                                                                                                                                                                                                                                                                    |
| `kind_weights`                     |                                     | recall score multipliers per memory kind                                                                                                                                                                                                                                                                                                                                                             |
| `segments.*`                       | 15 min, 80 messages, 10 min silence | when a conversation segment closes; `extract_facts` (default on)                                                                                                                                                                                                                                                                                                                                     |

## `slowloop`

| Key                                   | Default         | Meaning                                                                                      |
| ------------------------------------- | --------------- | -------------------------------------------------------------------------------------------- |
| `shutdown_grace_seconds`              | `60`            | on a stop or restart, how long running jobs may finish before the daemon exits               |
| `heartbeat.initiative_min_hours`      | `2`             | hours since the last DM message before Yuki is offered to write first                        |
| `heartbeat.activity_weights`          |                 | starting strengths of the built-in habits when first created (0 starts one paused)           |
| `heartbeat.imbalance_warn_share`      | `0.7`           | warn when one kind of background job (promise, inner, rest) takes more of the last 24 h      |
| `promises.heartbeat_gap_hours`        | `6`             | at most one heartbeat per promise in this many hours                                         |
| `promises.heartbeat_max_share`        | `0.34`          | promise heartbeats take at most about this share of the last 24 h                            |
| `promises.stale_days`                 | `3`             | after this many days without progress, the next conversation asks whether to keep or drop it |
| `outreach.share_pool_days`            | `3`             | share pool items expire after this                                                           |
| `outreach.share_max_ratio`            | `0.25`          | shares among the last `share_window` outreaches to a person                                  |
| `outreach.checkin_after_hours`        | `6`             | from this much silence the heartbeat leans towards a check-in (her call)                     |
| `nightly.cron`                        | `30 3 * * *`    | nightly reflection                                                                           |
| `weekly.cron`                         | `50 23 * * 0`   | weekly consolidation                                                                         |
| `weekly.merge_mode`                   | `propose`       | `propose` (you approve with `yukictl merges`) or `apply`                                     |
| `backup.cron`                         | `17 4 * * *`    | daily backup                                                                                 |
| `backup.targets[]`                    | `[]`            | restic targets: `name`, `repository`, `password_env`, optional `credentials_env`             |
| `backup.check`, `backup.restore_test` | weekly, monthly | integrity check and restore test schedules                                                   |

## `tools`

| Key                       | Default                           | Meaning                                                        |
| ------------------------- | --------------------------------- | -------------------------------------------------------------- |
| `web_search.provider`     | `tavily`                          | `tavily`, `brave` or `none`; without a key `web_search` is off |
| `web_search.api_key_env`  | `WEB_SEARCH_API_KEY`              | env var with the key                                           |
| `web_fetch.render`        | `auto`                            | browser tier for JavaScript pages: `auto`, `always`, `never`   |
| `web_fetch.max_pdf_pages` | `60`                              | pages of a PDF read                                            |
| `browser.*`               |                                   | socket, page timeout, size cap, restart interval               |
| `shell.*`                 |                                   | socket, command timeout, output cap                            |
| `image.enabled`           | `false`                           | `image_generate` (costs money per picture, budget-guarded)     |
| `image.model`             | `google/gemini-2.5-flash-image`   | the image-capable model; `image.role` is its budget role       |
| `download.max_bytes`      | `25000000`                        | largest file `download` saves into the workspace `media/`      |
| `download.allowed_mime`   | pictures, video, audio, PDF, text | types `download` accepts                                       |

## The scheduler

Her thought tick (`mind.tick_minutes`) is the one clock that starts her own work, and one runner runs it beside conversations. The outreach decision and promise steps are scheduled duties; without the mind only the duties run.

| Key                                                   | Default | Meaning                                       |
| ----------------------------------------------------- | ------- | --------------------------------------------- |
| `slowloop.duties.outreach_check.min_interval_minutes` | `30`    | the outreach decision runs at most this often |

## `mind`

The mind loop: her own open questions, short thoughts between conversations, research.

| Key                                        | Default      | Meaning                                                                            |
| ------------------------------------------ | ------------ | ---------------------------------------------------------------------------------- |
| `enabled`                                  | `true`       | run thought ticks and research; the heartbeat's roam hours become mind work        |
| `inner_state`                              | `false`      | show her latest thought and finding in the chat inner state                        |
| `tick_minutes`                             | `20`         | minutes between thought ticks, outside quiet hours (must divide 60)                |
| `foreground_minutes`                       | `15`         | a lane she took part in within this is in the foreground: ticks and research wait  |
| `foreground_tick_minutes`                  | `20`         | ticks while she is in a conversation (her life goes on beside it; 0 pauses them)   |
| `tick.curiosities`, `tick.recent_thoughts` | `5`, `5`     | what a tick is shown                                                               |
| `tick.daily_usd`, `tick.max_per_day`       | `0.20`, `60` | hard caps per local day, whichever comes first                                     |
| `itch.decay_per_day`                       | `0.93`       | open questions fade by this per day (faster without progress)                      |
| `curiosities.max_open`                     | `40`         | open questions per compartment; the least itchy is dropped beyond it               |
| `curiosities.self_share`                   | `0.2`        | at most this share of open questions about herself; beyond it new ones merge       |
| `research.itch_threshold`                  | `0.6`        | a question this itchy is offered for research                                      |
| `research.web_slots_per_day`               | `10`         | web-using runs (research or roam) a day; at most one per clock hour, none at night |
| `research.discovery_share`                 | `0.2`        | at least this share of the web-using runs reads something new                      |
| `opinion.major_delta`                      | `0.3`        | a confidence change this large (or a new statement) is a major opinion change      |
| `projects.max_active`                      | `3`          | active projects at most                                                            |
| `cascade.max_fanout`                       | `5`          | linked nodes looked at again after a major opinion change (one level)              |
| `habits.max_active`                        | `12`         | active habits at most                                                              |
| `habits.max_share`                         | `0.25`       | no habit takes more of the heartbeats of 48 hours                                  |
| `boredom.drop_after`                       | `3`          | dropped after this many runs in a row without progress                             |
| `boredom.max_topic_share`                  | `0.4`        | no topic takes more of the research of 48 hours                                    |
| `thoughts.keep_days`                       | `90`         | how long thoughts are kept                                                         |

## `embeddings`

Semantic recall. Off without the API key in the environment.

| Key              | Default                     | Meaning                                               |
| ---------------- | --------------------------- | ----------------------------------------------------- |
| `enabled`        | `true`                      | use it when the key is set                            |
| `base_url`       | `https://api.openai.com/v1` | an OpenAI-compatible `/embeddings` endpoint           |
| `api_key_env`    | `OPENAI_API_KEY`            | environment variable with its key                     |
| `model`          | `text-embedding-3-small`    | embedding model                                       |
| `dimensions`     | `512`                       | vector size asked for                                 |
| `usd_per_mtok`   | `0.02`                      | price per million input tokens, for the cost record   |
| `index_batch`    | `100`                       | memories embedded per indexing run (every 10 minutes) |
| `min_similarity` | `0.35`                      | a semantic hit needs at least this cosine similarity  |

## `voice`

Her voice wherever she speaks or listens (the talk page now, voice channels later): text to speech and speech to text through the LLM provider (`llm.base_url` and its key). Both are off by default. Every call lands in `llm_calls` (roles `tts`, `stt`) with its cost and stops when the day's budget is spent.

| Key                    | Default                         | Meaning                                                                                                         |
| ---------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `tts.enabled`          | `false`                         | speak her replies                                                                                               |
| `tts.model`            | `qwen/qwen-audio-3.1-tts-flash` | a model of the provider's `/audio/speech` catalog                                                               |
| `tts.voice`            | `null`                          | the model's voice id (its voice list); null: the model's default                                                |
| `tts.speed`            | `1`                             | speaking speed (0.5–2)                                                                                          |
| `tts.usd_per_1k_chars` | `0.03`                          | estimated price per 1,000 characters (the audio answer carries no cost); check it against the provider          |
| `tts.max_part_chars`   | `300`                           | longest piece spoken at once: a reply is split at sentence ends, the first sentence alone so speech starts soon |
| `tts.timeout_ms`       | `20000`                         | give up on one piece after this long                                                                            |
| `stt.enabled`          | `false`                         | transcribe recordings (the talk page's microphone)                                                              |
| `stt.model`            | `openai/whisper-large-v3-turbo` | a model of the provider's `/audio/transcriptions` catalog                                                       |
| `stt.language`         | `null`                          | ISO-639-1 hint (`en`, `hu`); null: detected                                                                     |
| `stt.max_seconds`      | `30`                            | longest recording accepted                                                                                      |
| `stt.per_minute`       | `20`                            | recordings one talk session may send per minute                                                                 |
| `stt.usd_per_minute`   | `0.006`                         | price per minute of audio, recorded when the answer reports no cost                                             |
| `stt.timeout_ms`       | `20000`                         | give up on one recording after this long                                                                        |

How a reply is said comes from its mood: every piece carries a style line made of the persona's `speech.yaml` (`base`: her voice in general; `moods`: a line per mood, any of the 14) over built-in neutral tones per mood (teasing: smug, drawn-out; sad: quiet and slow; …). The file is optional and read for every piece, so an edit counts without a restart; models that ignore style lines just read the text.

On the talk page only her own replies are spoken, by the id the page got them under: the text never comes from the page, so the voice cannot be used to say anything else. Recordings are transcribed and not kept; the page sends the words as a message.

## `productions`

Short videos: an accepted video idea becomes a production (research, a script package with marked facts and sources, a fact check and filters), which waits for the owner's review. Nothing is published by her.

| Key                  | Default | Meaning                                                                        |
| -------------------- | ------- | ------------------------------------------------------------------------------ |
| `enabled`            | `true`  | work on productions (one stage at a time, outside quiet hours, never mid-chat) |
| `max_usd`            | `2`     | model spend cap per production, all its runs; beyond it the production fails   |
| `max_self_revisions` | `2`     | revisions she makes on her own after the fact check or a filter, then it fails |
| `check_minutes`      | `10`    | minutes between checks for production work                                     |

Formats come from the owner-only `persona_dir/formats.yaml` (names, descriptions, structure, typical length, do/don't lines, an optional `target_mix` hint); without it she picks a free form.

## `content`

The content hub: her posts, threads and replies for X (and the video items of productions) in one place. She drafts a version, it is checked (filter profile `social_x`, the private-text guard, at most 280 characters per post) and revised by her when a check fails; then it waits for the owner. The owner approves exactly one version (bound to its hash), posts it by hand and records the URL. Nothing is published by her; no tool of hers can approve, publish or withdraw.

| Key                  | Default | Meaning                                                                                  |
| -------------------- | ------- | ---------------------------------------------------------------------------------------- |
| `enabled`            | `true`  | work on content items (one step at a time, outside quiet hours, never mid-chat)          |
| `ideas_per_day`      | `3`     | new ideas of her own a local day (the owner's items and chat requests do not count)      |
| `max_waiting`        | `5`     | no new drafting while this many items wait for the owner's review                        |
| `max_usd_per_item`   | `0.5`   | model spend cap per item, all its runs; beyond it the item fails                         |
| `max_self_revisions` | `2`     | revisions she makes on her own after failed checks; then the owner sees it with the hits |
| `check_minutes`      | `10`    | minutes between checks for content work                                                  |

A draft written in the owner's DM is private to the owner until the owner approves it. Drafting reads only the item, the public mind nodes it comes from, `formats.yaml` and `mode-social.md` (when present): never her memories or conversations.

## `content_filter`

One output filter every outgoing text passes: chat replies, her own messages and video scripts (later voice and stream), all driven by data you keep.

| Key               | Default                                              | Meaning                                                                                                                                                                |
| ----------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `avoid_topics`    | `[]`                                                 | topics to stay away from (`topic`, optional `keywords`), checked where a profile has `topics`                                                                          |
| `deflections`     | one neutral line                                     | lines in her voice sent instead of a reply that kept hitting a rule                                                                                                    |
| `profiles.<kind>` | `discord_dm`, `discord_channel`, `video`, `social_x` | per kind of output: `topics` (true/false), `platform_rules` (list), `on_hit` (`rewrite` once then deflect, `deflect`, `hold`, `log`); a kind left out gets the default |
| `blocklist_file`  | none                                                 | an older text blocklist (one term per line, `[category]` headers), still read when set                                                                                 |

The blocklist is the owner-only persona file `blocklist.yaml` (`category: [terms]`, `word*` for word starts), edited in the web persona editor and read again when it changes. It is always checked, costs nothing, and folds case, diacritics, common substitutions (`4→a`, `0→o`, `$→s`, …) and repeated letters before matching whole words. Topics and platform rules are one small model call (`content_check`) where a profile asks for them; a failed call lets the text through as unchecked. Records (the run trace, the activity log `content_filter` line) keep the front, layer, category and action, never the matched text. A video script that hits a rule goes back to her to revise.

## Other sections

| Section         | Keys                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `expressions`   | `enabled`, `position` (`end`/`start`), `no_repeat_last` (6); needs `persona_dir/expressions.yaml`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `output_guard`  | `ngram` (required for public channels), `window_days` (30), `repetition_threshold` (0.8), `semantic` (`enabled`, `threshold` 0.82: the meaning check, with semantic recall only)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `perception`    | image size and type limits, images per turn, retention days                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `observability` | `log_store`, `log_retention_days`, `viewer_base_url`, `api` (`enabled`, `host` (one IP, loopback by default), `port`, `token_env`, limits, `cors_origins`, `export_max_days` 31, `export_max_bytes` 200 MB)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `web`           | the web platform: `enabled` (also turns the API on), `bind` (127.0.0.1), `port` (8790), `data_dir` (/var/lib/yuki-web), `admin_dir` (/var/lib/yuki-admin: admin request results, persona history)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `talk`          | the talk page (the separate public web app): `enabled` (false), `listen` (the talk listener, only the talk routes and only with the talk token: `host` 127.0.0.1, one IP address of this host such as its Tailscale IP, never a wildcard; `port` 8792, not the main API's; `rate_limit_per_minute` 600; `max_streams` 32), `token_env` (`YUKI_TALK_TOKEN`, at least 32 characters, not the API token), `discord_login` (empty; the only Discord ids that may log in, each as the person that Discord account is: known from Discord, or new under its Discord name; removing one ends its sessions), `public_url` (null; shown on the Talk sessions page), `messages_per_minute` (10 per session), `max_message_chars` (2000), `history_limit` (50). Each person talks in a lane of their own, private to them like a DM; `shell`, `run_user_tool` and `tools_reload` are offered to no one there |
| `activity_log`  | `flush_interval_seconds`, `max_message_chars`, `cost_every_minutes`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `debug`         | `traces`, `trace_retention_days` (14), `rationale`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `finetune`      | `export_models`: models whose voicelab replies may become training data                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

## Environment (`/etc/yuki/env`)

| Variable                                     | For                                 |
| -------------------------------------------- | ----------------------------------- |
| `DISCORD_BOT_TOKEN`                          | the bot                             |
| `OPENROUTER_API_KEY`                         | models                              |
| `WEB_SEARCH_API_KEY`                         | web search (optional)               |
| `YUKI_API_TOKEN`                             | the read-only API (≥ 32 characters) |
| `RESTIC_PASSWORD`, `RESTIC_REST_CREDENTIALS` | backups                             |
