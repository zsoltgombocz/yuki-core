# Changelog

All notable changes to Yuki-core. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/). Every change goes under `[Unreleased]` until it is released.

## [Unreleased]

## [0.43.0] - 2027-01-02

### Upgrade notes

- `yuki-core.service` gets `KillMode=mixed` (a running backup may finish while the daemon stops); the update installs it.

### Added

- `x_following`: who her own X account follows, cut at `x.following_max` (new, default 200). It stays cheap: once a local day one user read (her own account, about $0.01) checks her following count, and the list (billed per account as a user read) is read again only when that count changed or there is no stored list yet; otherwise the stored list comes back without a list read. A follow candidate for an account she already follows is refused (`already_following`).

### Fixed

- A backup, check or restore test that a restart stopped (restic killed by a signal, e.g. during an update) is no longer a failure: it is recorded as interrupted, no problem is kept and nothing alerts, and it runs again by itself about ten minutes later (the retry is kept in the job state, so a restart in between still runs it); only a second stop is a failure. `yukictl update` waits up to ten minutes for a running backup step before it stops the daemon, and the daemon unit stops with `KillMode=mixed`, so only the daemon gets the stop signal and a running restic may finish within the shutdown grace.

## [0.42.5] - 2027-01-02

### Changed

- Post pictures are the exception, not the rule: a draft asks for a picture only when it adds something the text cannot (a joke that needs the visual, a reveal, a scene). When it does, the brief is 2-3 sentences on what is in it (a scene, an object or a place, not necessarily her), its framing and mood, and fits the post's topic; if she is in it, her look stays but pose and setting differ from her recent pictures. Drafting sees her last 8 picture briefs (only those the post's audience may see) so it does not repeat them, and her profile picture is no longer used as the template for posts.

## [0.42.4] - 2027-01-01

### Fixed

- The `habit` tool takes the run window and rhythm as a model writes them (`[9, 21]`, `["09:00", "21:00"]`, `"9-21"`, `{ from, to }`, `every_hours: "24"`); anything else is refused with a valid example. One conversation had eleven refused calls in a row for this.
- A habit she already keeps is not made again: asking for one that matches an active or paused habit answers which one she has (name, rhythm, status), so she tells the owner it already runs. Her habits are named on the owner's own turns in the owner's DM and in every promise step, so a promise to "make this a daily habit" that she already keeps is handed over as done. A promise step never says a habit "needs a public moment": without the habit, it waits for the owner to confirm in chat, where she can make it in that turn.
- A chat or proactive message no longer ends without a reply at the step limit: one last call without tools asks her to answer now and say briefly what did not work. A tool that fails the same way three times in one message is turned off for the rest of it, and she is told why.

## [0.42.3] - 2027-01-01

### Fixed

- The mind label fill no longer stops with `invalid_response`: the model names each item by its place in the batch instead of the long node id, gets room for every answer line, and an extra field or a number as the key no longer fails the whole answer.

## [0.42.2] - 2027-01-01

### Fixed

- `sudo yukictl mind labels fill` runs with the model key (as yuki with `/etc/yuki/env`, like `backup` and `voicelab`) instead of stopping with "OPENROUTER_API_KEY is not set".

## [0.42.1] - 2027-01-01

### Upgrade notes

- A new migration (0058) clears a node's short label when its title changes; it runs by itself on start. Labels then fill by themselves within a few hours, or at once with `sudo yukictl mind labels fill`.

### Added

- Short labels for the owner's Mind page: the cheap utility model names each node of her mind in at most 32 characters (never a cut-off sentence), about 40 nodes per call, only nodes of one visibility together. The daemon's hourly `mind_labels` job labels up to 200 nodes a run (new ones, changed ones, and older ones until caught up); `sudo yukictl mind labels` counts them and estimates a fill, `sudo yukictl mind labels fill [--limit N] [--dry-run]` runs it now (as yuki with the service's environment). Every call is recorded with its cost as upkeep, and the daily budget guard stops it. A node whose title changes is named again (migration 0058). A label the model gets wrong is not asked for again; the page then shortens the title itself.

## [0.42.0] - 2027-01-01

### Upgrade notes

- A new migration (0057) adds room for short labels of her mind's nodes; it runs by itself on start and fills nothing.

### Added

- `GET /mind/map` for the owner's new Mind page: her topics as islands (the line of questions that grew from one root question, 3 nodes or more, at most 14, the busiest first, with arrows to the topic a question grew out of and the flags now, rewordings, stuck and private), what she knows about the owner kept apart from her findings, findings no question links to placed in the nearest topic only when clearly similar (by the stored vectors) or left loose, a question asked 5 times or more shown as one node, what she found today and yesterday with her own words, and what is stuck (promises without progress, questions asked 10 times or more) with the moves allowed. Labels are at most 32 characters and never the body: a short label stored with the node when there is one, else the title without fixed openings, cut at a word. No model call is made. People, episodes, situations and her built-in habits are not on the map.
- A short label can be stored with a mind node (migration 0057); nothing fills it yet.
- `GET /mind/stimuli`: `running.nodeId`, the node the running stimulus is about.
- Contract 2.45.0 (additive).

### Changed

- Pins yuki-web 0.31.0: Mind shows her topics as islands (at most 14, with now, rewordings, stuck and private flags), facts about the owner apart in About you, a topic's tree inside, and Found out and Stuck lists with their actions in place.

## [0.41.1] - 2027-01-01

### Changed

- Pins yuki-web 0.30.1: the Mind map is calm by default (questions, doing and promises; findings beside the question they answer; at most 12 nodes per group without a topic; lines and labels only around what you point at), finished work is no longer shown as open, and a node opened from a link always shows.

## [0.41.0] - 2027-01-01

### Added

- For the simplified admin's Mind page: `GET /mind/graph` also gives `loops` (the questions she asked again and again, rewordings asked within a week of each other, grouped only within one privacy label, each shown as one node with how many times she asked it) and `topics` (the question a line of her questions started from, with its nodes, labelled with its first words). `GET /mind/nodes/{id}` also gives the question's `loop` with its members and `path`: how she got here, the questions it grew from.
- For deciding in place on the admin's home page: `GET /attention` lists a request to talk that waits (`talk_request`: "Let in Robin?", with the Discord account's age and the 18+ confirmation), and items carry what to show with them (`show`: her words on a question, the text of a post waiting for review, short facts).
- Contract 2.44.0 (additive).

### Changed

- Pins yuki-web 0.30.0: the simplified admin. Four places (Home, Mind, Content, System); Home shows her state and what waits for you with the action in place; Mind is a map of her nodes in topic bubbles with one drawer per node and a repeated question shown once with its count; every System page opens with its answer.

## [0.40.1] - 2027-01-01

### Fixed

- A private background run is no longer asked to write a note it cannot write (notes are public, so such runs are not offered `notes_write`): research, roaming, project steps and heartbeat runs that are private say so and point to the answer, the progress line or the journal instead, a private `write` goes to her journal, and a refused `notes_write` answers what to use. A remark about the run itself (such as "note not saved") no longer becomes a new curiosity: only real questions do.
- The same question reworded again and again no longer keeps coming back: a new curiosity that repeats her questions of the last 7 days is allowed twice as a new angle, then refused with a plain reason (from her `remember` tool), or skipped (after a research run). Researching one topic a lot is still fine.
- `person_page_update` explains a refusal so the next call can be right: how many items of which list would be lost and what to do with them (keep them, list them in `removed`, or put the oldest in `removed` as faded when the page is full), and for arguments that do not fit, the expected shape with a short example (each list item is one plain string).
- `x_search` and `x_my_posts` bring a `max` outside the allowed range into it instead of refusing the call, and say which number they used.

## [0.40.0] - 2027-01-01

### Upgrade notes

- A new migration (0056) adds picture descriptions and which pictures went with her messages; it runs by itself on start.

### Added

- She can send a picture she made with what she hands over, in Discord: the background step names the picture (the draw job's result now says which file it made and what it shows), the picture goes as a file with her message, read only from her workspace `media/` folder (no path outside it, no links, pictures only, at most 8 MB), and only when the person may see what it was made from. A picture keeps the words it was made from, so what she writes about it matches what it shows; she is told to describe the picture, never what she meant to make. Fronts that cannot send files send the words alone.
- Her messages remember which pictures actually went with them (a new migration, 0056). Her conversation history notes them after her line, and the state says whether something was handed over as text only or with pictures, so asked about it later she says what really went.

### Fixed

- Finished work that is only a title (nothing made, no link, no picture) is no longer handed over: the loop refuses it (`no_content`), so she cannot say she made and sent something she did not. A reach-out no longer turns into handing over such a title.
- Something she kept to share with someone (a find and why it made her think of them) is no longer presented as work they asked for: the message says it is something she kept for them, with why.
- When nothing but words go with a handover, she is told plainly that no picture, drawing or file comes with it.

## [0.39.1] - 2027-01-01

### Fixed

- `GET /attention` no longer keeps "backup failed" after the failed step succeeded again (for example a manual backup after one a restart stopped): a target is failing only while the newest result of a step is a failure, and the line names the step and target. The analysis's warnings are no longer attention items: there is nothing in them to decide, and they stay in the analysis.
- Pins yuki-web 0.29.0: the same rule in the web's "Needs you", which also says what to press on the Backup page.

## [0.39.0] - 2026-12-31

### Upgrade notes

- A new migration (0055) adds her voice and invitations to talk page requests; it runs by itself on start.

### Added

- Talk page access, from the web: the owner can give an approved request her voice or take it away (`talk_applicant_voice`), invite a Discord account before it asks (`talk_applicant_invite`; it logs in without waiting for a decision and confirms being 18 or older on its first login), and take back a decision (`talk_applicant_decide` with `undo`: the request waits again without her voice, or an unused invitation is withdrawn). `GET /talk-sessions` lists the invitations and gives each request whether it has her voice, whether it came by an invitation, how many messages it sent and when it last wrote. `yukictl talk voice`, `talk invite` and `talk decide … undo` do the same on the server. New migration (voice and invitations).
- People, from the web: rename the person she knows (`person_rename`), forget one memory entry for good the way her forget tool does (`memory_forget`), and forget a person for good (`person_forget`, with their current name typed again; never the owner): their talk page conversation, the memory entries and mind nodes private to them alone, their talk sessions and request. Anything shared with others stays. `yukictl people rename|forget` and `yukictl memory forget` do the same on the server; each writes an activity log line with ids and counts only.
- `GET /costs` also gives the range per model (calls, failed calls, cost, median answer time of successful calls) and per recorded purpose (with the origin it counts under).
- Contract 2.43.0 (additive): the new admin actions and their params, new admin result codes (`not_approved`, `listed`, `exists`, `blocked`, `invited`, `owner`, `name_mismatch`, `people_failed`), the new `GET /talk-sessions` fields and `invites`, and `byModel`/`byPurpose` on `GET /costs`.

### Changed

- Pins yuki-web 0.28.0: Access and People actions, cost by kind and per model, the last old-looking admin parts, log download and account details.

## [0.38.0] - 2026-12-31

### Added

- The talk page can show how many messages an approved request has left today. `GET /talk/session` and the answer to `POST /talk/messages` carry `allowance { limit, left, resetsAt }` (the count starts again at midnight in the owner's time zone); the accounts on `talk.discord_login` have no daily limit and get none. Contract 2.42.0 (additive).

## [0.37.0] - 2026-12-30

### Changed

- Pins yuki-web 0.27.0: the rest of the admin design. People, Health, Costs, Config (with history, YAML and the authenticator dialog), Persona, Access, Account, logging in and the first setup, and every Advanced page (Runs & traces, Activity, Logs, Memory & merges, Jobs, Analysis, Backup, Update, Doctor, Export), on the shared look with its loading, failure and empty states; tables stack on a phone; Esc closes only the topmost drawer.

## [0.36.0] - 2026-12-30

### Changed

- She learns from her posts and stops repeating them. When she drafts a post, she now sees her posts that are out (newest first, up to 8) with their public numbers on X (seen, likes, reposts, replies), labelled as audience data to learn what lands, and the topics already waiting in the hub, so a new one repeats none. The numbers reach only the drafting of posts, never her habits, opinions or persona. Only items the drafted post's audience may see are shown.
- A new post or thread on a topic already posted or in the hub is not taken at once: `content_propose` answers `maybe_repeat` and names the item, and she either picks another topic or says it is clearly different (`not_a_repeat`, e.g. the next part of a planned series). Her own ideas from the background skip a repeated topic. A second reply to the same post on X is refused.
- `content_propose` tells her that a standing wish ("a few post ideas a day") is a habit, not a request for posts now, and that something that only happened to her or the owner (an empty account, a failed search) is not a post.
- Pins yuki-web 0.26.0: Live and every Mind tab after the admin design (Needs you by page, Commitments as one list in decision order, Decisions in short sentences, drawers over the page), loading and failure cards, and a four-tab phone bar.

## [0.35.0] - 2026-12-30

### Added

- People on the talk page can download and delete their own data themselves, from the page, instead of asking by e-mail. "Download my data" gives one JSON file: their request to talk, their sessions (never a token), their conversation on the page, and what she remembers that is private to them alone (memory entries, her page about them, mind nodes). Nothing shared with anyone else, nothing of the owner's and nothing of another person is ever in it. "Delete my data" (they type DELETE to confirm) deletes their conversation on the page with its summaries and the stored text and pictures of what they sent, forgets for good what is private to them alone (the same way as her forget tool), ends all their sessions and removes their request to talk, so logging in again files a new request for the owner to decide. What they share with other people stays. The owner and the accounts on `talk.discord_login` cannot delete themselves from the page. Each deletion is recorded in the activity log with ids and counts only. Contract 2.41.0 (additive): `GET /talk/my-data`, `POST /talk/delete-me` and the error code `listed_account`.
- Pins yuki-web 0.25.0: the new admin look, the app shell (sidebar with counters, a top bar with Needs you, her state and today's cost) and the Content page after the admin design.

### Upgrade notes

- Update the talk page to yuki-public-web 0.6.0 for Your data (download and delete).

## [0.34.0] - 2026-12-30

### Added

- Requests to talk on the talk page: a Discord login not on `talk.discord_login` no longer just bounces. Someone who confirms being 18 or older files a request with their Discord name, e-mail (the talk app asks Discord for the `email` scope) and the date their Discord account was made, and is told it waits for the owner. The owner approves, turns down or blocks it on the web's Access page, or with `yukictl talk requests` and `talk decide <discord:id> approve|reject|block`. An approved account logs in like a listed one, but talks in text only and at most `talk.free_messages_per_day` (new, default 20) messages a local day; the listed accounts keep her voice and have no daily limit. A blocked account's open sessions end at once. Contract 2.40.0 (additive): `adultConfirmed` in the Discord login, the answers `pending`, `adult_required` and `daily_limit`, `applicants` and `freeMessagesPerDay` in `GET /talk-sessions`, and the admin request `talk_applicant_decide`.
- Pins yuki-web 0.24.0, whose Access page lists the requests to talk with Let in, Turn down and Block. The talk page itself (yuki-public-web 0.4.0) asks for the age box and says when a request waits.

### Upgrade notes

- Update the talk page to yuki-public-web 0.4.0 so visitors can ask (it adds the `email` scope to the Discord login; nothing to change in the Discord application).

## [0.33.0] - 2026-12-30

### Added

- Follow candidates in the content hub: an X account she thinks the owner should follow goes in as an item of kind `follow`, with its profile link and one or two sentences on why, instead of a list in a message. `content_propose` takes `kind: "follow"` with the link (a post link or `@handle` is turned into the profile link; the same account goes in once). It is never drafted: the owner opens it on X and marks it followed (accept, recorded as published), sets it aside for later (defer) or turns it down (reject). She knows the hub can be used this way. Contract 2.39.0: `kind` may be `follow`, and every content item carries `targetUrl` (additive).
- Pins yuki-web 0.23.0, which shows follow candidates on the Content page with Open on X, I followed it, Later and Not for me.

## [0.32.0] - 2026-12-30

### Changed

- Up to `mind.research.web_slots_per_hour` (new, default 3) web-using runs per clock hour instead of one. A research that raised a follow-up question can go on at once instead of waiting for the next hour. `mind.research.web_slots_per_day` (10) still caps the day, and quiet hours still have none.

## [0.31.1] - 2026-12-30

### Fixed

- Posts the owner chose (asked for in chat, their own topic, or one of her ideas they accepted) get their first version without waiting for her loop to pick them. Since content left what is "on her mind", the loop rarely saw them and they sat in drafting for hours. The content worker writes them on its own, as it already did checks and revisions, and still starts no new drafting while `content.max_waiting` items wait for review.
- Research is refused up front, with the time the web opens again, while this hour's web run is taken. Right after a research run the loop asked for the same research again, got a bare failure, and read it as a broken web.

## [0.31.0] - 2026-12-29

### Added

- Her own time: after `loop.own_time_hours` (default 3) without anything of her own (a habit, research on a curiosity, a project step, a drawing or a text), the loop wakes for a step that is hers alone. Promises, deliveries and messages are refused in that step and wait for the next one. On a day full of requests her curiosities and habits otherwise never got a turn. `0` turns it off.

### Changed

- Finished work a person asked for is handed over even while they are talking with her or are busy with something they told her about. It is a message they read when they like; held back, it bounced for hours while the loop kept retrying. Quiet hours, quiet mode, the outreach setting, the budget and the per-person brake still apply.
- What is "on her mind" (in the reply state and in the loop) no longer counts content items. They are the owner's work queue, which the content hub and the content worker carry, and they crowded her own curiosities, projects and habits out.

### Fixed

- `yukictl web enable` (also run by `yukictl update`) no longer reports a failed `systemctl restart yuki-core` with an empty message when the restart only took long: a daemon that waits for its background jobs could take longer than the 120 seconds allowed. It now waits up to 300 seconds and says when a command timed out.

## [0.30.3] - 2026-12-29

### Fixed

- A clean start (a new persona epoch) no longer archives the built-in habits (reflect, my day, creative, own question and the others). They are the core's own routines, not the old persona's memories, and once archived they were never made again. Her own habits are still archived.

## [0.30.2] - 2026-12-29

### Fixed

- Requests from the web platform (updates, content, persona, mind and every other admin action) stopped being processed once yuki-web had recorded more than 200 of them: root read the oldest 200 rows, all already answered, and never reached a new one. Root now leaves out the answered rows before taking a run's batch, so a waiting request is processed within a minute again.

### Upgrade notes

- Requests from the web are not processed until this release is installed: update with `sudo yukictl update` on the server, not with the web's update button. Requests made in the last 24 hours are then processed; older ones are marked expired.

## [0.30.1] - 2026-12-29

### Changed

- Pins yuki-web 0.22.1: the Mind graph and list show only what is live in her mind by default (finished, answered and dropped nodes behind a switch).

## [0.30.0] - 2026-12-29

Contract **2.38.0** (additions only). Pins yuki-web 0.22.0; needs a yuki-web that shows these (the Content page's planned day, picture, "Post on X" and numbers); an older yuki-web keeps working without them.

### Added

- The owner can plan the day to post an item in review or approved (`content_plan` admin request `{ id, day }`, a local day `YYYY-MM-DD`, or `null` to clear it). Every content item in `GET /api/v1/content` and `GET /api/v1/content/{id}` now carries `plannedFor`.
- The owner can attach the picture they made for an item (`content_image` admin request `{ id, image: { mime, data } }`: PNG, JPEG or WebP, base64, at most 1.4 MB, and the bytes must really be that type; `image: null` removes it). One picture per item, kept in the database with the item (new migration `0053_content_desk`). Items carry `image` (type, size, SHA-256, time) and `GET /api/v1/content/{id}/image` serves the bytes. The detail's `allowed` may name `plan` and `image`.
- `content_view` says `imageAttached: true` when the owner attached a picture; nothing else about it reaches her.
- `yukictl content apply plan|image` (what the web's requests run).

### Changed

- The planned day and the picture are the owner's own notes: setting them moves nothing, writes nothing into her mind and adds nothing to the item's history.
- Her published posts' numbers are read every 8 hours (was 24) for 14 days after publication (was 30): `x.metrics_hours` and `x.metrics_days`. Each reading is one post read per item, recorded and stopped by `x.monthly_usd_cap` like every other read; with X off nothing is read.

## [0.29.7] - 2026-12-28

### Added

- Every streamed reply (voice channels, the talk page) logs one `voice reply timing` line with the run id, the lane and the milliseconds from the end of the person's speech to each stage: turn started, context built, thinking step done (or skipped), first model token, first piece handed to her voice, first audio out, finished. It lands in the log store, so slow replies can be looked at later.
- `voice.first_chunk_min_chars` (default 40): a spoken reply's first piece may end at a comma once it is that long (or at a sentence end, whichever comes first), so she starts speaking sooner; later pieces still end at sentence marks, and every piece still passes the checks (the output guard in public) before it is spoken. 0 turns it off.

### Changed

- `voice.stt.deepgram.eot_timeout_ms` now defaults to 2500 (was 5000): after an unclear ending she answers sooner. A pause longer than that mid-thought ends the turn; raise it for slow or hesitant speakers. A value set in the config is kept.

## [0.29.6] - 2026-12-28

### Fixed

- A post born in the owner's DM can be approved. The private-text guard of posts (the checks of each version and the approval) no longer counts what only the owner could ever see: the owner's DM, the promise or the item that came from it, and the item checked against itself (an item private to the owner always matched its own title and pitch, so it could never be approved). Anyone else's private text, or a text whose audience is unknown, still blocks. Replies and every other public output keep the full guard.

## [0.29.5] - 2026-12-28

### Added

- The owner can ask her for something regular in chat ("every day, bring me two or three post ideas"): she keeps it as a habit in the same turn, which comes back in its rhythm and shows on the Mind page, where it can be paused. Only on the owner's own turn, in their DM or in public, and only while the run has read nothing private of anyone else; the habit is public like all her routines. The thinking step before a reply may choose `habit` too (`context.pre_act.tools`).

## [0.29.4] - 2026-12-28

### Fixed

- Post ideas the owner asked for in their DM reach the content hub when she works on them later: a background run working on a promise to the owner alone may propose posts, as if the owner had asked in the chat (straight to drafting, private to the owner until approved). Before, such a run was refused as private, and the ideas ended up only in the chat.

## [0.29.3] - 2026-12-28

### Fixed

- A post sent back for revision (its checks failed, or the owner asked for changes) no longer waits until her loop happens to pick it: like the checks, the revision runs on its own within a minute, also while the review queue is full. New drafting still waits for her choice and for room in the queue.

## [0.29.2] - 2026-12-28

### Changed

- Pins yuki-web 0.21.2: the Capabilities page keeps readable cards with an item open in the side drawer.

### Fixed

- A refused move (`invalid_move`) or a tool not available in a run (`not_available`) is her own wrong use too: kept as an error, never marking the ability as failing. At start, abilities that an older rule marked failing only for such errors are available again (one log line says how many).

## [0.29.1] - 2026-12-28

### Fixed

- A group channel or voice room with nobody else in it talks to her: when the only person active in the room is the one speaking, every message counts as said to her (like `addressed`), so nothing is skipped as "nothing to add" and her thinking step runs on it. Before, in a voice room alone with her, a sentence without her name ("leave the channel") could get no answer.

## [0.29.0] - 2026-12-28

### Added

- **She thinks before she answers** (`context.pre_act`, on by default). Beside the context building, a quick model (the utility role) reads the message and the last lines and may choose up to two tools to use first: look something up she was asked about (X, the web, a link, her mind, notes or work) or do what she was plainly asked to do now (leave or join a voice channel, set a reminder, propose a post, draw). They run through the tool registry with every check, as her own calls at the start of her reply, so the reply is written with the results, also by a chat model that rarely calls tools itself. The tools it may choose are `context.pre_act.tools` (of those the turn is offered); `max_calls` (2), `timeout_ms` (4000; a spoken reply waits at most 1.5 s), `role` (`utility`). Past the time limit, or on any failure, she answers without. The run log has a `tools chosen before the reply` line and the trace shows the calls.

### Changed

- Pins yuki-web 0.21.1: with an item open in the side drawer, the Mind lists keep readable columns.

## [0.28.6] - 2026-12-28

### Changed

- **Voice rooms talk at the speed of talk.** `discord.voice.conversation` has its own defaults: `min_gap_seconds` 5 (was 45), `max_turns_per_10min` 20 (was 4, now up to 60), `lull_after_seconds` 30 (was 120). Text channels keep theirs. A value you set yourself stays.
- **Called by name, she answers.** In a group channel or voice room, a turn that calls her by name is no longer held back by `max_turns_per_10min` (only the short `min_gap_seconds` still holds); the cap now limits only her joining in on her own.
- **Talking over her takes words, not noise** (`discord.voice.barge_in: words`, the default). She stops when the listener recognises words from someone she listens to, and her own voice coming back through their microphone (speakers, no headphones) is told apart from what she just said: it neither stops her nor becomes a message she answers. `barge_in: audio` keeps the old rule (any sound lasting `barge_in_ms`).

## [0.28.5] - 2026-12-28

### Changed

- Pins yuki-web 0.21.0 (installed by `yukictl update`): every link opens the item itself, questions and promises can be dropped with "Not needed" without writing an answer, the Mind lists have search and a status filter with older items folded, and the Content page starts with what you need to do now.

### Fixed

- A voice channel in group mode (`discord.voice.conversation.mode: group`) speaks its replies again. Room turns did not carry the sense's policy, so a voice room's reply went out as a text message to the voice lane and failed (`unknown_channel`); now a room turn streams like any voice turn, and a quiet-room turn keeps the room's sense and visibility.

## [0.28.4] - 2026-12-28

### Fixed

- A written post no longer waits in "checking" until her loop happens to take a content step: its checks (filters, private details, length) are code, so an item waiting for them is checked within a minute on its own (not while background work is paused). New drafting still starts only from her loop.

## [0.28.3] - 2026-12-28

### Fixed

- A promise recorded for her from a reply is named by what it is about. The promise check now sees the last lines of the conversation before the reply, and writes the task as one concrete line that stands alone ("search X for posts that mention me"), never the reply's vague words ("give it another shot"). Before, such promises lost their meaning and her background asked the owner what they were about.

## [0.28.2] - 2026-12-28

Contract **2.37.0** (additions only). No migrations.

### Upgrade notes

- Nothing to do: the new settings (`output_guard.length_ratio`, `length_min_chars`, `proactive_max_chars`; `loop.situation_stale_hours`, `stale_commitment_days`, `deliver_full_max_chars`; `voice.tts.deepgram.*`) have defaults, so the current config loads as it is. yuki-web 0.20.0 accepts contract 2.37.0.
- With a `post_classify` chat model (Gemma) the mood is labelled after the reply has gone out, so code-chosen expressions no longer appear on those replies.

### Added

- **Speech through Deepgram** (`voice.tts.provider: deepgram`): Aura-2 voices over Deepgram's streaming socket, with the same `DEEPGRAM_API_KEY` as listening, so one vendor covers both. Each clause is sent as it is written and a sentence end brings its audio at once; voice channels get mono PCM at the output rate, the talk page a WAV file. Her voice is `voice.tts.deepgram.voice` (default `aura-2-thalia-en`); characters are metered live and recorded at 0.03 USD per 1,000. `yukictl doctor` checks the key.
- New `loop` settings: `situation_stale_hours` (24), `stale_commitment_days` (7) and `deliver_full_max_chars` (500); the defaults apply when they are absent, so the current config loads as it is.
- The analysis export (`yukictl export analysis`, `GET /api/v1/export/analysis`, and the anonymized variant) has a new `prompts` section: for every chat and proactive run with a trace, the prompt exactly as the model got it (the system core kept once per version, then the rest in order), with the model, the input tokens the provider counted, the estimated tokens per context layer and the tools offered. Long texts are cut; a prompt whose State named something since forgotten is redacted, as its State block is. The anonymizer covers it like every other section.
- Chat and proactive run traces now keep the State block as sent (`state`), so `stateBlocks` in the analysis export and `GET /api/v1/mind/state` are no longer empty for replies.

### Changed

- **Finished work is offered, not dumped.** When her loop hands over work longer than `loop.deliver_full_max_chars`, her message says in a line or two what it is and one highlight, and offers the rest ("want it?"); the work stays "offered" (not delivered) and is given when you want it, and it is not offered again. Short work is still given in full. Her message never mentions the instructions behind it.
- **Old promises are not picked up silently.** A promise older than `loop.stale_commitment_days` that nobody brought up since (for example one moved back to open by hand) is not worked on: she asks you first whether it is still wanted, and your answer brings it back.
- **Her unanswered messages are not chased.** When she writes to someone again while earlier messages of hers are unanswered, she is told they have them and not to ask any of it again; a reply after such messages no longer repeats their questions either.
- Replies fit the message they answer. Every message turn now carries a short guide sized to what the person wrote ("their message is short: answer in one or two short sentences"; more room for a question or a long message), and the rule against winding the conversation down no longer pushes her to add a question or a new topic. A reply longer than 3× the message and longer than 250 characters, or a message she starts herself longer than 600 characters, is written again once, shorter; the shorter one goes out. New settings `output_guard.length_ratio` (3), `output_guard.length_min_chars` (250) and `output_guard.proactive_max_chars` (600); 0 turns a check off. A streamed reply (the talk page, voice) is never rewritten. The run trace records the check (`length`).
- Fewer, clearer tools in conversation. A chat or proactive turn no longer gets the tools only her background self needs (`today_log`, `journal_write`, `commitment_update`, `time_now`, `propose_change`, `notes_write`); another person's turn no longer gets the tools that answer only the owner (content hub, `download`, `image_generate`, the X tools, `music_now`), and the owner's own turn no longer gets `ask_owner`. In the owner's DM that is 29 tools instead of 35 (about 930 fewer tokens of tool schemas per turn), in someone else's channel turn 21 instead of 33 (about 2,000 fewer). Her background runs keep every tool, the tools' own checks are unchanged, and the prompt marks which tools are for her background time.
- What went wrong in her last turn in a conversation (a tool she tried that failed, a promise that could not be recorded) shows once as one line in her next State there ("last time here: …"), so she can take it into account. Shown only where its label may be seen, and for six hours at most.

### Fixed

- Reading X says why it failed: `payment_required` when the app has no credits left, `server_error` when X is down, `unreachable` when it cannot be reached (before: `failed` for all of them).
- An ability is no longer shown as failing because she used it wrongly (bad arguments, a person page update that would drop items, a refused call): those are kept as errors but never degrade it.
- **Situations now end.** A situation said again in a conversation replaces the older one; one about a promise of hers (they wait for the list) closes when the promise is kept or handed over; "gone to sleep" and other away situations end when the person writes again; one whose end has passed ends, and one nothing refreshed for `loop.situation_stale_hours` closes. Before, they stayed "ongoing" for good, so she could act on a wait that was long over (handing over lists again).
- **Work is never handed over twice.** Work already handed over, or work that says the same as work already handed over, is refused (`already_delivered`); work she gave in the conversation itself is marked handed over by the turn digest (only when its words are in the conversation).
- **A question counts as asked only once it went out.** A question whose message was turned down (the minimum gap, quiet hours) stays a draft; only a message of the person after the question went out can answer it, and the digest model is shown when each question went out. Before, a question that never went out could be marked answered by an unrelated message.
- **One unanswered message stands while someone sleeps.** While the person is asleep or away (quiet hours, or an away situation since they last wrote) and a message she wrote first is unanswered, she writes nothing new on top; and never a second message about the same thing (by the node it is about) until they answer. Refusals say why (`away_unanswered`, `already_unanswered`).
- **Refused actions are not proposed again and again.** The next decision steps see the actions refused lately with their reasons, and the same action on the same target refused for a reason that cannot change (wrong type, unknown node, already delivered or offered, …) is refused at once when proposed again within a day (`repeated_refusal`), without being queued again.
- A promise she makes in a reply without recording it is now recorded for her by code, as her own commitment to the person she was talking to (the same way `promise_add` keeps it, so an equal open promise is never recorded twice). Before, the chat model was asked in an extra call to record it, which some models (Gemma) never did, so promises went unrecorded. The "promise not recorded" alert now means the recording itself failed.
- Her mood no longer sticks. The inner state no longer tells her "Your mood: …" from the label of her own last message, which made the same tone (often teasing) repeat turn after turn; each reply's mood is read fresh from the reply itself.
- The mood of a reply from a `post_classify` model (Gemma) is labelled after the reply has gone out, so the label never delays it (it took up to several seconds before). The label is stored on the message once known. A message from a model that should tag its mood (`inline`) but wrote no tag is labelled the same way after delivery (a streamed one goes without, as before). Code-chosen expressions follow the mood known when the reply goes out, so a reply labelled after delivery gets none.

## [0.28.1] - 2026-12-28

### Fixed

- A message she starts herself to the owner alone counts as the owner's turn: in it she can search and read X, draw and download, as when the owner asks. Before, those tools were refused there, so she could not look something up while writing to the owner. In messages to anyone else they stay refused.

## [0.28.0] - 2026-12-28

Contract **2.36.0** (additions only). New migrations 0051 (X) and 0052 (music) run at the first start.

### Upgrade notes

- **Everything new is off by default**: the current config loads as it is and nothing changes until you switch a feature on. Back up first as usual (`sudo yukictl backup`); migrations 0051 (X reading, `api_calls`) and 0052 (music play counts) run by themselves at the first start.
- **New keys, each only for the feature that uses it** (in `/etc/yuki/env`, then restart): `X_BEARER_TOKEN` (reading X: the bearer token of an X developer app, pay-per-use), `DEEPGRAM_API_KEY` (streaming listening), `DASHSCOPE_API_KEY` (streaming speech, Alibaba Model Studio), `LASTFM_API_KEY` (your music). Without them the features stay missing or, for voice, everything goes through the LLM provider as before. `yukictl doctor` checks the voice keys once a vendor is chosen.
- **Switches** (web Settings or config): `x.enabled` with `x.handle` (and `x.monthly_usd_cap`, default 10 USD; `x.opt_out` for authors who do not want to be read); `voice.stt.provider: deepgram` and `voice.tts.provider: dashscope` (with `voice.session_cap_usd`, default 2 USD per call); `discord.voice.enabled` with at least one entry in `discord.voice.channels` (a private channel needs its `audience`; a public one needs `output_guard.ngram: true`), and `summoners`, `listen_to` (default `owner_only`) as you like; `music.enabled` with `music.lastfm_user` (connect Spotify or your player to Last.fm first).
- **Discord voice:** give the bot the **View Channel**, **Connect** and **Speak** permissions on the voice channels it may join (re-invite it or set them on the channels). The voice states intent is not privileged: nothing to change in the developer portal. **FFmpeg** is needed on the server only for the MP3 fallback (speech through the LLM provider instead of DashScope's raw PCM): `sudo apt install ffmpeg`.
- **Node.js:** `@discordjs/voice` needs Node 22.12 or newer; the installer already sets up Node 24 and the release tree is built for linux-x64 (glibc), which includes the prebuilt DAVE encryption module. Keep the server's Node 24 up to date (`sudo apt upgrade nodejs`).
- yuki-web: the admin needs a release that accepts contract 2.36.0 (additions only; `^2.35.0` does).

### Added

- **Reading X (read-only, off by default).** A new `x` section and capability (`reading X`) with the developer app's bearer token from `X_BEARER_TOKEN`. Every `x.poll_minutes` (30, never in quiet hours) the X sense reads posts that mention her and replies to her posts (`since_id`, deduplicated by post id) and hands each new one to her mind as a percept of the public lane `x:<handle>`: one episode per post, no person, no identity, so nothing on X carries owner authority. The loop gets one stimulus naming the mentions that wait (ids only); when she decides to answer one, it becomes a content item of kind `reply` (source `x_mention`, the post as target URL), drafted and checked like any post, which you approve and post by hand. Nothing is ever posted, liked, followed or sent.
- Tools `x_search`, `x_read` and `x_my_posts` (her background runs and your own turns): public posts with their numbers, wrapped as untrusted data. A reply draft gets the post it answers as a stranger's untrusted words, never as her own thoughts. Nothing in the core can post, like or follow on X.
- The public numbers of published items with an X URL (views, likes, reposts, replies, quotes, bookmarks) are read every `x.metrics_hours` and shown with the publication (`publications[].metrics` in the content API): audience data for you, never fed into her habits, opinions or persona.
- Deleted posts: read-in posts are checked again every `x.recheck_hours`, and a read that finds one gone removes it at once: its text is dropped, its episode is removed from her mind and an unfinished reply draft to it fails. Text is kept `x.retention_days` (30) at most; when it is dropped, the episode holding it leaves her mind too, and adding someone to `x.opt_out` later also removes what was read from them before (an all-digit entry matches a user id or a handle). Authors on `x.opt_out` (ids or handles) are never read into her mind or answered; posts read before they were added are removed.
- Costs: every X request is recorded in a new `api_calls` table with its estimate (resources × `x.unit_prices`), counts toward the daily budget (shown as `x` in its breakdown; a spent day stops reading whatever `llm.budget.on_exceeded` says, since X has no cheaper fallback) and stops at `x.monthly_usd_cap` (10 USD, calendar month): the ability then shows as degraded, the activity log gets `x_cap_reached` and the attention list a `budget:x_month` item.
- `/fronts` lists the X sense (`@handle`, last poll, mentions waiting, a detail such as `monthly cap reached` or `quiet hours`).
- **Streaming voice: first audio about 1.5–2.5 s after someone stops speaking.** Voice is only ears and mouth; the core writes every word. Listening with Deepgram Flux (`voice.stt.provider: deepgram`, key `DEEPGRAM_API_KEY`): words while someone speaks and a model-decided end of turn, no fixed silence wait. Speaking with Alibaba Model Studio's realtime WebSocket (`voice.tts.provider: dashscope`, key `DASHSCOPE_API_KEY`, region endpoint configurable), keeping her voice `longanhuan_v3.1`: each checked clause goes to the vendor as it is written and its audio plays while the rest is still being written. Without the keys (the default) everything goes through the LLM provider as before.
- Voice lanes (`discord:voice:<guild>:<channel>`): a speaker's finished turn becomes a speech message with the `voice` policy (no aggregation wait, lean context, clause-checked streaming); someone speaking over her stops synthesis and playback at once, and only the clauses she reached are stored. A speech connection is opened ahead when someone starts speaking. Optional pre-recorded acknowledgement clip when no audio is ready in time (`voice.ack_after_ms`, `voice.ack_clip`; off by default; never counted as said).
- A live cost meter per voice session: every second heard and character spoken is counted as it happens, and the session stops at `voice.session_cap_usd` (2) or the moment the day's budget is spent (in a voice channel she then leaves, on every call). A listening connection the vendor closes is replaced at the next words. Every use is recorded in `llm_calls` with its cost (speech per reply from the vendor's reported tokens, listening per turn by streamed seconds).
- New config: `voice.session_cap_usd`, `voice.ack_after_ms`, `voice.ack_clip`, `voice.chars_per_second`, `voice.output`, `voice.tts.provider`, `voice.tts.dashscope.*`, `voice.stt.provider`, `voice.stt.deepgram.*`. `yukictl doctor` checks the vendor keys when a vendor is chosen.
- **Discord voice channels** (`discord.voice`, off by default). She joins a configured voice channel when the owner or a summoner sends `!voice join [channel id]` (in a DM or a configured channel; without an id, the channel they are in), or when the owner asks her in a conversation (`voice_join`, `voice_leave`, only on the owner's own turn); `!voice leave` sends her away, `!voice` says where she is, and she leaves on her own after `idle_leave_minutes` without speech. Someone who may not summon her gets no answer.
- Each person she listens to (`listen_to`: `owner_only`, `allowlist` or `everyone_in_channel`) gets their own listening session; their audio is decoded from Discord's Opus straight to the rate the transcriber wants, and each finished turn becomes a speech message in the lane `discord:voice:<guild id>:<channel id>` from them, with the voice channel's visibility (a public channel is public; a private one keeps its audience only while everyone in the room, bots aside, is in that audience: anyone else there hears her, so the room is treated as public, with public context only and the output guard on every clause, even for the owner's own words). Bots, herself and anyone she does not listen to are never decoded or transcribed. A session closes after `speaker_idle_seconds` of silence, so it is not billed while nobody talks. Each call's cost meter starts from zero when she joins; when it stops the call she leaves.
- Her reply is spoken in the voice channel clause by clause as it is written, in the voice of `voice.tts` (raw PCM converted to Discord's 48 kHz stereo; MP3 from the request fallback needs FFmpeg) (a public channel's reply passes the output guard clause by clause before anything is said). When someone she listens to talks over her for `barge_in_ms`, her voice stops at once, the reply is cut, and only what she actually said is stored; the same holds when playback ends early for another reason (she leaves, the speech vendor fails), and a reply of which no audio played stores nothing as said.
- A voice channel has a floor (listening, speaking, idle): while someone is speaking the turn waits for them, the lane answers one person at a time, and with `conversation.mode: group` a voice channel is a room like a group text channel (her name, questions to the room, the same gaps and limits).
- The monitor's fronts list (`GET /api/v1/fronts`) shows `discord_voice`: whether she is connected, the channel, whom she listens to there, the floor and when she last heard someone. Joining, leaving and being talked over go to the activity log (never what was said).
- New dependencies: `@discordjs/voice` (voice connections with DAVE end-to-end encryption, which Discord requires for voice) and `opusscript` (Opus in WebAssembly, no native build). Receiving audio is not documented by Discord: it works per person today but may change.
- **The owner's music (optional, off by default).** Config `music` (`enabled`, `provider: lastfm`, `api_key_env` = `LASTFM_API_KEY`, `lastfm_user`, `poll_minutes` 10, `idle_poll_minutes` 30, `keep_days` 30). With a Last.fm API key and the owner's user name she sees what they listen to: while music plays, one situation in her mind with an end ("listening to … by … since 21:10"), moved on with each track and ended when it stops; an artist new to them or a song played again and again becomes a spark grounded on the owner. No looks in quiet hours; Last.fm calls are free but recorded in `tool_calls` (`lastfm:<method>`), at most 20 a minute, with a pause when Last.fm asks for one.
- Tools `music_now` (what plays now and what was played today; only in a moment with the owner alone), `music_lookup` (an artist or track on Last.fm: tags, a short bio, similar artists) and `music_listen` (what is known about one track: tags and mood words, length, album, what is written about it). She can read about music, not hear it, and gets no lyrics; what Last.fm writes is wrapped as data. A capability module with its introduction; installed as missing when music is on without the key or the user name.
- The music sense shows in `GET /api/v1/fronts` (source `music`) with a short health line, never the track.

### Changed

- Contract 2.36.0: content `source.type` may be `x_mention`; publications may carry `metrics`.
- The daily budget counts paid API reads (X) besides model calls.
- The talk page speaks with the chosen speech vendor and voice (`voice.tts.provider`); transcription of its recordings stays with the LLM provider.
- An act adapter now gets the lane's interrupt, so speech still playing after the reply was written stops at once; lanes are routed to an act by a two-part prefix first (`discord:voice`), then by the first part.
- With music running, the owner's Discord "listening to" goes into the same music item (one item for the same track) and is no longer kept in Discord presence or presence facts, so it never surfaces publicly; listening days and public "listens to" facts kept from before are removed at start. Migration 0052 adds the owner's play counts by the day (`music_plays`, `music_sparks`, `music_state`).

## [0.27.1] - 2026-12-28

### Fixed

- **The anonymized AI analysis export is valid JSON again.** Anonymizing (`yukictl export analysis --anonymize` and the admin download with `anonymize=true`) replaced long digit runs anywhere in the document, so the fraction of a decimal number (`"score":0.7178670000000001`) could turn into `0.id1` and the file no longer parsed. It now rewrites only text: names, person and platform ids and Discord ids inside strings (and ids used as keys) are replaced as before, while numbers and the shape of the document are left exactly as they were.
- **Images sent to a Claude chat model no longer fail the whole reply.** An image is now declared with the type its bytes really are rather than the one its file name suggests (Anthropic rejects a JPEG saved as `.png`, and the reply then fell back to another model). An image Anthropic cannot take (a type it does not support, or over its 5 MB limit) goes to it as the image's description instead; a large photo gets that description made by the vision model when it arrives. Other models still receive the image itself.
- **Provider errors say what went wrong.** When OpenRouter answers only "Provider returned error", the upstream provider's own error (shortened) is now kept in the error message and the log, so a rejected request shows its cause.

## [0.27.0] - 2026-12-28

### Upgrade notes

- **Back up first:** `sudo yukictl backup` (or copy `yuki.db` together with its `-wal` file). At the first start, migrations 0028–0034, 0040 and 0050 run by themselves (under a second): they copy promises, threads, facts, curiosities, notes, person pages, unshared share items and people into the mind; the old rows stay. There is no way back except the backup.
- No key is required and none was removed: the current config loads as it is. Worth setting (web Settings): `llm.budget.daily_usd` (about 1.5), `llm.budget.inner_life_share` (0.3), `llm.budget.on_exceeded: pause_slow_loop`; the chat model (`llm.roles.chat`, e.g. the Haiku-class model the background uses, with the cheaper model as fallback); `content.enabled` (on by default: up to 3 ideas a day, $0.5 per item); `tools.image.enabled` (off by default; drawing needs it) and `tools.media` limits; `orchestrator.proactive_min_gap_minutes` (default now 180); `loop.*` (night slowdown, episode retention).
- `yukictl web enable` and `yukictl update` install yuki-web 0.20.0 (new admin: Live, Mind, People, Content, Health, the "needs you" drawer, the AI analysis export).
- Watch in the first days: steps per day (`/health/activity`), cost by purpose, self-initiated messages per day, `mind_gave_up` / `mind_not_retried` in the activity log, reply speed.

**Yuki 2: one mind, one loop, many senses.** Everything with a lifecycle (promises, finished work, situations in people's lives, facts, questions, her abilities and what she lacks) lives in one mind; one cognitive loop decides what she does about each thing that happens; every reply is written from one State block; and everything she can do is a capability module, introduced to her once. Contract **2.35.0** (additions only: the admin web needs a yuki-web release that accepts 2.35.0). New migrations 0028–0034, 0040 and 0050 run at the first start; the old stores stay where they are.

### Added

- **One mind.** Her mind now holds everything that has a lifecycle, not only her own questions and ideas: what she promised someone (commitments), finished work waiting to be handed over, situations in people's lives with their times, facts about people and her picture of each person, questions she wants to ask, research results, her abilities with how they have been going, what she lacks, episodes of what she heard, content items, and one anchor per person. Each kind moves only along its own allowed steps (a commitment goes open → in progress → waiting → fulfilled → delivered → closed, or dropped or merged).
- Existing promises (with their due times and waiting state), threads (with their end times), facts about people, curiosities, notes, her notes about herself, person pages and unshared share items are copied into the mind once, one for one, with the same id, text and visibility. Until the old tools are retired, every new or changed entry in the old stores is copied into the mind as well, and forgetting an entry removes its copy with all its history. A mirrored entry whose new label shares nobody with its node's label leaves the node's label and text as they were (`label_kept`).
- Recording a commitment that is already known (also in other words, also when the work is done but not handed over) does not create a second one; fulfilling a commitment records the finished work, links it, and closes what was waiting on it; handing it over is recorded with the message. A question still pending is not asked twice.
- Where things stand with a person, where she stands herself, what changed since a time, and what matters most right now (how recently something was on her mind, how close it is to the conversation, how urgent it is, whether it comes from a person rather than only from reading) are read from the mind for one audience at a time; private items never reach another audience, and a link between items whose audiences share nobody is refused. Mind nodes get their own vectors (job `mind_node_vectors`) for that relevance.
- **One cognitive loop.** Everything that should make her think (a conversation that paused, a finished job, a deadline, a wake she set herself, a rejected action, an answer from the owner) becomes a stimulus in one queue, in priority order P0–P3, kept across restarts. Stimuli merge only when key and label are equal, so one person's private details never ride along in another compartment's step; a stimulus stays stored until it was handled (one in progress when the process stopped runs again after the restart), and one held back for later waits again in place. Each stimulus gets one decision step (utility model) over the part of her mind that matters now; it returns actions keyed by mind node: `deliver`, `reach_out`, `ask_owner`, `research`, `commitment_step`, `project_step`, `content_step`, `habit`, `draw`, `write`, `rest`, `wake_at`.
- Code checks every action (quiet hours, a running activity, an active conversation, the budget, visibility per compartment) and sends a rejected one back to her with its reason: nothing is dropped silently. Without a time it may run again it waits at least `loop.reject_backoff_minutes` (20); a refusal that waiting cannot change (quiet mode, a person who takes no messages) is logged, not retried. Chains of rejections stop at `loop.chain_depth_max`; `wake_at` stays within `loop.wake_min_minutes`–`loop.wake_max_minutes`, and a later wake keeps the sooner one (`wake_kept`) unless she asks to move it (`replace: true`, `wake_moved`).
- A self-initiated message can carry no one else's private matters: the loop writes first to a person only from a moment that is public or already shared with them, the request names only things that person may see (written by code, never the loop's own words) and carries the stricter of both labels. Finished work always wins over a plain check-in: a reach-out to someone with a deliverable waiting becomes a delivery carrying it. Outreach gains the kinds `deliver` (the finished work itself, title and text) and `ask` (the question for the owner and why); voicelab situations can use both.
- The loop counts its decision steps per local day (step log lines, the activity log, the loop status and `GET /api/v1/health/activity`) and slows down at night (`loop.night_slowdown`): during quiet hours only urgent deadlines and the owner's stimuli run, and the idle wake waits for the morning. A stimulus whose step failed every retry raises an activity log alert (`mind_gave_up`), and a commitment it was about shows in the owner's attention list.
- Background jobs the loop starts come back to her as a `job_result` when they end (done, failed, expired in the queue, or lost in a restart). Outgoing requests whose fate never came back are forgotten after a day; the step log (table `mind_steps`) is kept `loop.steps_keep_days` (30). Public channel messages in one lane within ten minutes form one episode; public episodes are pruned after `loop.episodes.public_keep_days` (14), private ones after `loop.episodes.private_keep_days` (0: kept).
- Config `loop` (`enabled`, wake range, idle wake, chain depth, queue size, digest delay, default situation horizon, working set size, backoff, night slowdown, retention) and `loop.kinds.<kind>` (`normal` / `slow` with `min_gap_minutes` / `muted`): the owner's say per kind, a setting instead of a cap in code.
- **Turn digest.** About three minutes after a conversation pauses, one cheap call writes what is going on in the person's life as situations with an end (two hours when no end was said, marked estimated) and what she promised as commitments; a message to them waits until the situation is over, then she can follow up. Each lane's digest starts after the last message the previous one read; times said in the conversation count from its last message; a situation said again is updated instead of written twice; a failed digest is tried again later.
- **Promises get done in the background.** A step on a promise works on the promise itself: one background run with the promise, who it is for and when it is due, the background tools (web, notes, content, pictures when set up), in the promise's own compartment, budget-guarded and recorded. A new promise (her own `promise_add`, or one the digest found) and a promise an answer opened again get a stimulus at once, so the work starts early instead of at the due time; a step on a promise already done is turned down (`not_open`).
- `commitment_fulfil` (`id`, `title`, `body`): she finishes promised work with the result itself; it is kept as finished work linked to the promise, and her loop hands it over. In chat only the owner's own turn may use it (the work then counts as given in that reply). `commitment_update` marks a promise in progress or waiting; `promise_done` with a `result` does the same as `commitment_fulfil`.
- `ask_owner`: she can ask the owner something only they can answer or give, with why she asks and which promise it blocks; the promise waits, the loop sends the question, and the owner's answer (matched in the DM by the turn digest, or given with the admin action `ask_answer`) opens the promise again and it is worked on at once. A question already waiting is not asked again; no daily cap.
- **One State block for every reply:** what she promised and its state (finished work shown with its content until it is given), work not yet handed over, questions she is waiting on, what is going on with the person ("going on now", "upcoming", "already happened"), what happened since they last talked, her own focus, results and failures, and what she can do in this conversation (the rest she hands to her background self). Code reconciles it first (replaced and finished lines hidden, one line per promise, one time per deadline, every time relative with the local clock) and checks every item against who will read it. `context.state_block: false` switches back to the older context.
- Reply budgets around the State: about 12k tokens (20k at most), a byte-stable cached core, at least 5k tokens of verbatim conversation (the previous session's last 20 messages when it is under 36 hours old), her impression of the person in 500 tokens, and recall only when the turn asks for memory.
- A short reading of the turn before a private reply (one utility-model call, budget-guarded): what was said literally, negations and corrections kept, which State items it is about, the times it names worked out, and whether older memories are needed. It starts at once beside the turn's other preparation and has a hard limit (`context.comprehension_timeout_ms`, 1800); past it the reply is written without it. Public conversations never run it.
- **Senses and acts.** Every message, presence change and reaction is also a normalized percept on one bus; sense and act adapter interfaces are ready for new inputs (Twitch, vision, voice). Per-sense policies in `orchestrator.sources`: the talk page gathers a turn for 300 ms and voice for 0 ms (Discord keeps its window), an optional rate per minute, a guard and a context profile.
- **Streamed replies.** A reply can be streamed as it is written (text in clauses, the leading mood tag as a mood signal, never as text); `orchestrator.sources.<sense>.stream` turns it on per sense (on for the talk page and voice; Discord still gets whole messages). On the talk page it arrives clause by clause (`event: delta`, then the whole reply as a `message` with the same id). Before a clause leaves, code checks it: the run's label must still fit the audience, the front's content filter must pass it, and a public audience also gets the output guard over everything said so far. The checks run as a pipeline (clauses still leave in order); a clause that fails ends the reply there, and when the whole reply is held at the end after pieces were shown, the page gets a `retract` event and removes them. An interrupt cuts a stream off and only the delivered part counts as said.
- **Capability modules.** Everything she can do is grouped into modules (notes, the web, memory, people, promises and reminders, reaching people, the content hub, drawing pictures, herself, the shell). Each says in plain words what it is for and how to use it; when a module is new or its version changes she gets an introduction once, and her mind keeps a node per ability with how it has been going. Tool guidance is built from the installed modules, with the rule that saying she will do something means calling the tool in the same turn.
- The same tools in every lane, except for safety and privacy: the shell and her own tools only in the owner's DM, tools that write something public not in private moments. What a lane cannot do is told to her in an "abilities" line, with the advice to hand it on as a promise.
- She learns from tool outcomes: the same failure twice within seven days marks the ability as failing (three successes in a row clear it); a tool that does not exist or a request no tool can take is recorded as something she lacks (a made-up tool name only as `tool:unknown`, its hash in the logs), and when that keeps blocking a promise she asks the owner for it. What her mind keeps about a failure is built from the error code only.
- **Drawing** (`image_generate`, `tools.image`, off by default): a picture from an image-capable OpenRouter model (default `google/gemini-2.5-flash-image`, about 4 cents a picture) through the same budget guard and cost records as every model call, saved in her workspace `media/` folder under the label of the moment it was made. Turned on, it needs the LLM provider's key; otherwise the ability shows as missing.
- **Downloading** (`download`, `tools.download`): a picture, clip, sound, PDF or text file from the web into her `media/` folder, with the same address rules as `web_fetch` (every redirect checked), allowed types only and a size cap; errors reach her in plain words built from the error code.
- `image_generate` and `download` run in a conversation only on the owner's own turn (anyone else in a channel, stream chat, web talk, voice or their DM is refused); her background runs may use them. Config `tools.media`: `images_per_day` (30), `downloads_per_day` (100), `max_folder_mb` (500), checked before any money is spent. The daemon creates the `media/` folder at start.
- `my_mind` and `task_status`: read-only views of her own mind (focus, results, gaps, abilities) and of where her promises to the person she talks to stand.
- **Content hub.** Her posts, threads and replies for X and the video items of productions live in one place, as content items of her mind. She drafts from public material only (the item, the public mind nodes it comes from, `formats.yaml`, `mode-social.md`; web search and page reading to get facts right), each version is checked (filter profile `social_x`, the private-text guard, at most 280 characters per post) and revised by her up to `content.max_self_revisions`, then it waits for the owner. The owner approves exactly the version shown (bound to its SHA-256 hash; refused when the text, title, pitch or picture brief repeats private words, or a post is too long), posts it by hand and records the URL. Any change after approval revokes it. Nothing is published by her.
- Tools `content_list`, `content_view`, `content_propose` and `content_draft`. In chat they answer only the owner: in the owner's DM (an owner request goes straight to drafting and stays private until approved) or in a public channel (it starts public). On her own, an idea needs a public moment and a project or curiosity it comes from. In the owner's DM the inner state names the content hub; outreach gains the kind `content`. Config `content`: `enabled`, `ideas_per_day` (3), `max_waiting` (5), `max_usd_per_item` (0.5), `max_self_revisions` (2), `check_minutes` (10).
- `GET /api/v1/content`, `GET /api/v1/content/{id}` and the admin actions `content_new`, `content_decide`, `content_approve`, `content_edit`, `content_publish` (`yukictl content apply … --json`); `yukictl content` lists the hub.
- **Monitor API for the one mind.** `GET /api/v1/mind/state` (the last State block per lane and person as the model saw it, with rank scores and left-out items), `/mind/steps`, `/mind/stimuli` (the queue and her next wake), `/mind/capabilities` (abilities with ok/fail counts, and her gaps), `/mind/nodes`, `/people/{id}/now`, `/fronts` (her senses), `/conversations` (active ones in the last 15 minutes), `/attention` (everything that needs the owner), `/health/activity` (steps and model calls per hour, runs and failures per job, the last doctor check, today's step count) and `/live/stream` (one live timeline). Every read takes `audience` (`public`, a person, or an id without a colon: a person or a talk session) to show only what that audience may see. Parts that do not run here answer empty but valid documents.
- What the admin web needs besides ids: `/status.initiative` says whether her own initiative is paused (and until when, for a timed pause) and whether she is quiet (the daemon's mode or a timed quiet); State items, step stimuli, working sets and actions carry the `type` and `title` of each node id (null when the audience may not see it); `/conversations` items carry their last messages (`recent`, each through the audience); capabilities and gaps say whether they wait for the owner (`needsDecision`); `/mind/nodes` items name the statuses the owner may move them to (`allowed`).
- Admin actions `mind_transition`, `capability_decide`, `ask_answer` and `mode_set`, run as `yukictl mind apply … --json`: move a mind node, answer her question, grant or decline what she lacks, set the startup mode (only that restarts the daemon), pause her initiative (optionally for `minutes`) or make her quiet for a while. The running daemon follows a pause or quiet at its next step and it ends by itself; an answer reaches the running loop within a minute. Replies to people go on.
- **AI-analysis export.** `yukictl export analysis --from … [--to …] [--anonymize] [--out …]` and `GET /api/v1/export/analysis` write one JSON bundle with a README for an AI reader: settings and versions, her mind at the start and the end, every step, the State blocks as sent, conversations, commitment and deliverable lifecycles, capability outcomes and gaps, asks, costs, and KPIs computed by code. Owner only, written 0600; `--anonymize` replaces person ids, names (also as the start of inflected words, in any script), every platform id and lane handles with stable placeholders.
- `GET /api/v1/people` gives each person's live mind nodes by type (`liveNodes`); mind node types and edge kinds in the contract schemas follow the full list; the run trace can record the State block a run was given.
- `persona/stage.yaml` and the stage profile accept any expression name the avatar model carries (up to 64 characters), a list of up to 16 clips per background behavior, and the gestures `cheer` and `tease`.
- Images in earlier messages show their one-line caption (`[image: …]`) instead of a bare `[image]`.

### Changed

- Self-initiated messages no longer wait inside the orchestrator: its gates turn a request down with the reason and when it could go, and the loop decides again then.
- Safer defaults for her own initiative: at least 180 minutes between two self-initiated messages to one person (`orchestrator.proactive_min_gap_minutes`, was 60), a wake she sets herself at least 20 minutes away (`loop.wake_min_minutes`, was 10), and chains of rejected actions stop after 2 (`loop.chain_depth_max`, was 3). The example configuration pauses background work when the daily budget is spent (`llm.budget.on_exceeded: pause_slow_loop`); replies go on.
- Her inner life's daily upkeep (open questions' itch fading, thoughts older than `mind.thoughts.keep_days` deleted, waiting opinion cascades) runs from the nightly job instead of the thought tick.
- `!pause slow` in the owner's DM pauses the cognitive loop too.
- The example configurations use the Haiku-class model for replies and her own first messages (its mood comes inline, so no separate mood call delays the delivery), with Gemma 4 31B as the fallback.
- The talk page answers faster: a message is gathered for 300 ms instead of 4 s.
- The State block replaces Today, the separate promise and thread lists, "You and …" and "About you lately" in replies.
- A new persona epoch archives only her own inner life (questions, opinions, projects, habits, sparks, notes, results); what concerns people, copies of old entries and content items stay.
- The thought tick and a project step propose a `content_idea` instead of a video idea. Existing open video ideas and every production became content items; `GET /api/v1/mind/ideas` and the listing of `GET /api/v1/productions` still work and are marked deprecated.
- Mind node types and edge kinds are checked by the code instead of the database (tables rebuilt without the lists; every row kept); the text index of the mind is touched only when a title or text changes. A mind undo refuses events of content items. Admin content actions never restart the daemon.
- Loop steps and digests are filed as decision and memory lines in the activity log, not as alerts.

### Fixed

- `forget` reaches her mind: nodes about the person who asks (episodes, finished work, situations, promises, questions, facts) go with their events, links, people, references, vectors and index entries; thoughts and loop steps that named them read `[forgotten]`; State blocks that named a forgotten node are handed out redacted in the monitor and the analysis export.
- The phase of mind nodes that existed before (an answered question or curiosity, a recorded episode) matches what the code sets.
- An ability installed as missing (drawing without `tools.image`) becomes available once it is set up, instead of keeping the old status.

### Removed

- The scheduled drivers of her behaviour: the mind tick cron, the outreach check and the heartbeat's outreach run, the promise check, the productions and content crons, the every-minute runner poll and the orchestrator's per-person deferral timers. The loop does their work; their config keys are still accepted but start nothing.

## [0.26.2] - 2026-12-27

### Added

- `notes_list` lists her notes: the files and folders in her notes folder (relative paths, folders end in `/`, sorted, at most 200 entries), the whole folder or one folder inside it, confined to the notes folder like the other notes tools (symbolic links are left out). It is offered wherever `notes_read` is, research runs included, and the "connect two notes" habit points her to it.
- Thought ticks that do not think (quiet hours, a conversation in the foreground, the daily cap, a thought dropped as a repeat) are counted per day apart from the ticks that do (`skipped` in the mind job's state, `skippedToday` in the "thought tick choice" log line).

### Changed

- She knows her finished work in chat: the person layer also shows the promises to that person she kept in the last 72 hours, with when (`[done 06:00 today]`), and up to three things she kept for them in the share pool and has not told yet ("kept for them, not told yet: …"). Both are read through the audience of the conversation, and what is shown joins the conversation's label like any other item, so another person's promise or a private item never reaches the wrong place.

### Fixed

- A public reply can no longer repeat her private thoughts or the title and text of a private mind node (a question, opinion or note kept for one person): the output guard now compares public outputs against them too, as it did for private memories and messages.
- A tool that fails at once (before it starts its work, for example reading a folder as a note) no longer ends the whole reply or background run: it is a `tool_failed` result she sees and can recover from, like any other tool failure.
- A thought tick that picks an action the menu did not offer is no longer dropped without a trace: it is a warning ("tick action not on the menu", ids only) and `offMenu: true` in the "thought tick choice" log line.
- `notes_read` on a folder answers `is_directory` with what is in the folder, instead of failing unexpectedly.

## [0.26.1] - 2026-12-25

### Fixed

- The blocklist no longer blocks ordinary words through a star term with a doubled letter: a word must repeat each letter at least as often as the term does, also before the star, so `xagg*` matches `xaggle` and `xaaaggle` but no longer `xagly` (repeats were collapsed before comparing, which made the doubled letter count once). Whole-word terms follow the same rule.

### Changed

- `yukictl web enable` and `yukictl update` install yuki-web 0.19.2 (the run page shows her draft before the content filter).

## [0.26.0] - 2026-12-24

Contract **2.33.0** (additions only).

### Added

- Every export (the normal export, the run export and the mind export) names the core release that wrote it (`coreVersion`), and the startup log line carries it too.
- The mind export carries the settings that explain the mind in its range (`settings`: tick cap and budget, tick minutes, web slots, itch threshold, request timeout); numbers and switches only.
- Each thought tick logs what it was shown and what it chose ("thought tick choice": the questions shown, the research offer, the menu, its pick and whether the pick was in the offer, the next plan, the action), ids and codes only.
- The hourly web slot logs every event ("web slot": taken, done, given back, interrupted by a restart).
- A failed write-back of a research run is an alert in the activity log (`mind_write_failed`) instead of going unseen.

### Changed

- The heartbeat balance counts the outreach checks apart (`counts.outreach`): they run on their own clock and do no work of hers, so they no longer make rest look dominant; the shares are of the other heartbeats.
- `llm.request_timeout_ms` must be between 5000 and 600000: a stray small number (once an authenticator code typed into the field) would fail every model call at once.

### Fixed

- A research run no longer loses its result when the thought tick made the question private while the run was reading: the result is written back under the question's own label (who may see it never widens).
- A finished research run is no longer thrown away for a too long opinion (cut to 200 characters) or for an opinion id of `null` (taken as none).

## [0.25.5] - 2026-12-24

### Fixed

- Her voice no longer reads stage directions aloud: text between asterisks (`*voice drops, quiet and hollow*`) is left out of the spoken pieces; the written reply keeps it.

## [0.25.4] - 2026-12-24

### Changed

- She knows she has a mind of her own: when the mind is on, her core context says that curiosities, projects and opinions grow in her own time from what she reads and talks about, and that she does not create them in a chat. Handed an idea or a project, she takes it in and says she will think it over, instead of saying she cannot keep it.

### Fixed

- A promise is only what she will do: the promise check no longer takes "you could come up with some options" (asking the person) as her commitment, its follow-up asks her to record only what she promised herself, and `promise_add` says that what the other person will do is a thread to ask about later.
- The same promise is not recorded twice: `promise_add` returns the open promise that already says the same thing.

## [0.25.3] - 2026-12-24

### Changed

- The mood label of a reply (for chat models that do not tag their own mood) is fairer: the labeller now reads the reply as an answer to what the person said, gets a short meaning for each mood, and knows her everyday voice (the persona's `voice.md`). A small jab inside a reply about something else is no longer "teasing", and a reply in only her everyday voice gets no mood, so her face, picture and spoken tone stay at rest. Same single call, same cost.

## [0.25.2] - 2026-12-24

### Changed

- Replies go out sooner: the check for a promise she made without recording it now runs after the reply has gone out, not before, since it never changes the reply. The person no longer waits for it (0.2–0.9 s, and 1–2 s more when it asks her to record the promise). Its verdict still lands in the trace.

## [0.25.1] - 2026-12-24

### Upgrade notes

- Installs yuki-web 0.19.1 (password managers keep out of the Settings fields).
- `voice.tts.instructions` is gone: remove it from the config if you set it. Her speaking style now comes from the reply's mood and the optional persona file `speech.yaml`.

### Changed

- Her spoken replies sound the way they feel: every piece is said with the reply's mood (teasing: smug and drawn-out; sad: quiet and slow; …), from built-in neutral tones per mood with the optional persona file `speech.yaml` over them (`base`: her voice in general; `moods`: a line for any of the 14 moods). Read for every piece, so an edit counts without a restart.

### Removed

- `voice.tts.instructions` (one fixed style for every line), replaced by the mood-based style above.

## [0.25.0] - 2026-12-24

### Upgrade notes

- Her voice is off until you turn it on: `voice.tts.enabled` and `voice.stt.enabled` (web Settings), and pick a voice in `voice.tts.voice` from the model's voice list. The talk page needs yuki-public-web 0.2.0 for it.

### Added

- Her voice (`voice`, off by default): text to speech and speech to text through the LLM provider, for every place that speaks or listens. On the talk page her replies can be spoken (`voice.tts`, default model `qwen/qwen-audio-3.1-tts-flash`, the voice, speed and a style instruction configurable): a reply is split at sentence ends and the first sentence is spoken while the next is made, so speech starts after about one sentence. Only her own replies on that person's page are spoken, by their id; the text never comes from the page. The page's microphone is transcribed (`voice.stt`, default `openai/whisper-large-v3-turbo`), limited per session and in length, and not kept. Every call is recorded with its cost (roles `tts`, `stt`) and stops when the day's budget is spent. **Contract 2.32.0:** `GET /talk/voice`, `POST /talk/speech` (audio), `POST /talk/transcribe`, and `speech.parts` on her talk messages.
- Pictures on the talk page: a message may carry pictures (`images` on `POST /talk/messages`, text optional with a picture), checked like Discord ones (the bytes must really be an image type `perception.allowed_mime` allows, within `perception.max_image_bytes` and `max_images_per_turn`), kept privately for that person, and seen by her the same way. Talk messages show how many pictures came with them (`images`).

## [0.24.1] - 2026-12-24

### Fixed

- She no longer sends someone off who is not leaving. The closing classifier now reads each line with its local time and the time now, and its rules say that telling when you slept or woke up ("I fell asleep at 2am" in the morning), being in bed or relaxing while still chatting, a thanks, or something that starts only later is not leaving; when unsure, the person stays. A real closing turn still gets a short, warm reply with no new topic, but she answers what they said instead of telling them to rest or get going.
- Two of her own messages hours apart (a late-night reply, then a morning opener she wrote first) no longer merge into one message in the conversation history: a note between them says no reply came in between and when the later one was written.

## [0.24.0] - 2026-12-24

### Added

- A person's private lanes as one conversation (`context.merge_private_lanes`, on by default, 6 hours): when she answers in someone's Discord DM or on their talk page, the conversation history also holds that person's messages from their other private lane of the last few hours, in time order, each line marked with where it was said (`[Discord DM · 21:40]`, `[web · 21:52]`). A conversation started in the DM goes on on the talk page and back. Only lanes private to that one person are merged (never a public channel, another person or a line meant for several people); replies still go where the message came from. The trace lists the merged lanes (`merged_lane:<count>`) and their messages (`merged_message`).

## [0.23.0] - 2026-12-23

### Upgrade notes

- Install yuki-web 0.19.0 (`yukictl update` does it). It adds the Talk sessions page.
- The talk page is off unless you turn it on (`talk.enabled`). To use it, run yuki-public-web 0.1.0 (a separate app, e.g. in Docker on another host), give both the same `YUKI_TALK_TOKEN` (here in `/etc/yuki/env`), set `talk.public_url`, `talk.listen` and `talk.discord_login`, and allow only the app's host to reach the talk listener's port.
- Optional: copy `persona/stage.yaml` into your persona (or create it in the persona editor) to tune the avatar's body language.

### Added

- The talk page: a front for a separate public web app (yuki-public-web) where people log in with Discord, write to her and her avatar answers. Each person talks in a lane of their own (`web:talk:<person id>`), private to them like a DM from them, and is answered through the same path (content filter profile `web_chat`, budget, traces). Her shell and user tools are offered to no one there. Only the owner's own lane runs as the owner. Off by default: `talk.enabled`, `talk.listen` (the talk listener's `host`, `port` 8792, `rate_limit_per_minute` 600, `max_streams` 32), `talk.token_env` (`YUKI_TALK_TOKEN`), `talk.discord_login` (empty), `public_url`, `messages_per_minute` (10 per session), `max_message_chars` (2000) and `history_limit` (50).
- Discord login, the only way onto the talk page: only a Discord id in `talk.discord_login` gets in (OAuth, scope `identify`), as the person that Discord account is: the owner as the owner, in the owner's own lane; someone she knows from Discord as themselves; anyone else as a new person under their Discord name, the same way a first Discord message makes one. The talk app passes the visitor's access token on; the core asks Discord itself who it is (one answer for anyone not listed; refused logins are limited). The access token is never stored or logged; only the hash of a session token is (migration 0027). A session ends when its id leaves the list (after the restart that applies the config) or when it is ended: `yukictl talk sessions`, `talk revoke <session id>`, or the web platform's admin request `talk_revoke`.
- Stage signals for an avatar: a hub turns what really happens in a conversation into signals for a renderer: listening when a message arrives, thinking while the run works (reading while a web tool runs), speaking with the reply's mood and expression for as long as the reply takes to say, then settling and idle; asleep during quiet hours. While a background job reads the web or writes a note, every page shows her reading or writing: only that kind, never what or where. Signals of a conversation go only to its own page, never anything of another one.
- `persona/stage.yaml` (optional, owner-only, edited in the web persona editor): her avatar's body language: a baseline (face, posture, tempo, blinking, gesture rate, how fast a mood fades), a look per mood, gesture chances and cooldowns, background behaviors, the model's animation clip for each (`clips`), and sleep. Without it the built-in lazy, smug defaults apply; an invalid file is refused by the persona checks.
- API (contract 2.31.0, additive): the `/api/v1/talk/` routes are served only by a talk listener of their own (`talk.listen`), which may listen on a private network address (e.g. this host's Tailscale IP) for a talk app on another host; it takes only the talk app's own token (`talk.token_env`) and serves nothing else, and the main API never serves the talk routes; every one but the Discord login also needs a session token in `x-talk-session`, which decides who talks. `POST /talk/login/discord` (a Discord login opens a session for a listed id), `GET /talk/session`, `POST /talk/messages` (202; 429 past the session's rate), `GET /talk/stream` (SSE: `message` and `stage` events), `GET /talk/history`, `GET /talk/stage-profile`; for the owner `GET /api/v1/talk-sessions` (no tokens). New schemas `talk-message`, `talk-history`, `talk-message-params`, `talk-accepted`, `talk-discord-login-params`, `talk-logged-in`, `talk-session`, `talk-stream-event`, `stage-profile`, `talk-sessions`, `talk-revoke-params`; admin action `talk_revoke`. The error codes gain `forbidden`, `no_session` and `not_allowed`.

### Fixed

- A background job that used no tool (most outreach checks find nothing to do) no longer writes a `today` line. Those "outreach hour: no tool used, nothing read or written" lines filled the day's lines in her context and became "On your mind today", pushing out what she really did.

## [0.22.0] - 2026-12-22

### Upgrade notes

- Remove `slowloop.scheduler` and the `slowloop.heartbeat` keys `cron`, `roam_probability`, `roam_min_gap_hours`, `enforce_roam_gap` and `inner_probability` from your config (the web Settings page or `sudoedit /etc/yuki/config.yaml`); `yukictl doctor` lists any that are left. A config still using the old key names listed under Removed no longer loads: rename them first.
- Install yuki-web 0.18.0 (`sudo yukictl update` does it) for the run export and the new Analysis page.

### Added

- The analysis shows where her mind goes and what reaches her replies, from stored data only, keeping what was in the context apart from influence: `influence` (when measuring the thought and the context's mind nodes started, notes she opened in a chat, the mind nodes that reached the most replies), `lifecycle` (curiosities created, answered, dropped and merged per day, open ones at each day's end and by age, never researched, research outcomes), `thoughtDays` and `topicDays` (topic spread of thoughts and research per day), `opinions` (stored opinions with every statement, its reason and run, and their Timeline entries) and `health` (failed background runs, interrupted runs and dropped jobs per day). What was not recorded yet is null, never 0. `yukictl analyze` prints them. Each delivered reply built with the inner state now also records the mind nodes whose content reached its context (`mind_exposure.node_ids_json`; the mind export's `exposures` gain `nodeIds`).
- Vectors of her thoughts and opinion statements for measuring (with semantic recall): a `mind_vectors` job every 5 minutes embeds new ones and back-fills older ones in batches of up to 200 until it catches up (purpose `mind_vectors` in `llm_calls`, within the budget guard); a reply's vector is kept from the similarity call it already makes, or embedded once she has opinion vectors. Nothing she thinks, believes or says is decided by them. The analysis gains candidates for review, never counted as influence: replies close to the finding or the thought they carried, replies close to an earlier opinion statement, and thoughts that build on an earlier one (related, not a repeat), plus what the measuring costs per day (`influence.vectorCost`).
- Owner labels on influence candidates: `uses`, `no` or `unsure` through the admin request `influence_label` (or `yukictl mind label <kind> <run id> <item id> <label>`), kept per kind (finding, thought, opinion). Only `uses` is confirmed influence. The analysis counts the labels per kind and shows how reliable each similarity band has been against them (`influence.reliability`). Labels change nothing about her. Contract 2.30.0.
- One run as a download: `GET /api/v1/runs/{id}/export` gives the run as its page shows it and its activity log lines as one gzip JSON, with `trace=true` its full trace and with `conversation=true` the conversation of its lane around it (the 40 messages up to the end of the run and the 10 after). For looking at one reply without a day's export. Contract 2.28.0.
- The contracts are frozen for the 2.x line: `docs/contracts/frozen.json` keeps the shape of every schema and API operation as of contract 2.27.0, and a test fails when a change would break a client written against it (a field or operation removed, a response field that may now be missing or of another type, a request field that becomes required or accepts less). Responses may still gain fields and enum values, and requests optional fields. `pnpm contracts:freeze` starts the baseline of a new major version.

### Fixed

- Her latest thought reaches her replies again: it was shown only when newer than the day's last `today` line, and background jobs write one every time they run (the outreach check every half hour), so the inner state almost never carried it. A thought of the last three hours is now shown even after a later today line.

### Removed

- **Breaking (config):** the hourly heartbeat loop and its switch. One scheduler runs her work: the thought tick starts it and the outreach and promise checks are scheduled duties; without the mind only the duties run. `slowloop.scheduler` and the hourly loop's `slowloop.heartbeat` keys (`cron`, `roam_probability`, `roam_min_gap_hours`, `enforce_roam_gap`, `inner_probability`) are dropped while loading with a deprecation notice (`yukictl doctor`, the web Settings page): remove them.
- **Breaking (config):** old key names are no longer read: `naplo` (now `activity_log`), `discord.naplo_channel_id` (now `discord.log_channel_id`), `discord.allowed_users` (now `discord.dm.allowlist`), `slowloop.heartbeat.initiative_probability` and `mind.research.extra_per_day`. A config still using them no longer loads; `yukictl doctor` names the key.

## [0.21.0] - 2026-12-22

### Added

- Whether her mind reaches her replies: every delivered reply built with the inner state is recorded (`mind_exposure`: the run, the thought and the finding it showed, ids only) and, with semantic recall, how close the reply came to each (cosine similarity, one embeddings call per reply, recorded in `llm_calls` as `mind_impact`). `yukictl analyze`, `GET /api/v1/analysis` and the mind export gain `impact`: replies with the inner state, how many carried a thought (how many different ones) or a finding, the similarity median and spread, and the closest five with their run ids to read in the trace. The export lists every such reply (`exposures`). A rough measure: a reply can use a thought in other words, or not at all. Rows are kept as long as thoughts (`mind.thoughts.keep_days`). Contract 2.27.0.

### Fixed

- One note, one node: a research run that reports its note as `notes/…` (as the notes tool answers) and another that reports the same file without the prefix no longer make two notes in the mind; the path is kept relative to the notes folder. A research run on a topic she already wrote about is told which notes she has (up to three) and asked to add to one instead of starting a new file on the same subject.
- Presence sparks no longer pile up: a new one (someone started listening to another artist, say) replaces the same person's open presence spark, which fades unanswered.

## [0.20.0] - 2026-12-22

### Security

- The web can no longer change the hosts a secret is sent to: `llm.base_url`, `embeddings.base_url` and a restic target's `repository` join the keys that change only on the server, so a web session (or someone holding it) cannot point the API keys or the rest-server credentials at another host.
- `forget` with the owner's reach (anything, about anyone) works only in the owner's own DM. In a channel the owner forgets like anyone else (entries about themselves), because a room turn can carry other people's lines.
- A group room turn with lines of more than one person, and a turn nobody asked for (a lull, a silence, a continuation), has no author: tools that act for the person asking (forget, reminders they requested) do not treat it as anyone's request. Channel initiatives no longer run in the owner's name.
- `!presence` cannot be used to spam: repeating the current setting gets no reply, and confirmations to one person are at least a minute apart. An opt-out always takes effect at once, reply or not.

### Added

- `yukictl status` (`--json`): one short, read-only look at the installation: version and service state, mode, today's spend against the daily budget (and the inner life's share), when someone last wrote to her and when she last wrote, the mind (ticks today, open curiosities), the last backup per restic target, and which optional features are on (semantic recall with its vector count, presence, web, group channels). No message or memory content.

- Presence for someone the conversation names: when a message names a person (by name or first name) whose Discord presence she sees, that presence is shown to her too, so "what is Taylor up to?" gets a real answer. Only for people doing something now and who have not turned it off (`!presence off`); Discord presence is public to the server anyway.

- Group channels keep their room across a restart: the first time a group room is used after a start it is rebuilt from its stored messages of the active window (who wrote when, and her replies as turns), so the minimum gap, the turns per 10 minutes and fairness hold, and she does not jump into a busy room as if it were new. Nothing more is kept than before (who and when, no text).

- The output guard's meaning check (`output_guard.semantic`, on by default where semantic recall has its key): after the word-sequence check, each sentence of a public output (and the whole) is compared in meaning with her private memories, and one at or above `threshold` (0.82) holds it, so a private fact retold in other words does not reach a public channel either. One embeddings call per public output; it keeps running after the day's budget is spent for as long as replies do (not with `on_exceeded: stop`), still recorded with its cost, so a spent budget does not switch the check off. When the embeddings endpoint fails the output passes with a warning in the log, since the word check has already run. The held activity log line names which check held it (`layer: ngram | semantic`) and the memory ids, never the text.

## [0.19.1] - 2026-12-21

### Fixed

- Presence: what members were already playing, streaming or listening to is read at login (and when she joins a server). Discord only sends a presence update on a change, so after every restart she knew nothing about anyone until their activity changed. The log gets one line at login with the number of servers and of members with an activity (never who or what), so it is easy to see whether presence data reaches her.

## [0.19.0] - 2026-12-21

### Added

- Presence awareness (`discord.presence.enabled`, off by default; needs the presence and members intents in the Discord Developer Portal): what members are playing, streaming or listening to is held in memory without times, and its block is blanked in stored traces. For people she knows (`discord.presence.remember`: at least `min_messages` messages from them, or a page about them) it is also remembered by the day, never with times (`presence_days`, kept `keep_days`, 30), summed up as public facts once seen on `fact_after_days` days ("plays Hades (seen on 5 of the last 30 days)"), and something new for them becomes a weak spark her mind may follow up. The log gets an hourly count of updates, never what anyone does. She sees it for the people in a group-channel room turn and for the owner in the owner's DM, and may mention it lightly when it fits, never durations or lists. Anyone can type `!presence off` (or `on`) in a channel or a DM, even one she does not answer: it is handled before anything else, never reaches a model, gets a fixed reply (activity log `presence_setting`), and deletes what was remembered about them.
- Channel proactivity (`discord.channels[].proactive`, off by default): every 15 minutes a channel that allows it and has been silent for `after_silence_minutes` gets a message of hers with `probability`, and her last message there that nobody answered for `continuation_after_minutes` gets one follow-up (never a second until someone else writes). Code checks quiet hours, the quiet mode, a conversation going on, `min_gap_minutes` and `max_per_day`; she writes to the room, in the channel's persona mode, and may decide to write nothing. Every decision is an activity log line (`channel_initiative`: trigger, outcome, rule).
- Group conversation mode per channel (`discord.channels[].conversation.mode: group`; default `addressed`, as before). The room is the unit of attention: messages from everyone in the aggregation window become one room turn with each speaker's lines. Code decides whether she joins: a mention, a reply to her or her name (`aliases` add names) always; a question to the room nobody answered; a topic she might add to (one cheap utility check, `room_check`); and once when a busy room goes quiet (`lull_after_seconds`). Gates before any model call: `min_gap_seconds` and `max_turns_per_10min` (a gated mention waits for the gap, the rest stays context). Fairness: after `fairness_last_turns` turns to the same person while others write, that person's chatter starts no turn and she turns to the room. She replies to the room, uses a reply reference only for a direct mention, never opens threads, and an invitation to move to DMs is removed from her reply. Each decision is an activity log line (`room_decision`: trigger and gate, never the text).
- Persona modes: an owner-only `mode-<name>.md` in the persona (edited in the web persona editor) is a register layered after her character, for example a livelier `stream` or a calmer `casual` one; `mode-<name>.examples.md` replaces the style examples in that mode, and `expressions.yaml` `modes.<name>` changes the expression pools. A channel picks one with `discord.channels[].persona_mode`; each mode keeps its own stable prompt core. Voicelab situations can set `persona_mode`. A mode without its file is the base persona (with a warning at start).

## [0.18.0] - 2026-12-21

### Added

- Semantic recall: her memories (notes, journal, facts, threads, segments, lessons, what she found out about herself) are turned into vectors by an OpenAI-compatible embeddings endpoint (`embeddings.*`, default `text-embedding-3-small` at 512 dimensions), a batch every 10 minutes, and each chat turn's text too, so recall finds what was meant and not only the same words. A memory found both ways ranks highest. Vectors are compared only for memories the audience may see, so a private memory never comes up in a public turn. Every embedding call is recorded in `llm_calls` (role `embedding`) with its cost and stops when the day's budget is spent. Without the key (`OPENAI_API_KEY` by default) recall uses words only, as before.

### Upgrade notes

- For semantic recall add `OPENAI_API_KEY=…` to `/etc/yuki/env` and restart; existing memories are embedded over the next hours (100 every 10 minutes, `embeddings.index_batch`).

## [0.17.0] - 2026-12-21

### Added

- One output content filter for everything she sends: chat replies and her own messages as well as video scripts (later voice and stream), driven by data you keep. The blocklist is the owner-only persona file `blocklist.yaml` (`category: [terms]`, edited in the web persona editor, read again when it changes) and is always checked; avoid topics and platform rules are a small model check where a profile asks for it. Each kind of output has a profile (`content_filter.profiles.discord_dm`, `discord_channel`, `video`) with what a hit does: `rewrite` (written again once, told only the category; a second hit sends one of your `content_filter.deflections`), `deflect`, `hold` (nothing goes out, you are told) or `log`. The run trace and the activity log (`content_filter`) keep the front, layer, category and action, never the words. Contract 2.26.0 (additive: the trace's `contentFilter`).
- DM policy: `discord.dm.allowed` is `owner_only`, `allowlist` (you plus `discord.dm.allowlist`) or `everyone`. Someone who may not DM her gets one of your `discord.dm.redirect_lines` (with `{channel}` for `discord.dm.redirect_channel_id`), at most once a day, with no model call; nothing they wrote is stored and no person is created for them.

### Changed

- `content_filter.profiles` covers every kind of output, with `topics` and `on_hit` per profile; the old `profiles.video.platform_rules` keeps working. `content_filter.blocklist_file` is now optional and still read when set.

### Deprecated

- `discord.allowed_users` is read as `discord.dm.allowlist` with `discord.dm.allowed: allowlist` (reported at start and by `yukictl doctor`); move it.

### Upgrade notes

- Move your blocklist into the persona as `blocklist.yaml` (web persona editor), or keep `content_filter.blocklist_file` pointing to the old file.
- A DM from someone not allowed is no longer stored and now gets a redirect line: set `discord.dm.redirect_lines` (and `redirect_channel_id`) in your words.

## [0.16.0] - 2026-12-21

### Added

- One clock and one runner for her own work (`slowloop.scheduler: unified`, the new default). The thought tick (every `mind.tick_minutes`) is the only thing that starts work of her own: besides thinking it is offered a menu built by code (a due habit, an open promise she can act on, an outreach decision, or rest) and may pick one; research, discovery and project steps it picks go to the runner too. The runner runs one background job at a time in priority order (deadlines such as promise steps and the outreach decision, then project steps and productions, then inner life), beside conversations: background work never blocks a reply and a reply never stops background work, and a chat turn is told what she is busy with ("Right now you are also busy with …", naming a private job only in its own compartment) so she can say why she was slow. A job waiting too long is dropped (`job_dropped`). The heartbeat's duties keep running on their own: the outreach decision at most every `slowloop.duties.outreach_check.min_interval_minutes` (30), promise steps hourly. `GET /api/v1/status` shows the scheduler and the runner's queue (`now.scheduler`, `now.queue`). Contract 2.25.0 (additive).
- Habits: her inner time now runs habits, routines kept as data in her mind graph. The old inner activities are the built-in habits, starting from `slowloop.heartbeat.activity_weights` (a weight of 0 starts paused); she can add her own with the new `habit` tool (create, change, pause, resume, drop with a reason; public runs only; only existing tools, never one that messages people; at most `mind.habits.max_active`, 12) or from a thought tick. A due habit is picked by strength, and none takes more than `mind.habits.max_share` (25 %) of the heartbeats of 48 hours. After each run she rates it herself (enjoyed, learned, dull) in a separate call that sees only the habit and what she did, never anyone's replies or reactions; strength follows `0.7·s + 0.3·v`, an own habit below 0.15 after five rated runs ends, built-ins never go below 0.2. Logged as `mind_habit`.
- Sparks: when something does not fit the usual it is logged as a spark in the compartment where it happened: someone writes for the first time, a conversation surprised her (the fact step rates it; 0.7 or more), what she read turned one of her opinions, or the first answer to a message she started on her own was surprised, upset or delighted (a small classification call). The next thought tick asks her whether to do something about it and records the outcome (nothing, a curiosity, a habit, a project, an opinion change), linked to what it led to. A strong spark (0.7+) is logged (`mind_spark`) and makes her look again at what it touches, like a major opinion change. Unanswered sparks fade after two days.
- Undo a change of her mind: `yukictl mind revert <event id>` or the admin request `mind_revert` gives a node its previous values back (a new node is archived); the undo is itself an event. Contract 2.24.0 (additive).
- Short-video productions, up to a reviewed script, started only by the owner. Accepting one of her video ideas creates a production (one per project; a private project can neither pitch an idea nor become a video) that waits until you start it (`yukictl productions start <id>`, or `production_review` with `start`); `yukictl productions new "<title>" --note "<what it is about>"` (admin request `production_new`) starts one on a topic of yours. Her inner life proposes ideas but never researches for a video on its own. Once started she researches it (search and fetch, sources kept with ids), writes a script package in her own voice (narration lines marked fact, interpretation, speculation or joke with their sources; scenes with performance and visual directions; on-screen text; captions) in one of the formats of the new owner-only `persona/formats.yaml`, and the package is checked before you see it: fact lines without a source or that the fact check calls unsupported, the content blocklist, the private-text guard and a topic and platform check send it back to her (at most `productions.max_self_revisions` times, then it fails). Review it with `yukictl productions show <id>` and `yukictl productions review <id> approve|changes|reject [--note …]` or the web (admin request `production_review`). Every state change is logged (`production`, ids and states only); spend per production is capped by `productions.max_usd`. Nothing is produced or published after approval yet.
- `GET /api/v1/productions` and `GET /api/v1/productions/{id}`. Contract 2.23.0 (additive).
- The content filter's first layer: a blocklist file you keep (`content_filter.blocklist_file`, default `/etc/yuki/content-blocklist.txt`, one term per line with `[category]` headers and `word*` prefixes), matched on whole words after folding case, diacritics, common character substitutions and repeated letters. With `content_filter.avoid_topics` and `content_filter.profiles.video.platform_rules` (layer 2) it checks every production script; chat replies are not filtered by it yet.

### Changed

- The hourly heartbeat runs only with `slowloop.scheduler: heartbeat`, kept for one release as a way back; `slowloop.heartbeat.activity_weights` now only sets the built-in habits' starting strengths.
- Thought ticks and research no longer pause while she is in a conversation: `mind.foreground_tick_minutes` now defaults to 20 (her own life goes on beside a chat; 0 still pauses ticks). Production work does not wait for conversations either.

### Upgrade notes

- The unified scheduler is the default: her own work starts from the 20-minute thought tick, the outreach decision runs about every 30 minutes, and background work continues while she talks. To go back to the hourly heartbeat for this release, set `slowloop.scheduler: heartbeat`.
- `persona/formats.yaml` is new and is not installed over an existing persona: create it in the web persona editor (the repository's `persona/formats.yaml` is an example). Without it she picks a free form.
- To use the blocklist, create `/etc/yuki/content-blocklist.txt` (root-owned, readable by yuki). Without it layer 1 blocks nothing.

## [0.15.0] - 2026-12-21

### Added

- Opinions: a research run can state an opinion with a confidence and a reason. It becomes an `opinion` node in her mind graph, linked to the question; a later run revises it and every earlier statement stays in its history with its reason. A major change (a new statement, or confidence moved by `mind.opinion.major_delta`, default 0.3) is logged (`mind_opinion`) and makes her look again at up to `mind.cascade.max_fanout` linked questions, once a day, which may pull at her more or less. Thought ticks see her latest opinions and may nudge one slightly.
- Projects: a thought tick can start a project of her own (title and goal), at most `mind.projects.max_active` at once (default 3). A free web hour with no question ready moves the least recently worked project on, with a dated progress note; projects end as finished or dropped. Logged as `mind_project`.
- Video ideas: she can pitch a project as a short video for her audience (`mind_video_idea`). `GET /api/v1/mind/ideas` lists them; the owner accepts, defers or declines with `yukictl mind idea <id> accept|defer|decline` or the web's admin request `idea_decide`. Nothing is produced automatically.
- `GET /api/v1/mind/timeline`: the major changes of her mind with what and why (new opinions and projects, opinions that changed a lot, finished projects, video ideas and decisions, research outcomes). Contract 2.22.0 (additive).
- Person pages: for each person (and compartment) she keeps a short page in her own words: who they are to her, shared topics, running jokes, ongoing stories, things she wants to ask, how they like to talk. The nightly run updates it (`person_page_update`, memory kind `person_page`); running jokes, stories and questions leave only as resolved or faded, with the reason kept in the revision. The page is the first thing in the person part of every turn with them; a public turn only ever sees the public page.
- Activity threads: a thread can be a time-bound activity with an estimated end (`ends_at`), from a conversation (segment close) or `remember`. While it runs, self-initiated messages to that person wait until it ends (activity log rule `activity_running`) and the heartbeat does not offer them; afterwards a follow-up on it comes first ("how was the movie?"). Turns see an activity as running or ended.
- `GET /api/v1/people/{id}` returns her pages about the person; memory items carry `endsAt`. Contract 2.21.0 (additive). Voicelab situations can carry `person_page` and `threads` (with `ends_at`).

- A read-only analysis of her inner life over a range of local days (at most 31): `GET /api/v1/analysis?from=…&to=…` and `yukictl analyze [--from …] [--to …] [--json]` (default the last 7 days; a readable summary with warnings first). Per day: thoughts facing outward and inward, thought ticks, research and discovery runs, web slots used and broken off, heartbeats by kind, inner-life spend against its cap and total spend. Research topics with their share and the share about herself; thoughts that repeat recent ones (by the rumination guard's own rule) with the longest run and example clusters; curiosities opened, answered, dropped, merged and linked; promises created, closed, dropped and open. Warnings computed by code, each with a plain sentence and its numbers: one topic above `mind.boredom.max_topic_share`, inward days, three or more repeating thoughts in a row, web slots under- or over-used, the inner-life cap reached, silent days, promises taking a third of the heartbeats, runs left interrupted. It changes nothing she does. Contract 2.20.0 (additive).
- Backups keep each restic target's last problem (when, which step, the error code and message), and a later success does not clear it: `GET /api/v1/backup` (`targets[].lastProblem`, clipped like the errors) and `yukictl backup status` show it, so a failure followed by a good manual backup stays visible.
- `yukictl doctor` checks that each restic target answers: a read-only `restic cat config` run as yuki with `/etc/yuki/env` (15 s limit), reported as ok or the error code (`unreachable`, `not_initialized`, `restic_failed`) with a short reason; a warning instead when the environment is not available to the doctor. `yukictl backup ping [<target>] [--json]` runs the same check by hand.

### Changed

- The heartbeat balance log and the web slot log keep about a month of entries (750 each, up from 72 and 100) so the analysis can count them; only the last day is used for decisions, as before. Days before a log reaches back show no counts.
- A restic call that times out is reported as `unreachable` with the time limit, not as a generic failure.

## [0.14.0] - 2026-12-21

### Upgrade notes

- The shell and her own tools now run only in your own DM. If you used them in a channel or relied on the heartbeat running a tool, ask in the DM instead.

### Added

- Weekly merge proposals for the web: `GET /api/v1/merges` (open by default, `status=all` for every one) with both entries as they are now, and the admin requests `merge_apply` / `merge_reject` (`{ id }`); root runs `yukictl merges apply | reject <id> --json` as yuki. `yukictl merges` gained `--json` for one proposal.
- The doctor from the web: the admin request `doctor_run` runs the same checks as `sudo yukictl doctor` as root and returns each with its detail (`checks`). Contract 2.19.0 (additive).

### Changed

- The shell runs only in the owner's own DM. Background runs (heartbeat, research, nightly) are no longer offered `shell` or `tools_reload`, since they read web pages on their own; in a channel the shell is refused even when the owner asks, since its output would be posted there. Her own tools (`run_user_tool`) and `tools_reload` follow the same rule: they run code as the shell does.

### Fixed

- Captions of text-heavy images (a screenshot of a page full of text) no longer fail: the vision reply has room for the description and a short excerpt of the visible text (at most 400 characters) instead of being cut off mid-JSON.

## [0.13.0] - 2026-12-21

### Added

- Config from the web: `GET /api/v1/config` (the file and its hash, the parsed config, its JSON Schema with each key's meaning, the keys the web may not change, and which environment variables are set, never their values) and the admin requests `config_apply` (changes to keys, or a whole file) and `config_rollback` (TOTP). Root checks the file with the daemon's own loader, refuses a stale base (`stale`), an invalid value (`invalid_config`, with the paths), a read-only key (`read_only_key`: paths, the API address and token variable, `web.*`, `owner.person_id`, every `*_env`) and a secret-looking value (`secret_value`), saves the live file (last 50), installs the new one, restarts the daemon and waits up to 60 s for it; when it does not come back, the saved file goes back (`rolled_back`). Changes are spliced into the text, so comments, key order and layout stay. Contract 2.17.0 (additive).

- `yukictl backup check` and `yukictl backup restore-test` run the repository check and the restore test now, with the same activity log lines as the scheduled ones. From the web they are admin requests `backup_check` and `backup_restore_test` (root runs them as yuki in the background, one backup step at a time). Contract 2.16.0 (additive).

## [0.12.2] - 2026-12-21

### Fixed

- A failed backup, repository check or restore test is now an activity log line of the backup category (so the Backup page's history shows it, with its code) and still goes to the alerts channel. Before, it was only an alert and the history never said why a backup failed. Earlier failure lines are moved to the backup category on update (nothing is sent again).
- The repository check and the restore test with no restic target configured report `no targets` instead of `ok`.
- A restic repository that cannot be reached (connection refused, timed out, no route, unknown host) fails with the code `unreachable`; restic words it like a missing repository, so it was reported as `not_initialized`.
- Log lines of a failed backup target, a failed Discord publish, a failed reminder delivery and a failed model attempt carry the error text as `error`; it was a second `msg` key, which JSON readers drop.

## [0.12.1] - 2026-12-21

### Upgrade notes

- `mind.research.extra_per_day` is no longer used: remove it from `/etc/yuki/config.yaml` (an old config still loads; `yukictl doctor` and the daemon log say so). The web reading is now set by `mind.research.web_slots_per_day` (10 by default).
- This update is still installed by the previous daemon, which does not wait for running jobs when it stops; from this release on, stops and updates let a running job finish (up to `slowloop.shutdown_grace_seconds`).

### Added

- One web slot per clock hour: at most one web-using run (research or a discovery roam) per hour, whoever starts it, at most `mind.research.web_slots_per_day` (10) a day, none in quiet hours. When the slot is free a thought tick is offered the three itchiest questions that fit the variety rules and picks one with a one-line reason (kept as a thought); without a pick the itchiest runs. Ticks read the slot in plain words ("no web this hour; next web hour at 13:00") and may plan a question for the next one. A heartbeat roam hour whose slot is taken reflects without web tools.
- Rumination guard: a thought that repeats her recent ones is not kept and the tick is asked once for something different (or rests). Questions about herself stay within `mind.curiosities.self_share` (20 %) of the open ones; beyond it a new one merges into the closest. A thought about how she handles her own questions spawns no new question.
- Thought ticks lean outward (the world, people, what she read); each thought records whether it turned outward or inward, and mostly inward recent thoughts ask the next tick to look outward.
- A new question is linked (`related_to`) to the node it is most related to, so the mind grows as a network.
- `GET /api/v1/status` → `mind`: the hourly web slot and the outward/inward balance of the last 24 hours of thoughts; thoughts carry `facing`; mind export nodes carry `itch` and `itchAtStart`. Contract 2.15.0 (additive).
- `slowloop.shutdown_grace_seconds` (60): on a stop or restart, running background jobs get this long to finish; no new one starts meanwhile.

### Changed

- The installer stops the daemon before it restarts the shell, browser and egress services, so a job finishing during the stop still has them.

### Removed

- `mind.research.extra_per_day`: replaced by the hourly web slot. An old config with it still loads (a deprecation notice says to remove it).

### Fixed

- A restart during a background run (an update from the web) no longer leaves the run "running" forever and the day's research used up: on start, such runs end as `interrupted`, use up nothing, and the question being researched is planned for the next web slot.
- After an update from the web (or a rollback), the server stamps the versions installed now on its release list within a minute, so the Update page stops offering the release just installed.

## [0.12.0] - 2026-12-21

### Upgrade notes

- `sudo yukictl update` (or the Update button). It brings yuki-web 0.10.0 with the mind export (Mind page → Export, or the Export page's Mind card): everything the mind did between two days, for analysis.
- **Contract 2.14.0** (additive).

### Added

- **Mind export (contract 2.14.0, additive):** `GET /api/v1/mind/export?from=&to=` downloads what her mind did in a range of local days as one gzip JSON file (schema `mind-export`; same day validation and limits as `/export`, private content with its labels): the graph at the start and at the end of the range, every node created or touched with its full record, its events and its score (itch) over time, links created, the raw event log, thoughts, the runs that worked on the mind (research and heartbeat runs, with the curiosity, research outcome, tools, models, tokens and cost), thought ticks and inner-life spend per day with the day's cap, and counts (nodes by type and status, created, answered, dropped, research outcomes, follow-ups, thoughts, cost). Two exports of the same data are identical apart from `generatedAt`.
- `yukictl mind export [--from <day>] [--to <day>] [--out <file>]` writes the same document from the same code (gzip; plain JSON when `--out` ends with `.json`; 0600).

## [0.11.0] - 2026-12-20

### Upgrade notes

- `sudo yukictl update` (or the Update button). It brings yuki-web 0.9.0: the rest of the new console (Heartbeats, Promises, Costs, Persona, Voicelab, Backup, Update, Jobs, Logs, Export, Account, phone layout), the People and Memory pages, global search in ⌘K, names on runs, "right now" on the Overview, counts, and memory revert from the web.
- **Contract 2.13.0** (additive).

### Added

- **API (contract 2.13.0):** `GET /api/v1/promises` gives each promise the run that made it (`runId`) and lists `recentlyClosed` (closed or dropped in the last 7 days, schema `closed-promise`); `GET /api/v1/costs` adds `byOrigin` (spend per day split into inner life, upkeep and chat); the status budget adds `innerLife` (today's inner-life spend and its cap).
- **API (contract 2.13.0, additive):** `GET /api/v1/memories` (full-text search with `q`, else newest first; filters `kind`, `person`, `status`; deleted entries never listed) and `GET /api/v1/memories/{id}` (the entry and its revisions, newest first); schemas `memory-item`, `memory-detail`.
- **Memory revert from the web:** the admin action `memory_revert` (`{ id, rev }`, schema `memory-revert-params`) runs `yukictl memory revert` as yuki. The revert is itself a new revision (reason "reverted to rev N by the owner") and a `memory_reverted` activity log line (ids only). New admin result codes `unknown_memory` and `memory_failed` (a refusal of the memory store carries its code in the message).
- **API:** `GET /api/v1/people` (every person, the most recent DM first, with effective outreach, last DM, last message, counts of open threads, promises, curiosities, facts and mind nodes) and `GET /api/v1/people/{id}` (their open threads, promises with state and staleness, curiosity memories, newest 50 facts, mind nodes and last 20 turns, each item labelled); schemas `person-summary`, `person-detail`.
- **API:** `GET /api/v1/search?q=&limit=`: one search over people, memories, messages, promises, runs and mind nodes, grouped, each group best match first (default 5 per group), every hit with its label; schema `search-result`.
- **API:** `GET /api/v1/turns/stats` (how many turns match the filters of `/turns`, by kind and outcome, and their model cost) and `GET /api/v1/activity-log/stats` (lines per category for the filters of `/activity-log`); schemas `turn-stats`, `activity-log-stats`.
- **API:** `GET /api/v1/activity-log` takes `person`: lines of a run about them, in their DM, or naming them.
- **API:** `GET /api/v1/status` carries `now`: runs in flight (lane, kind, since), lanes with a message in the last day, the background job the scheduler is running (`jobRunning`), and the curiosity a research run is working on (`research`, recorded by the mind loop in its job state while the run is in flight).
- **API:** turn summaries (and run details) carry `personName`, the person's display name.
- `yukictl memory search <text> [--kind] [--person] [--json]`, `yukictl memory show <id> [--json]` (with revisions) and `yukictl memory revert <id> <rev> [--json]`.

### Changed

- A lesson (or a journal lessons / how-I-changed entry) is never reverted to an older content that leaves out one of its statements, from the web or `yukictl memory revert`: lessons only ever grow (`rewrite_loses_lessons`).

## [0.10.5] - 2026-12-20

### Upgrade notes

- `sudo yukictl update` (or the Update button). It brings yuki-web 0.8.0, the new console look: a grouped sidebar with badges, an alert strip when something is wrong, ⌘K, a redesigned Overview, Runs with a run drawer (the whole row opens it) and a run page that tells the run in order, and an Activity feed by day.

### Changed

- The web platform release installed with this core is yuki-web 0.8.0.

## [0.10.4] - 2026-12-20

### Upgrade notes

- `sudo yukictl update` (or the Update button). It brings yuki-web 0.7.3: the Mind graph keeps its dots on open, links end on the nodes, the layout settles and stops, the camera moves smoothly and nodes can be dragged.

### Changed

- The web platform release installed with this core is yuki-web 0.7.3.

### Fixed

- A research run that put its note's file path where the answer goes ("research/tides.md") stored the path as the curiosity's answer; the path is now kept as the linked note, and the run is asked for the answer in its own words.

## [0.10.3] - 2026-12-20

### Upgrade notes

- `sudo yukictl update` (or the Update button). It brings yuki-web 0.7.2: on the Mind page the hovered or selected node gets a dark label instead of a white box, and the toolbar controls match the design.

### Changed

- The web platform release installed with this core is yuki-web 0.7.2.

## [0.10.2] - 2026-12-20

### Upgrade notes

- `sudo yukictl update` (or the Update button). It brings yuki-web 0.7.1: the Mind page in its new look, with the stage always dark, a lone node visible, the full text in the details and the itch history drawn from the first point.

### Changed

- The web platform release installed with this core is yuki-web 0.7.1.

## [0.10.1] - 2026-12-20

### Upgrade notes

- `sudo yukictl update` (or the Update button). Nothing to configure.

### Changed

- **Mind-loop research runs never get the shell.** They read arbitrary web pages on their own several times a day, so an extra research run is offered only `web_search`, `web_fetch`, `notes_read` and `notes_write` (any other call is refused), and a heartbeat hour spent on research has no `shell`, `run_user_tool` or `tools_reload`. Something that needs a script becomes a note or a question for a run that has the shell (your DM and the other slow-loop runs keep it). New agent option `onlyTools`.
- The installer no longer falls back to building the git clone when the release download fails (that was for the time the repository was private): it stops with a clear message; `--from-source` still builds a checkout on purpose.

## [0.10.0] - 2026-12-20

### Upgrade notes

- `sudo yukictl update` (or the Update button). It brings yuki-web 0.7.0 with the Mind page: her mind as a live graph, the thought stream, replay and node details.
- The mind loop starts on its own (`mind.enabled: true`); its chat lines stay off until you set `mind.inner_state: true`. It may use up to 30 % of the daily budget (`llm.budget.inner_life_share`). To keep it off for now: `mind: { enabled: false }`.

### Added

- **The mind loop** (phase 1): her own open questions, short thoughts between conversations, and research when a question itches enough. It is a background layer: conversations and live fronts always come first.
  - **Curiosities** are nodes of a mind graph (migration 16: `mind_nodes`, `mind_edges`, an append-only `mind_events` log with every change and its previous values, `thoughts`). Each has an **itch** (0–1) that rises with surprise, fades by `mind.itch.decay_per_day` and drops when answered; answered questions may spawn follow-ups. At most `mind.curiosities.max_open` per compartment. Her existing own `curiosity` memories move into the graph once; a person's "question to ask" stays in the Person layer.
  - **Thought ticks** every `mind.tick_minutes` (20), outside quiet hours, on the utility model: one or two sentences into the thought stream, itch changes, a new question, or a research request. Hard caps `mind.tick.daily_usd` (0.20) and `mind.tick.max_per_day` (60). Ticks think in public by default; only the tick after a DM conversation ends sees its gist, and what it writes stays private to that person.
  - **Foreground pauses the inner life:** while she took part in a lane within `mind.foreground_minutes` (15) or a turn is running, ticks wait (`foreground_tick_minutes: 0`) and so does research. Strangers chatting in a channel without her never count.
  - **Research runs:** a question at `mind.research.itch_threshold` (0.6) is researched by the heartbeat or by an extra run (at most `extra_per_day`, 3). The outcome updates it (answered, progress, no progress), adds follow-ups and the note it wrote, and keeps an opinion as a `self` memory. **Boredom:** three runs without progress drop it, and no topic takes more than 40 % of the research of 48 hours.
  - **The heartbeat's roam hour becomes mind work:** research the readiest question, or a discovery roam (at least 1 in 5) that ends with new questions.
  - **Budget share:** the inner life (ticks, research, heartbeats) uses at most `llm.budget.inner_life_share` (0.3) of the day's budget; then it stops, replies go on (`llm_calls.inner_life`).
  - **Private research keeps names out of searches:** `web_search` in a private background run first passes a utility check, and a query naming a person or carrying personal details is refused (`personal_query`).
  - **Persona epochs** archive her mind too (curiosities about a person stay), and thoughts from before an epoch are never shown again; revert restores them.
  - **Chat inner state** can show her latest thought ("On your mind now") and a recent finding ("Lately"), behind `mind.inner_state` (**off by default**).
  - **API (contract 2.12.0):** `GET /api/v1/mind/graph` (now, or `to` a past time rebuilt from the event log), `/mind/events`, `/mind/stream` (SSE), `/mind/nodes/{id}` (history, links, thoughts, runs with cost), `/mind/thoughts`; schemas `mind-graph`, `mind-event`, `mind-node-detail`, `thought`.
  - `yukictl mind [status] | curiosities | thoughts [n] | show <id>`.
  - Activity log lines `mind research` (outcome, node, tools used) and `mind tick cap`.

## [0.9.0] - 2026-12-20

### Upgrade notes

- `sudo yukictl update` (or the Update button). It brings yuki-web 0.6.0 with the Promises page (close or drop open promises) and the heartbeat balance warning.
- After the update, check the open promises (`sudo yukictl promise list`, or the Promises page): close or drop any that only you could move and that you no longer want. The defaults for `slowloop.promises` and `slowloop.heartbeat.imbalance_warn_share` need no config change.

### Added

- Promise states: a promise can wait on someone else (`waiting_on_other`) and have a due time. New tool `promise_update` (mark it waiting or open again, set a due time, keep it, or drop it when the person says so); `promise_add` takes `waiting_on_other` and `due`. The states live in a new table (migration 15), beside the memory.
- A promise that has made no progress for `slowloop.promises.stale_days` (default 3) is marked in the next conversation with its person: she asks once whether to keep or drop it, and is not reminded again for another such period.
- `yukictl promise list | done <id> | drop <id>`: the open promises with their person, state, due time and staleness; close one as done or drop it (archived, never deleted), each with an activity log line.
- `yukictl heartbeats`: the last 24 hours of heartbeats by kind (promise, roam, inner, rest). When one kind takes more than `slowloop.heartbeat.imbalance_warn_share` (default 0.7), the activity log gets an alert once a day, `GET /api/v1/status` reports it under `heartbeat`, and `yukictl doctor` warns (a warning, never a failure).
- Promises from the web: `GET /api/v1/promises` and the admin actions `promise_close` / `promise_drop`, which root runs as `yukictl promise done | drop` as yuki (no daemon restart). **Contract 2.11.0**: route `listPromises`, schemas `open-promises` and `promise-action-params`, status field `heartbeat`, codes `unknown_promise`, `promise_failed`.

### Fixed

- A promise that only the person could move (for example one waiting on their decision) took every heartbeat for days, so Yuki stopped roaming, read nothing and had nothing to share. A heartbeat now works only on a promise she can act on now (not waiting on someone else, its due time reached), at most once per promise every `slowloop.promises.heartbeat_gap_hours` (default 6), and promise heartbeats stay within about `slowloop.promises.heartbeat_max_share` (default 0.34) of the last 24 hours' heartbeats. When a promise heartbeat finds it cannot act, it marks the promise waiting instead of leaving it open.
- A promise that took a roam hour no longer counts as a roam, so the roam gap does not start from it.

## [0.8.0] - 2026-12-19

### Upgrade notes

- `sudo yukictl update` (or the Update button). It brings yuki-web 0.5.0 with the Backup page: the backup state and Back up now, without SSH.

### Added

- Backups from the web: `GET /api/v1/backup` (last run, the local copy, the scheduled jobs, and per restic target the last snapshot, check and restore test; repository addresses left out) and the admin action `backup_run`, which root runs as `yukictl backup run` as yuki with the env file in the background (unit `yuki-backup`; `busy` while one runs; no daemon restart). **Contract 2.10.0**: route `getBackup`, schema `backup-status`, action `backup_run`, code `backup_failed`.
- A backup run by hand (`yukictl backup run`, or from the web) writes the same activity log lines as the scheduled one.

## [0.7.0] - 2026-12-19

### Upgrade notes

- `sudo yukictl update` (or the Update button). It brings yuki-web 0.4.0 with the Clean start tab and the persona's name in the web.
- The persona's name now comes from the first heading of `character.md` (`# Name`). Check that your `character.md` starts with one: without it the daemon keeps running as Yuki and raises a `persona_name_missing` alert, and the next web edit is refused until you add it.
- Web edits now check `style-examples.md`: every `##` section must be a `them:` / `me:` dialogue or a NOT LIKE THIS / LIKE THIS pair.
- For a new persona: save it in the web editor first (the daemon restarts with the new name), then start the clean start on the Persona page's Clean start tab.

### Added

- **Dialogue style examples:** a `style-examples.md` section can be a short dialogue of `them:` and `me:` lines instead of a NOT LIKE THIS / LIKE THIS pair. A turn gets whole sections, matched on the heading and the other person's lines, rotating between turns. `yukictl persona check` and web edits refuse an empty section, a dialogue with stray lines, or one without `me:`.
- **Persona epochs:** `yukictl persona new-epoch` (and the web's Persona page, with a TOTP code) gives a new persona a clean start. The old persona's own memories (self, journal, lessons, notes, lore, day log, her own curiosities), unused share pool items and her notes folder are archived, never deleted; person facts, threads, promises and the shared history stay. Open sessions close, and her earlier messages then reach the model only as segment summaries. `yukictl persona epochs` lists them and `revert-epoch` (or the web) undoes the active one. One activity log line each.
- `GET /api/v1/status` reports the persona's name and the active epoch. **Contract 2.9.0**: admin actions `persona_epoch_new` and `persona_epoch_revert`, their params schemas, the admin result's `epoch`, codes `no_epoch` and `epoch_failed`, status `persona`.

### Changed

- Archived memories (merged away by the weekly consolidation, or archived by an epoch) are no longer recalled into the context or returned by `memory_search`; they stay in the database and in exports.
- The persona's name comes from the title of `character.md` (`# Name`) instead of being fixed: prompts (summaries, fact extraction, mood, promise and closing checks), speaker labels, situation tags of style examples, and Discord mentions use it. Without a title the daemon keeps running as Yuki and raises a `persona_name_missing` alert; the persona checks refuse such a set, and `persona check` prints the name it found.

## [0.6.0] - 2026-12-18

### Upgrade notes

- `sudo yukictl update` (or the Update button). Nothing else is required. To use the new appearance notes, create `appearance.md` in the web editor's persona page (how Yuki looks, at most 12,000 characters); appearance text in `lore.md` can move there to keep the prompt shorter.

### Added

- Optional `persona/appearance.md`: how Yuki looks. It is not sent with every call: when it has text, the prompt gets one line pointing to the new read-only tool `my_appearance`, available in every run, which reads the file when called (an edit counts at the next call). `yukictl persona check`/`sync` and every web edit check it (at most 12,000 characters, tool names that exist); the web editor lists it and backups include it like every persona file.

### Changed

- Optional persona files (`lore.md`, `voice.md`, `appearance.md`) no longer stop the daemon: one that cannot be read, is not UTF-8, or (`appearance.md`) is too long is left out with its prompt line, a warning is logged and a `persona_file_skipped` alert goes to the activity log, and Yuki keeps running. `yukictl persona check`/`sync` and web edits still refuse such a file. Required files (`character.md`, `rules.md`, `style-examples.md`) still fail hard.

## [0.5.1] - 2026-12-17

### Upgrade notes

- `sudo yukictl update` (or the Update button). This is the update to take from 0.3.x: the release also has everything in 0.4.0 and 0.5.0, see their notes below (for example the `deepseek/deepseek-v4-pro` price).

### Fixed

- Updating from 0.3.x or earlier to 0.4.0 or 0.5.0 failed: the daemon refused to start with `migration … was edited after it was applied`, because 0.4.0 reworded comments in the migration files, and the update was rolled back. The SQL never changed, so the earlier checksums of those files are now accepted and replaced by the current ones.

## [0.5.0] - 2026-12-17

### Upgrade notes

- `sudo yukictl update` (or the Update button). It brings yuki-web 0.3.0 with the Voicelab page and changing the authenticator.
- For a priced estimate of the new `deepseek-pro` variant, add to `llm.prices` in `/etc/yuki/config.yaml`: `deepseek/deepseek-v4-pro: { input_per_mtok: 0.888188, output_per_mtok: 1.5082, cached_input_per_mtok: 0.2 }` (the example config has it). The spend cap of a run uses the cost OpenRouter reports either way.

### Added

- **Voicelab replay.** `yukictl voicelab replay --from "YYYY-MM-DD HH:MM" --to "…"` turns the owner's real DM in that span into situations (owner only, stored privately): each run of owner messages is a turn, with the real history, day lines and person facts that existed before it; what Yuki actually said is shown next to the blind candidates.
- **Voicelab metrics.** `--metrics` (or `yukictl voicelab metrics <run>`): per variant, the average reply length and the share of replies that ask the person about themselves or open a new topic (small utility-model calls, recorded in the run).
- The blind report is also written as `report.json` (labels only). New variant `deepseek-pro` (`deepseek/deepseek-v4-pro`).
- **Voicelab from the web platform.** `voicelab_estimate` and `voicelab_run` requests (a replay span, variants, samples, a spend cap, optionally persona files that replace the live ones for that run only). Root runs them as yuki with the env file (`yukictl voicelab job`): the estimate at once, the run in a `yuki-voicelab` unit with the cap as the run's own budget; the blind report, key and metrics of a finished run go to `/var/lib/yuki-admin/voicelab/<request>/`, readable only by root and the web. Observability contract 2.8.0 (additive: `voicelab-params`, `voicelab-variants`; admin results gain `voicelab`).

## [0.4.0] - 2026-12-15

The first release from the public repository. It is the same code as 0.3.1, without internal design references in code, comments and tests.

### Upgrade notes

- `sudo yukictl update` or the web's Update button, as usual. Nothing to change: the repository keeps its name and address.

## Earlier releases

Releases up to 0.3.1 were made in a private repository; their notes are kept here.

### 0.3.1 - 2026-12-15

#### Upgrade notes

- Install it with the web's Update button (or `sudo yukictl update`). No migration, no config change; yuki-web stays 0.2.0.

#### Fixed

- The installer's empty variable assignments (a shellcheck warning in CI; no change in behaviour).

### 0.3.0 - 2026-12-15

#### Upgrade notes

- `sudo yukictl update` (this one still runs the previous installer, without rollback); it brings yuki-web 0.2.0 with the Update page. From this release on, updates can be started from the web, and `yukictl update` rolls back on a doctor failure.
- The update button's release list is fetched by root: with a private repository, give it a token (`/etc/yuki/github-token`, root:root 0600, or `sudo gh auth login`).

#### Added

- **Updates from the web platform.** Root keeps its own list of core releases (`/var/lib/yuki-admin/releases.json`: notes, whether a tarball is attached, the yuki-web version each pins), refreshed hourly and on request. An `update` request (TOTP-confirmed in yuki-web) is checked against that list and runs `install.sh --update --version <tag>` in a transient `yuki-update` unit; the result carries the steps, the doctor summary and whether it rolled back.
- `yukictl doctor --json` (passed count and failed check names). `GET /api/v1/status` carries the core `version`. Observability contract 2.7.0 (additive: `update-params`, `releases`; admin results gain `running`, `from`, `to`, `steps`, `doctor`, `rolledBack`).

#### Changed

- **`yukictl update` rolls back on failure.** When doctor fails after the update, or the run dies after the new code is installed, yuki-core and yuki-web go back to the previous release and are restarted.

### 0.2.3 - 2026-12-15

#### Upgrade notes

- `sudo yukictl update` (it also brings yuki-web 0.1.1, where the web platform is enabled; or run `sudo yukictl web enable`).
- If you gave the web's user access to `/etc/yuki` by hand (`setfacl -m u:yuki-web:x /etc/yuki`), remove it: `sudo setfacl -x u:yuki-web /etc/yuki`.

#### Added

- `GET /api/v1/persona`: the live persona files with their hashes, read by the daemon (observability contract 2.6.0, `persona.schema.json`).

#### Fixed

- **The web's Persona page works on a server.** yuki-web 0.1.1 (pinned) reads the persona through the API, because its own user cannot enter `/etc/yuki`. No host change or extra permission is needed; `web.env` no longer carries `YUKI_PERSONA_DIR`.

### 0.2.2 - 2026-12-15

#### Upgrade notes

- `sudo yukictl update`. No migration and no config change.
- Web platform: once, `sudo gh auth login` (or `gh auth login` as your user, or a token in `/etc/yuki/github-token`, root:root 0600) if the yuki-web repository is private; then `sudo yukictl web enable` and, the first time, `sudo yukictl web setup`.

#### Changed

- **`yukictl web enable` fetches yuki-web itself.** Each yuki-core release pins the yuki-web release it goes with (`yukiWeb` in `package.json`). `web enable` downloads that release through the GitHub API, verifies the checksum and installs it; `--from <tarball>` stays for offline installs.
  - Private repositories: a token from `/etc/yuki/github-token` (root:root 0600, refused otherwise), root's `gh auth token`, or the sudo user's `gh auth token`, in that order. The token is never printed or logged; without one, a private repository gets a clear message.
  - `yukictl update` updates yuki-web to the pinned release after yuki-core, where the web platform is enabled. No automatic rollback yet.

### 0.2.1 - 2026-12-15

#### Upgrade notes

- `sudo yukictl update`. No migration and no config change. Observability contract 2.5.0 is additive; yuki-web 0.1.0 works with it.

#### Added

- **Unanswered outreach awareness.**
  - The heartbeat sees, per person, her last outreach (kind, when) and whether it is still unanswered.
  - A new outreach sees the messages they have not answered. It refers back to them lightly, with no pressure, or brings something new and acknowledges them. It never acts as if they had not been sent.
  - After two unanswered outreaches in a row to the same person, she does not write to them first again until they write (activity log rule `unanswered`).
  - When the person finally answers, the reply sees those messages, so she neither asks everything again nor ignores them.
  - Voicelab situation `outreach-after-unanswered`.

#### Changed

- **Time grounding.** Every message of the person in context shows its clock time and how long ago it was, computed by code ("[12:52, 17 min ago]"); the current message is marked "now". She no longer estimates elapsed time herself.
- **Stated times become clock times.** When someone says what they will do and when ("brewing coffee in an hour"), the closing classifier gives the minutes (`in_minutes`), and code stores a short-lived thread with the clock time ("Morgan said at 12:52: brewing coffee, around 13:52"), also when they are not leaving. Threads from conversation segments write same-day times as clock times too. Observability contract 2.5.0 (additive: trace `closing.inMinutes`).
- Voicelab situation `in-an-hour-said-15-min-ago`; history items can carry a time (`at`).
- Only messages she wrote first count as unanswered. A reply of hers that the person did not answer is no longer listed.

### 0.2.0 - 2026-12-15

#### Upgrade notes

- `sudo yukictl update`. No migration and no config change is needed; new keys (`context.closing`, `web.*`) have defaults.
- Observability contract 2.4.0 (additive: 2.2.0 trace `closing`, 2.3.0 export, 2.4.0 admin request schemas).
- **Web platform (optional):** download `yuki-web-v0.1.0-linux-x64.tar.gz` and its `.sha256` from the yuki-web releases, then `sudo yukictl web enable --from ./yuki-web-v0.1.0-linux-x64.tar.gz` and `sudo yukictl web setup`. Reach it through an SSH tunnel, a VPN or a TLS reverse proxy (README, Web platform). `sudo yukictl doctor` checks the setup.
- Once you edit the persona in the web, do not `persona sync` an older copy over it; restores come from the backup's `export/persona/`.

#### Added

- **Closing classifier.** On every DM message a small utility-model call decides whether the person is leaving (`context.closing`).
  - It runs alongside the turn's preparation and never holds the reply longer than `timeout_ms` (2.5 s).
  - Leaving: a short, warm reply with no new topic. What they are going off to do ("shower and GTA") is kept as a short-lived thread for a later follow-up.
  - The verdict is in the run's trace (observability contract 2.2.0: optional `closing` in the trace).
- **Day labels in context.** Memories, recalled messages and the previous session show their local day ("yesterday (Sunday)"). Plans and promises carry the day they were said, and episodes their session's day.
- **Export.** `GET /api/v1/export?from=YYYY-MM-DD[&to=…][&traces=true]` downloads a day or up to 31 local days as one gzip JSON file. It holds the activity log, every run with its details, log events, outreach decisions, messages, memories, costs, and traces on request. `yukictl export` writes the same file without the API. Observability contract 2.3.0 adds `export.schema.json`.
- **Web platform support.** `web` config section (`enabled`, `bind`, `port`); `web.enabled` also turns on the read-only API.
  - `sudo yukictl web enable --from <tarball>` installs a yuki-web release next to yuki-core: its own uid, a hardened unit, `/etc/yuki/web.env`, and a contract check.
  - `web setup` and `web reset-password` print a one-time link for the password and TOTP. `web disable` stops it and keeps its data.
  - nftables keeps Yuki's uids away from the API and web ports, and `yukictl doctor` checks it.
- **Persona editing from the web platform.** yuki-web records a persona edit or rollback (TOTP-confirmed) as a request. Root applies it with `yukictl admin process-requests`, started by `yuki-admin.path` and `yuki-admin.timer`, which `web enable` installs.
  - Every request is re-validated: owner, action, parameters, age, not processed before. The request database is read only as a checked copy (no symlink, owned by the web's user).
  - An edit made against files that changed since is refused. The new set must pass `yukictl persona check`.
  - The current set is saved as a history version (the last 50 are kept). A rollback restores a version exactly and is itself saved.
  - Results go to `/var/lib/yuki-admin/results`, the audit to `/var/log/yuki/admin-audit.log`, and a line to the activity log.
  - New config keys `web.data_dir` and `web.admin_dir`. `web.env` now carries `YUKI_ADMIN_DIR` and `YUKI_PERSONA_DIR`.
  - Observability contract 2.4.0 adds `admin-request`, `persona-apply-params`, `persona-rollback-params`, `admin-result` and `persona-history` schemas.
- **The daily backup includes the persona.** The export now carries the live persona files (`persona/`) and, with the web platform on, its saved persona versions (`persona-history/`). A persona edited in the web exists only on the server, so restic snapshots now hold it too.
- Voicelab: situations can give the expected `closing` verdict. The live run checks the classifier against it, and the report shows PASS or FAIL. New situations: `no-self-closing`, `closing-hungarian-goodbye`, `good-night-is-a-title`.

#### Changed

- **The web platform is the place to edit the persona.** README and `yukictl --help` describe `persona sync` for restoring a backup (`<restore dir>/export`) or a server without the web.
- **The API no longer assumes Tailscale.** `observability.api.host` accepts any single IP address of the host (loopback by default, wildcards still refused). `yukictl doctor` warns when it is not loopback. README documents SSH tunnel, VPN and reverse proxy access.

- **Yuki no longer winds a conversation down herself.** Unless the person is leaving, every reply carries the rule: no "I'll let you get back to…", no goodbye of her own.
- **The nightly reflection never denies a DM.** The public side learns how many private conversations there were (counts only, no names or content) and may mention "a chat in DMs" or leave people out.
- **Nightly runs get the compartment's open promises with their ids**, and are asked to close only those. `promise_done` accepts an id written with brackets and, when the id is wrong, lists the open promises that run may close.

#### Removed

- The keyword-based closing detection (replaced by the classifier).

#### Fixed

- Memory dates in context were UTC dates. They are now local days.

### 0.1.7 - 2026-12-14

#### Fixed

- **Yuki reaches out again.** Since 0.1.5 no heartbeat could lead to a self-initiated message. The heartbeat had no outreach decision, and people with no stored `outreach` setting (the owner by default) were never offered for one.

#### Changed

- **Every heartbeat decides whether to write to someone**, whatever the hour's activity (rest included).
  - She sees each person she may write to: how long since they talked, how many open threads she has not followed up, whether something is kept to share, and which kinds are allowed.
  - Her choice (`follow_up`, `check_in`, `ask_opinion`, `share` or none) comes with a reason.
  - Code checks it: quiet hours, a live conversation, the minimum gap and a talk that just ended keep a person off the list. A kind the rules do not allow (a share right after a share, a follow-up with nothing open) becomes a check-in. The orchestrator applies the proactive rules again.
  - Thread and share texts are not shown in the heartbeat. Code attaches them to the message request, so private details stay with the person.
- **Gentle pressure:** from `slowloop.outreach.checkin_after_hours` (default 6) of silence the heartbeat leans towards a check-in, and harder from twice that. It stays her call.
- The activity log's `outreach decision` line shows `outreach`, `none` or `rejected`, with the person, kind, rule, how many people were offered and whether something was kept to share.
- `slowloop.heartbeat.initiative_min_hours` now means: not offered within this many hours after the last DM message.

#### Removed

- `slowloop.heartbeat.initiative_probability`. The random initiative is replaced by her decision. An old config with the key still loads, and the key is reported as deprecated.

#### Upgrade notes

- No migration.
- Remove `initiative_probability` from `/etc/yuki/config.yaml` (optional; until then the daemon log and `yukictl doctor` report it).

### 0.1.6 - 2026-12-14

#### Added

- **`yukictl persona check <path>` and `persona sync <path>`** install your persona from a checkout (`<path>/persona`, or the directory itself).
  - The files are read once and validated like the daemon loads them: required files, `expressions.yaml`, existing tool names.
  - Each change is shown as a diff and installed atomically as `root:root 0644` after a confirmation (`--yes` skips it).
  - Files only on the server are kept.
  - On the server: `sudo yukictl persona sync <checkout>`.
- **Product docs:** `docs/architecture.md` (how it works inside) and `docs/configuration.md` (every setting with its default).
- Voicelab situation `closing-after-the-movie`.

#### Changed

- **Nightly reflection puts people first.**
  - Each conversation of the day is presented on its own (what was shared, plans, how it felt), then her own reading and thinking.
  - The journal entry and the 🌙 paragraph follow the same order.
  - A private moment is reflected only in that person's private compartment, and public moments once, in the public run.
- **Closings stay short.** When the person is leaving (goodbye, going to sleep, starting a movie or a game), Yuki replies briefly and opens no new topic. That turn's inner state leaves out the "on your mind" item.
- **The repository is a product that holds nothing personal:**
  - [README.md](README.md) covers the whole project and replaces `INSTALL.md`, `docs/DEPLOYMENT.md` and `docs/RUNBOOK.md`.
  - The example persona is neutral and is seeded on a fresh install.
  - The voicelab situations are neutral examples in `apps/yukictl/voicelab/`, the new default of `yukictl voicelab`.
  - The example configs use placeholder Discord ids.
  - Tests use invented people.
  - Development notes are no longer part of the repository.
- **Releases:**
  - The version lives in the root `package.json`.
  - The release job refuses a tag that does not match it or has no changelog section.
  - The GitHub release notes are the version's changelog section.

#### Upgrade notes

- No migration.
- Your installed persona is not touched. To install your own from a checkout: `sudo yukictl persona sync <checkout>`, then `sudo systemctl restart yuki-core`.

### 0.1.5 - 2026-12-13

#### Added

- **Expressions:**
  - Kaomoji and emoji come from `persona/expressions.yaml`. Code picks them after the mood, with a probability per mood, never reusing one of the conversation's last 6, at the end or start of the reply.
  - Chat models are told to write none, and any they write are stripped.
  - New `expressions` config; stored on the message; shown in the trace and in voicelab reports.
- **Outreach kinds:**
  - Code picks what a self-initiated message is: a follow-up on something the person mentioned (preferred), a check-in, asking an opinion, or sharing something she found. A share is at most about 1 in 4, and never twice in a row.
  - Roaming keeps items per person in a share pool with `share_later`. They expire after 3 days.
  - Plans a person mentions become expiring threads when a conversation segment closes.
  - New `slowloop.outreach` config.
- Two voicelab outreach situations.
- **Observability contract 2.1.0** (additive): trace field `expression`.

#### Fixed

- **Bursts:** several quick DMs get one reply.
  - The typing hold counts from the latest message, capped by `orchestrator.burst_max_ms`, 60 s from the first.
  - A new message replaces the same person's turn that is still running and has not started sending (`orchestrator.supersede`).
- **Heartbeat:**
  - An open promise's id is part of the task.
  - Private heartbeat runs no longer offer `notes_write`, since notes are public.
  - Heartbeats no longer send messages themselves.

#### Upgrade notes

- Migration 0013 runs on start.
- Copy `persona/expressions.yaml` into `/etc/yuki/persona/` to turn expressions on. The installer never overwrites the persona.

### 0.1.4 - 2026-12-13

#### Changed

- **Grounded slow loop:**
  - The nightly run of each compartment and the reflection paragraph get only what was recorded in the last 24 hours. A compartment with nothing is skipped, and there is no 🌙 paragraph without public material.
  - The heartbeat's "today" line is written by code from the run's tool records. Heartbeat runs no longer have `today_log`.

### 0.1.3 - 2026-12-13

#### Changed

- **Breaking (observability contract 2.0.0):** the "napló" is the activity log everywhere.
  - `GET /api/v1/naplo` → `GET /api/v1/activity-log`.
  - `run.links.naplo` → `run.links.activity_log`.
  - Schema `naplo-entry` → `activity-log-entry`.
- **Config:** the keys are now `activity_log:` and `discord.log_channel_id`. The old keys are still accepted, with a warning.
- Migration 0012 renames the tables in place.
- The installer removes its git clone after a release install (`--keep-clone` keeps it).

### 0.1.2 - 2026-12-13

#### Added

- **Self memory:** Yuki's discoveries about herself are extracted when a conversation segment closes and every night. They are shown in every turn and listed by `yukictl self`. Migration 0011.
- **Persona proposals:**
  - `propose_change` stores exact edits.
  - `yukictl proposals list | show | apply | reject` manages them; `apply` shows the diff and asks first.
  - Nothing is applied automatically.
- CI and `yukictl doctor` check that the persona names only existing tools.
- Installer: quiet output with `/var/log/yuki-install.log` and `--verbose`. `yukictl doctor --quiet`.

#### Changed

- The mood-tag format is injected by code, only for models that write tags inline.

### 0.1.1 - 2026-12-13

#### Fixed

- **Release packaging:**
  - Packaging no longer breaks pnpm's symlinks.
  - The release job checks that the packed tree runs.
  - The installer refuses a broken tree.
- **Private repository:** without a downloadable release, the installer builds the newest tag of the clone and remembers the clone for `yukictl update`.
- The installer detects a usable terminal for its questions.

### 0.1.0 - 2026-12-13

First release.

#### Added

- **Discord text:** DMs and configured channels, mentions, reactions as feedback, `better:` corrections, and images (native or captioned).
  - Ordered delivery with chunking, typing indicator and rate-limit retries.
  - A persistent outbox.
- **Orchestrator:** access check, message aggregation with typing hold, priority queue with expiry, serialized lanes with a concurrency limit, and modes (`private`, `quiet`).
  - Proactive-message rules: quiet hours, live conversations, per-person outreach.
  - Requested reminders.
  - Owner DM commands: `!status`, `!mode`, `!pause`/`!resume slow`, `!budget`, `!forget`.
- **Memory:**
  - SQLite with full-text search, typed entries, revisions and reverts, merges, and forgetting.
  - Conversation segments with summaries.
  - Durable facts extracted at segment close.
- **Privacy:** public/private visibility on everything, taint propagation, audience-scoped repositories, awareness stubs, an n-gram output guard for public channels, and canary leak tests.
- **Context builder:** seven layers within per-role token budgets, clamped to the model's window.
  - Recall over memories, segments and messages.
  - An inner state block every turn.
  - Dynamic style examples.
- **LLM layer:**
  - OpenRouter, with model roles and fallback chains.
  - Sampling and provider routing per model.
  - Retries, cost accounting, and a daily budget guard.
  - The chat role runs Gemma 4 31B, with Haiku 5.5 as fallback.
- **Agent:** tool loop with step, time and token limits.
  - Guards against leaked tool calls, empty promises and repeated replies.
  - Mood labelling.
- **Tools:**
  - web search and web fetch (HTML, PDF, and JavaScript pages through the sandboxed browser service, with screenshots);
  - memory tools, notes, journal, promises, reminders, messages;
  - persona proposals;
  - a full shell through the sandboxed runner;
  - Yuki's own user tools.
- **Slow loop:**
  - a cron scheduler;
  - an hourly heartbeat (roam, inner time, rest, initiative submitted by code);
  - nightly reflection per compartment;
  - weekly consolidation, with merges proposed to the owner (`yukictl merges`).
- **Backups:** a daily SQLite copy and a readable export, restic to every target, a weekly check, and a monthly restore test (`yukictl backup`).
- **Observability:**
  - the activity log channel, with an alerts channel;
  - run traces (`yukictl trace`);
  - a queryable log store (`yukictl logs`);
  - a read-only, token-protected API, with JSON Schema and OpenAPI contracts in `docs/contracts/`.
- **Operations:**
  - one-command installer (`sudo ./install.sh`) with CI-built releases;
  - three isolated system users;
  - systemd units, egress rules and an AppArmor profile;
  - `yukictl doctor`, `update` and `uninstall`.
- **Voicelab:** blind comparison of voice variants on scripted situations, rankings, and fine-tune export.

[unreleased]: https://github.com/zsoltgombocz/yuki-core/compare/v0.43.0...HEAD
[0.43.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.42.5...v0.43.0
[0.42.5]: https://github.com/zsoltgombocz/yuki-core/compare/v0.42.4...v0.42.5
[0.42.4]: https://github.com/zsoltgombocz/yuki-core/compare/v0.42.3...v0.42.4
[0.42.3]: https://github.com/zsoltgombocz/yuki-core/compare/v0.42.2...v0.42.3
[0.42.2]: https://github.com/zsoltgombocz/yuki-core/compare/v0.42.1...v0.42.2
[0.42.1]: https://github.com/zsoltgombocz/yuki-core/compare/v0.42.0...v0.42.1
[0.42.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.41.1...v0.42.0
[0.41.1]: https://github.com/zsoltgombocz/yuki-core/compare/v0.41.0...v0.41.1
[0.41.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.40.1...v0.41.0
[0.40.1]: https://github.com/zsoltgombocz/yuki-core/compare/v0.40.0...v0.40.1
[0.40.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.39.1...v0.40.0
[0.39.1]: https://github.com/zsoltgombocz/yuki-core/compare/v0.39.0...v0.39.1
[0.39.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.38.0...v0.39.0
[0.38.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.37.0...v0.38.0
[0.37.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.36.0...v0.37.0
[0.36.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.35.0...v0.36.0
[0.35.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.34.0...v0.35.0
[0.34.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.33.0...v0.34.0
[0.33.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.32.0...v0.33.0
[0.32.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.31.1...v0.32.0
[0.31.1]: https://github.com/zsoltgombocz/yuki-core/compare/v0.31.0...v0.31.1
[0.31.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.30.3...v0.31.0
[0.30.3]: https://github.com/zsoltgombocz/yuki-core/compare/v0.30.2...v0.30.3
[0.30.2]: https://github.com/zsoltgombocz/yuki-core/compare/v0.30.1...v0.30.2
[0.30.1]: https://github.com/zsoltgombocz/yuki-core/compare/v0.30.0...v0.30.1
[0.30.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.29.7...v0.30.0
[0.29.7]: https://github.com/zsoltgombocz/yuki-core/compare/v0.29.6...v0.29.7
[0.29.6]: https://github.com/zsoltgombocz/yuki-core/compare/v0.29.5...v0.29.6
[0.29.5]: https://github.com/zsoltgombocz/yuki-core/compare/v0.29.4...v0.29.5
[0.29.4]: https://github.com/zsoltgombocz/yuki-core/compare/v0.29.3...v0.29.4
[0.29.3]: https://github.com/zsoltgombocz/yuki-core/compare/v0.29.2...v0.29.3
[0.29.2]: https://github.com/zsoltgombocz/yuki-core/compare/v0.29.1...v0.29.2
[0.29.1]: https://github.com/zsoltgombocz/yuki-core/compare/v0.29.0...v0.29.1
[0.29.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.28.6...v0.29.0
[0.28.6]: https://github.com/zsoltgombocz/yuki-core/compare/v0.28.5...v0.28.6
[0.28.5]: https://github.com/zsoltgombocz/yuki-core/compare/v0.28.4...v0.28.5
[0.28.4]: https://github.com/zsoltgombocz/yuki-core/compare/v0.28.3...v0.28.4
[0.28.3]: https://github.com/zsoltgombocz/yuki-core/compare/v0.28.2...v0.28.3
[0.28.2]: https://github.com/zsoltgombocz/yuki-core/compare/v0.28.1...v0.28.2
[0.28.1]: https://github.com/zsoltgombocz/yuki-core/compare/v0.28.0...v0.28.1
[0.28.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.27.1...v0.28.0
[0.27.1]: https://github.com/zsoltgombocz/yuki-core/compare/v0.27.0...v0.27.1
[0.27.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.26.2...v0.27.0
[0.26.2]: https://github.com/zsoltgombocz/yuki-core/compare/v0.26.1...v0.26.2
[0.26.1]: https://github.com/zsoltgombocz/yuki-core/compare/v0.26.0...v0.26.1
[0.26.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.25.5...v0.26.0
[0.25.5]: https://github.com/zsoltgombocz/yuki-core/compare/v0.25.4...v0.25.5
[0.25.4]: https://github.com/zsoltgombocz/yuki-core/compare/v0.25.3...v0.25.4
[0.25.3]: https://github.com/zsoltgombocz/yuki-core/compare/v0.25.2...v0.25.3
[0.25.2]: https://github.com/zsoltgombocz/yuki-core/compare/v0.25.1...v0.25.2
[0.25.1]: https://github.com/zsoltgombocz/yuki-core/compare/v0.25.0...v0.25.1
[0.25.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.24.1...v0.25.0
[0.24.1]: https://github.com/zsoltgombocz/yuki-core/compare/v0.24.0...v0.24.1
[0.24.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.23.0...v0.24.0
[0.23.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.22.0...v0.23.0
[0.22.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.21.0...v0.22.0
[0.21.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.20.0...v0.21.0
[0.20.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.19.1...v0.20.0
[0.19.1]: https://github.com/zsoltgombocz/yuki-core/compare/v0.19.0...v0.19.1
[0.19.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.18.0...v0.19.0
[0.18.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.17.0...v0.18.0
[0.17.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.12.2...v0.13.0
[0.12.2]: https://github.com/zsoltgombocz/yuki-core/compare/v0.12.1...v0.12.2
[0.12.1]: https://github.com/zsoltgombocz/yuki-core/compare/v0.12.0...v0.12.1
[0.12.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.10.5...v0.11.0
[0.10.5]: https://github.com/zsoltgombocz/yuki-core/compare/v0.10.4...v0.10.5
[0.10.4]: https://github.com/zsoltgombocz/yuki-core/compare/v0.10.3...v0.10.4
[0.10.3]: https://github.com/zsoltgombocz/yuki-core/compare/v0.10.2...v0.10.3
[0.10.2]: https://github.com/zsoltgombocz/yuki-core/compare/v0.10.1...v0.10.2
[0.10.1]: https://github.com/zsoltgombocz/yuki-core/compare/v0.10.0...v0.10.1
[0.10.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.5.1...v0.6.0
[0.5.1]: https://github.com/zsoltgombocz/yuki-core/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/zsoltgombocz/yuki-core/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/zsoltgombocz/yuki-core/releases/tag/v0.4.0
