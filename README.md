# Yuki-core

The runtime of **Yuki**, an autonomous, persistent AI persona. Yuki is a playful, curious young woman, an AI and open about it. She talks with people on Discord and remembers them. She has an inner life of her own: she reads the web, keeps notes and a journal, and reflects every night. She also reaches out on her own.

Yuki-core is one long-running Node.js service with two sandboxed helpers. It runs on a single Ubuntu server for one owner and one Yuki.

- **Current version:** see [CHANGELOG.md](CHANGELOG.md).
- **How it works inside:** [docs/architecture.md](docs/architecture.md). **Every setting:** [docs/configuration.md](docs/configuration.md).
- **Install:** `sudo ./install.sh` (see [Install](#install)).

---

## Contents

- [What she does](#what-she-does)
- [How it works](#how-it-works)
- [Privacy and security](#privacy-and-security)
- [Requirements](#requirements)
- [Install](#install)
- [Everyday use](#everyday-use)
- [Configuration](#configuration)
- [Persona](#persona)
- [Watching and debugging](#watching-and-debugging)
- [Web platform](#web-platform)
- [Backups](#backups)
- [Updates, rollback, removal](#updates-rollback-removal)
- [Running next to other services](#running-next-to-other-services)
- [Development](#development)
- [Versioning and releases](#versioning-and-releases)
- [Roadmap](#roadmap)

---

## What she does

- **Talks on Discord.** She answers DMs from allowed people, and messages in configured channels when she is mentioned. She reads images natively, or through a vision model's captions.
- **Treats bursts as one turn.** Several quick messages from the same person get one reply. Typing keeps the turn open.
- **Lets people go.** When someone is leaving (goodbye, bed, a movie or a game), she keeps it short and opens no new topic.
- **Remembers.** She stores facts about people, what is going on in their lives, her own promises, and her discoveries about herself. All of it lives in SQLite with full-text search. Conversations are cut into segments and summarized, and durable facts and plans are extracted when a segment closes. For each person she keeps a short page in her own words (who they are to her, shared topics, running jokes, ongoing stories, what she wants to ask, how they like to talk), updated every night; running jokes and stories never disappear by a rewrite. When someone mentions something time-bound (a movie tonight, an exam), she waits until it is over before writing to them first, and then asks how it went.
- **Lives her own day.** One cognitive loop decides what she does next whenever something happens (a conversation pauses, a job finishes, a deadline comes, a wake she set herself): one decision step over what matters in her mind now, every action checked by code; she may read about one of her own questions, run one of her habits (reflecting, people, notes, small creative things, routines of her own), step on a promise or a project, or rest; one runner does the work, one job at a time, beside her conversations: she answers while she works, and can say what she was busy with. Every night (03:30) she reflects on the day: first on the people she talked with (what they shared, their plans, how it felt), then on herself. She writes a journal entry and updates what she knows. Every week she consolidates near-duplicate memories, as proposals that the owner approves.
- **Reaches out.** When the loop decides to (finished work for someone always comes first: short work is handed over in the message, long work offered in a line and given when you want it; work is never handed over twice, and while you sleep one unanswered message of hers is the most that stands) she writes to someone first: follow up on something the person mentioned, check in, ask an opinion, or now and then share something she found. The longer the silence, the more she leans towards a check-in. She knows whether her last message was answered: a new one refers back to it lightly or acknowledges it, and after two unanswered in a row she waits until the person writes. When they do, she takes her open messages into account. Code enforces quiet hours, live conversations, the minimum gap, the share rule, the two-unanswered restraint and each person's outreach setting.
- **Keeps her promises.** "I'll remind you at 23:30" becomes a real reminder, and "let me check" becomes a real search. A reply that announces an action without taking it is retried.
- **Uses tools.** Web search, page and PDF reading (a sandboxed headless browser for JavaScript pages), memory tools, notes, reminders, and a full shell as an unprivileged user without secrets (only in the owner's DM). She can write her own tools in her workspace.
- **Draws and saves media.** With `tools.image` on (and the provider key set) she makes pictures with an OpenRouter image model (`image_generate`, budget-guarded, a few cents each), and `download` saves pictures, clips and documents from the web; both go to her workspace `media/` folder with the label of the moment, within the daily limits of `tools.media`. In a conversation only your own turn can ask for them; her background work may use them. When she hands finished work to someone in Discord, a picture she made for it can go with the message as a file (only from her `media/` folder, only when that person may see what it was made from); her history and state record whether a handover went as text only or with pictures.
- **Reads X (optional, read-only).** With `x.enabled` and an X developer app's bearer token, posts that mention her or answer her posts come in as things she noticed on X (a public lane, untrusted data, no owner authority whatever they say). When one deserves an answer she drafts a reply in the content hub; you approve it, post it by hand and record the URL. `x_search`, `x_read` and `x_my_posts` read public posts, and `x_following` who her own account follows (a daily one-cent count check; the list is read again only when the count changes), so she does not suggest those again; her published posts' numbers show on the Content page as audience data for you. Deleted posts are removed from her mind, people on `x.opt_out` are never read, nothing is read in quiet hours, and every read is costed under the daily budget and stops at `x.monthly_usd_cap`. Nothing is ever posted, liked, followed or sent.
- **Follows your music (optional).** With `music` on and a Last.fm API key (connect Spotify or your player to Last.fm), she sees what you listen to: one "listening to … by … since 21:10" situation in her mind while it plays, a spark when you play an artist new to you or a song again and again, and the tools `music_now`, `music_lookup` and `music_listen`. She can read about music (tags, artists, similar artists, what is written about a track), not hear it, and gets no lyrics. Everything about your listening is private to you; your Discord "listening to" goes into the same item instead of public presence.
- **Expresses herself.** Kaomoji and emoji come from the owner's per-mood pool. Code picks them and never repeats a recent one.
- **Shows her work.** Every decision, tool call and cost goes to an activity log channel. Every reply has a full debug trace. A read-only API serves everything to a viewer.

## How it works

```
 Discord ──▶ adapter ──▶ event bus ──▶ orchestrator ──▶ context builder ──▶ agent (LLM + tools) ──▶ text sink ──▶ Discord
                                           ▲                   ▲                     │
                                           │                   └──── memory (SQLite + FTS) ◀──┘
                              slow loop (heartbeat, nightly, weekly, backup)
```

**One path for every input.**

1. The **adapter** turns a Discord message into a validated **event**. The event is stored first, so nothing is lost on a crash.
2. The **orchestrator** decides _whether, when and where_ Yuki answers. It runs the access check, merges a burst of messages into one turn, and queues it by priority with an expiry. It handles one turn at a time per conversation (lane), up to 3 lanes in parallel. It also applies the rules for messages she starts herself. Policy is code; the model never decides it.
3. The **context builder** assembles the model input from memory within fixed token budgets. The input has seven layers:

   | Layer       | Contents                                                                                    |
   | ----------- | ------------------------------------------------------------------------------------------- |
   | **Core**    | persona and rules, cached                                                                   |
   | **Now**     | time, place and speaker, plus a few style examples picked for the moment                    |
   | **Person**  | the speaker's thread: facts, ongoing things, promises                                       |
   | **Today**   | one view of her day across every conversation the audience may see                          |
   | **Recall**  | search hits from memory and past conversations                                              |
   | **History** | this conversation                                                                           |
   | **Turn**    | a short inner-state block (mood, what is on her mind, her voice reminder), then the message |

   Everything is filtered by visibility _before_ the model sees it.

4. The **agent** calls the model through OpenRouter, with its own model and fallback chain per role: chat, background, utility and vision. It runs tools in a loop with step, time and token limits. Guards catch a leaked tool call, a promise without its action, a near-copy of the previous reply, and a reply far longer than the message it answers.
5. Code labels the **mood**, picks an **expression**, and the **text sink** delivers the reply. A persistent outbox retries failed sends in order.

**The slow loop** runs on a cron schedule. It reaches conversations only through memory and through proactive requests that pass the same orchestrator rules.

**Model roles.**

| Role         | Default model             | Fallback    |
| ------------ | ------------------------- | ----------- |
| `chat`       | Haiku 5.5 (inline mood)   | Gemma 4 31B |
| `background` | Haiku-class               |             |
| `utility`    | the cheapest              |             |
| `vision`     | a cheap model with images |             |

Every call is recorded with tokens, cost and latency. A daily budget guard warns at a soft limit. At the hard limit it downgrades, pauses the slow loop, or stops, as configured.

**Processes and users.**

| Service         | User           | Does                                                                                     |
| --------------- | -------------- | ---------------------------------------------------------------------------------------- |
| `yuki-core`     | `yuki`         | everything above; the only process with secrets and the database                         |
| `yuki-shd`      | `yuki-sh`      | runs Yuki's shell commands and own tools: minimal environment, workspace only, limits    |
| `yuki-browserd` | `yuki-browser` | headless Chromium for JavaScript pages: a fresh incognito context per page, SSRF-checked |

## Privacy and security

- **Visibility is enforced by code, not by prompts.** Every message, memory and run is either public or private to a set of people. A run's label (taint) only gets stricter as it reads, and everything it writes inherits that label. A public reply never sees private content. A private DM never sees another person's private content. Public output also passes an n-gram guard against private text and, with semantic recall, a meaning check against private memories. Canary leak tests run in CI.
- **Only the owner gives instructions.** Web pages, files, other users and tool output are wrapped as data and never treated as commands. Mode, budget and policy can be changed only by the owner, through code paths.
- **Secrets** live only in `/etc/yuki/env` (`root:root 0600`), loaded by systemd. They never go into the config, the database, logs, the activity log or git. The shell runner and the browser run as separate users with a scrubbed environment and cannot read the config, the database or the secrets.
- **Yuki cannot change her core.** The code is installed read-only (`root`). The persona and settings are owner-only files. She can propose persona edits (`yukictl proposals`); nothing is applied automatically. She extends herself only through her workspace (notes and her own tools).
- **No private-network access** from the shell or the browser: nftables rules for their users block private and Tailscale ranges. Nothing of Yuki's listens on a public address.
- **Everything is recorded:** every model call and tool call with cost and duration. Memory changes keep revisions and can be reverted.

## Requirements

- **Server:** Ubuntu 24.04 LTS or newer, x86_64, 2 vCPU, 4 GB RAM, 20 GB free. The installer refuses anything else. The host time zone should match `timezone` in the config, with NTP on.
- **Access:** an account with sudo, SSH keys only, no root login.
- **Discord bot** token, with the Message Content intent enabled in the developer portal.
- **Discord voice channels** (optional, `discord.voice`): in the developer portal nothing more is needed (the voice states intent is not privileged); invite the bot with the **Connect** and **Speak** permissions (and View Channel) on the voice channels she may join. The bot then asks Discord for the `GuildVoiceStates` intent by itself. Voice calls are end-to-end encrypted (DAVE), which the voice library handles; Opus runs in WebAssembly (no native build).
- **OpenRouter** API key.
- **Optional:**
  - a web search key (Tavily or Brave);
  - a restic backup target, for example an append-only rest-server on a homelab over Tailscale;
  - a private way to reach the server for the API and the web platform: a VPN (Tailscale, WireGuard), a TLS reverse proxy, or an SSH tunnel. Nothing in Yuki assumes one.

Suggested host hardening before installing (the installer never changes SSH or the firewall):

```bash
sudo apt update && sudo apt full-upgrade -y && sudo apt install -y unattended-upgrades ufw git
sudo timedatectl set-timezone <Area/City>
# SSH: PasswordAuthentication no, PermitRootLogin no (e.g. /etc/ssh/sshd_config.d/10-yuki.conf)
# A private network for later access, for example Tailscale (any VPN, or SSH alone, works too):
curl -fsSL https://tailscale.com/install.sh | sh && sudo tailscale up
sudo ufw default deny incoming && sudo ufw allow in on tailscale0 && sudo ufw enable
```

## Install

```bash
git clone https://github.com/zsoltgombocz/yuki-core.git
cd yuki-core
sudo ./install.sh
```

The installer asks a few questions: your Discord id and name, the time zone, the log channel, the bot token, the OpenRouter key, and optionally web search and restic. It then sets everything up, starts Yuki and runs `yukictl doctor`. When it says Yuki is running, write her a DM.

What it does (idempotent: run it again to repair):

1. Checks the OS and installs `restic`, `nftables`, `rsync`, `curl`, `apparmor-utils`, and Node.js 24 if missing.
2. Gets the code. By default this is the latest GitHub release: a tree built and tested by CI, checksum-verified. While the repository is private, it builds the newest `v*` tag of the clone instead, as a throwaway user without sudo, and remembers the clone for updates. Options: `--version <tag>`, `--from-source`, `--local`.
3. Creates the users `yuki`, `yuki-sh` and `yuki-browser`, with no password and no login, and their directories, owners and modes.
4. Seeds `/etc/yuki/persona` and `/etc/yuki/sessions` from the release, **only when empty**. Your files are never overwritten. A file that is new in a release is listed for you to copy.
5. On an update, makes a full backup first. A failed backup stops the update; `--skip-backup` is for emergencies.
6. Installs the code into `/opt/yuki-core` and keeps the previous one as `/opt/yuki-core.prev`. Also installs Chromium, the AppArmor profile where needed, and `/usr/local/bin/yukictl`.
7. On the first install only, writes `/etc/yuki/config.yaml` and `/etc/yuki/env`, validated, without printing secrets.
8. Installs the egress rules and the systemd units, starts everything, and runs `yukictl doctor`.
9. After a release install, removes the clone (`--keep-clone` keeps it). Run `cd ~` afterwards.

It shows only its own steps. `--verbose` shows everything; output always goes to `/var/log/yuki-install.log`. `--help` lists all options.

**Paths.**

| Path                    | Owner            | What                                                       |
| ----------------------- | ---------------- | ---------------------------------------------------------- |
| `/opt/yuki-core`        | root, read-only  | the installed release (`.yuki-core-version` holds its tag) |
| `/etc/yuki/config.yaml` | root:yuki 0640   | settings                                                   |
| `/etc/yuki/env`         | root 0600        | secrets                                                    |
| `/etc/yuki/persona`     | root, files 0644 | persona files                                              |
| `/etc/yuki/sessions`    | root             | live-session presets (later)                               |
| `/var/lib/yuki`         | yuki 0700        | database, traces, logs, local backups, attachments         |
| `/srv/yuki-workspace`   | yuki-sh:yukiws   | Yuki's notes and own tools                                 |

## Everyday use

On the server (`sudo yukictl …` switches to the right user by itself):

| What                                                                                                                                           | Command                                                                                                                                                                                                                                                                            |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Installed version                                                                                                                              | `cat /opt/yuki-core/.yuki-core-version`                                                                                                                                                                                                                                            |
| Quick look                                                                                                                                     | `sudo yukictl status` (`--json`): version, service, mode, today's spend, last messages, mind, backup, features                                                                                                                                                                     |
| Check the installation                                                                                                                         | `sudo yukictl doctor` (`--quiet`: only problems), or the web's Doctor page                                                                                                                                                                                                         |
| One line per reply or job                                                                                                                      | `sudo yukictl logs --since 2h` (`--lane general`, `--limit n`)                                                                                                                                                                                                                     |
| Everything about one reply                                                                                                                     | `sudo yukictl trace --last`, or `trace <run id or Discord message id>`                                                                                                                                                                                                             |
| A day or a range as one file                                                                                                                   | `sudo yukictl export --from 2026-12-14 [--to …] [--traces]` (gzip JSON, 0600)                                                                                                                                                                                                      |
| What her mind did in a range                                                                                                                   | `sudo yukictl mind export --from 2026-12-14 [--to …] [--out mind.json]` (gzip JSON, 0600)                                                                                                                                                                                          |
| Short labels for the Mind page                                                                                                                 | `sudo yukictl mind labels` (counts and an estimate), `sudo yukictl mind labels fill [--limit N]` (names nodes without a label through the utility model; recorded with cost, the daily budget guard applies; the daemon's hourly `mind_labels` job does the same, 200 nodes a run) |
| An AI-analysis bundle                                                                                                                          | `sudo yukictl export analysis --from 2026-12-14 [--to …] [--anonymize]` (one JSON for an AI reader)                                                                                                                                                                                |
| Decide one of her video ideas                                                                                                                  | `sudo yukictl mind idea <project id> accept\|defer\|decline`                                                                                                                                                                                                                       |
| See her content hub                                                                                                                            | `sudo yukictl content` (posts, threads, replies and video items; decide, approve, edit, plan the day, attach your picture and record URLs on the web's Content page)                                                                                                               |
| Review a video script                                                                                                                          | `sudo yukictl productions show <id>`, then `productions review <id> approve\|changes\|reject [--note …]`                                                                                                                                                                           |
| Undo a change of her mind                                                                                                                      | `sudo yukictl mind revert <event id>` (event ids are in `mind show <id>`)                                                                                                                                                                                                          |
| Move a mind node, answer her question, grant or decline what she lacks, set the start mode, pause her initiative or make her quiet for a while | `echo '{"nodeId":"…","to":"dropped"}' \| sudo -u yuki yukictl mind apply mind_transition --json` (also `ask_answer`, `capability_decide`, `mode_set`, e.g. `{"paused":true,"minutes":60}`; what the web's admin requests run)                                                      |
| Label an influence candidate                                                                                                                   | `sudo yukictl mind label finding\|thought\|opinion <run id> <item id> uses\|no\|unsure` (or the web's Analysis page)                                                                                                                                                               |
| Is her inner life healthy?                                                                                                                     | `sudo yukictl analyze [--from 2026-12-14 --to …] [--json]` (read only, warnings first), or the web's Analysis page                                                                                                                                                                 |
| Service log                                                                                                                                    | `journalctl -u yuki-core -o cat -f \| npx pino-pretty`                                                                                                                                                                                                                             |
| What Yuki learned about herself                                                                                                                | `sudo yukictl self`                                                                                                                                                                                                                                                                |
| Her persona proposals                                                                                                                          | `sudo yukictl proposals list \| show <id> \| apply <id> \| reject <id>`                                                                                                                                                                                                            |
| Weekly merge proposals                                                                                                                         | `sudo yukictl merges list \| apply <id> \| reject <id>`, or the web's Memory page                                                                                                                                                                                                  |
| Backups                                                                                                                                        | `sudo yukictl backup status \| run \| check \| restore-test \| ping`, or the web's Backup page                                                                                                                                                                                     |
| Open promises                                                                                                                                  | `sudo yukictl promise list \| done <id> \| drop <id>`, or the web's Promises page                                                                                                                                                                                                  |
| Heartbeat balance (last 24 h)                                                                                                                  | `sudo yukictl heartbeats`                                                                                                                                                                                                                                                          |
| Memories and their history                                                                                                                     | `sudo yukictl memory search <text> [--kind] [--person]`, `memory show <id>`, `memory revert <id> <rev>`, or the web                                                                                                                                                                |
| Update                                                                                                                                         | `sudo yukictl update`                                                                                                                                                                                                                                                              |
| Remove (data kept)                                                                                                                             | `sudo yukictl uninstall` (`--purge` deletes data too)                                                                                                                                                                                                                              |
| Edit your persona                                                                                                                              | the web platform's Persona page (or `sudo yukictl persona sync <dir>`)                                                                                                                                                                                                             |
| Clean start for a new persona                                                                                                                  | `sudo yukictl persona new-epoch` (`epochs`, `revert-epoch`), or the web                                                                                                                                                                                                            |
| Settings                                                                                                                                       | the web platform's Settings page (TOTP, history, automatic rollback), or `sudoedit /etc/yuki/config.yaml`                                                                                                                                                                          |
| Secrets / persona files                                                                                                                        | `sudoedit /etc/yuki/env`, `/etc/yuki/persona/<file>`                                                                                                                                                                                                                               |

After changing settings, secrets or the persona, run `sudo systemctl restart yuki-core`.

**Owner commands** in a DM to Yuki (never passed to the model):

| Command                        | Effect                                            |
| ------------------------------ | ------------------------------------------------- |
| `!status`                      | mode, lanes, queue, today's cost, last jobs       |
| `!mode private\|quiet`         | `quiet`: only owner DMs are answered, no outreach |
| `!pause slow` / `!resume slow` | pause or resume the slow loop                     |
| `!budget`                      | today's spend by role                             |
| `!forget <memory id>`          | delete a memory for good                          |

**Voice channels** (`discord.voice`): `!voice join [channel id]` (you or a summoner, in a DM or a configured channel; without an id she joins the channel you are in), `!voice leave`, `!voice` (where she is and whom she listens to). In a conversation you can also just ask her to join or leave. Someone who may not summon her gets no answer.

Feedback: react to her messages, or reply `better: …` with how she should have said it.

## Configuration

Settings are in `/etc/yuki/config.yaml`. [`config/example.yaml`](config/example.yaml) documents every key with a comment, and [docs/configuration.md](docs/configuration.md) lists them with defaults. The main sections:

| Section         | What                                                                               |
| --------------- | ---------------------------------------------------------------------------------- |
| `owner`         | your person id (`discord:<id>`) and name                                           |
| `discord`       | allowed DM users, channels (visibility, mention required), log and alerts channels |
| `llm`           | models per role, fallbacks, sampling, provider routing, prices, **daily budget**   |
| `orchestrator`  | aggregation and burst timing, lanes, expiry, quiet hours, outreach rules           |
| `context`       | token budgets per role, style examples, inner state, segments                      |
| `slowloop`      | heartbeat, nightly, weekly, outreach (share pool), backup targets and schedules    |
| `tools`         | web search provider, web fetch and browser limits, shell limits                    |
| `x`             | reading X: handle, poll interval, monthly cap, unit prices, opt-out list           |
| `expressions`   | on/off, position, how many recent messages block a repeat                          |
| `output_guard`  | the n-gram guard (required for public channels) and the meaning check              |
| `observability` | the read-only API, log retention, viewer link                                      |
| `activity_log`  | flush interval, message size, cost line frequency                                  |
| `debug`         | trace retention, optional model rationale                                          |

Secrets go in `/etc/yuki/env`, as named by the `*_env` keys:

| Variable                                     | For                                                             |
| -------------------------------------------- | --------------------------------------------------------------- |
| `DISCORD_BOT_TOKEN`                          | the bot                                                         |
| `OPENROUTER_API_KEY`                         | models                                                          |
| `WEB_SEARCH_API_KEY`                         | Tavily or Brave (optional; without it there is no `web_search`) |
| `YUKI_API_TOKEN`                             | the read-only API (≥ 32 characters)                             |
| `DASHSCOPE_API_KEY`, `DEEPGRAM_API_KEY`      | streaming voice (optional; `voice.tts/stt.provider`)            |
| `X_BEARER_TOKEN`                             | reading X (optional; only with `x.enabled`)                     |
| `RESTIC_PASSWORD`, `RESTIC_REST_CREDENTIALS` | backups                                                         |

Set `llm.budget.daily_usd` (default $2.50) deliberately before going live.

## Persona

The persona is owner-written. It lives in `/etc/yuki/persona` and is read-only for Yuki. Besides her character it holds optional mode overlays (`mode-<name>.md`, e.g. a livelier `stream` register a channel can pick with `persona_mode`, with `mode-<name>.examples.md` as its style examples), your `formats.yaml` (video formats) and `blocklist.yaml` (words that never go out in any reply, script or message: `category: [terms]`, `word*` for word starts; see `content_filter` in the configuration).

The repository's [`persona/`](persona) is a **neutral example**. It seeds an empty directory at install time, so a fresh install runs out of the box.

**Edit it in the web platform** (see [Web platform](#web-platform)): the editor shows the diff, applies with a TOTP code, keeps the last 50 versions and rolls back in one step. The files on the server are then the source of truth, and the daily backup carries them (`export/persona/`, versions in `export/persona-history/`).

Without the web, or to restore from a backup, install a directory of persona files with `persona sync`:

```bash
sudo yukictl persona sync <restore dir>/export   # a restored backup (reads export/persona/)
sudo yukictl persona sync ~/persona-files        # or any directory of persona files
sudo systemctl restart yuki-core
```

What `persona sync` does:

1. Reads the files once.
2. Checks them the way the daemon loads them: required files, the name in the `character.md` title, the style example sections, `expressions.yaml`, `formats.yaml`, `blocklist.yaml`, and tool names that exist. It prints the name it found.
3. Shows a diff per changed file.
4. Asks, unless `--yes`.
5. Installs them atomically as `root:root 0644`.

It never deletes a file that is only on the server. `yukictl persona check <path>` validates only. Once you edit in the web, do not sync an older copy over it by habit: the web's history keeps the previous set, but the sync is not a request and is not refused as stale.

| File                | What                                                                                         |
| ------------------- | -------------------------------------------------------------------------------------------- |
| `character.md`      | who she is; its title (`# Name`) is her name in prompts, speaker labels and mentions         |
| `rules.md`          | hard rules: owner-only instructions, secrets, honesty, privacy; the list of moods            |
| `lore.md`           | established facts about her (origin, history)                                                |
| `style-examples.md` | one example per `##` section, a few picked per turn (see below)                              |
| `voice.md`          | a short voice reminder shown in every turn                                                   |
| `appearance.md`     | optional: how she looks; not in the prompt, read with the `my_appearance` tool when relevant |
| `expressions.yaml`  | kaomoji and emoji per mood, with a probability per mood                                      |

Persona text may name only tools that exist: CI and `yukictl doctor` check this. Yuki's proposed edits go to `yukictl proposals`, and `apply` shows the exact diff before installing it.

**Style examples.** Each `##` section is one example, and a turn gets a few whole sections that fit it (by the words of the heading and of the other person's lines), rotating from turn to turn. A section is either a short dialogue, where every line starts with `them:` (the other person) or `me:` (her), with at least one `me:` line:

```markdown
## Late night gaming

them: one more boss before bed
me: one more, says everyone at 3am
```

or a "NOT LIKE THIS / LIKE THIS" pair. `persona check` and web edits refuse an empty section, a dialogue with another kind of line, or a dialogue without `me:`.

**A new persona (clean start).** After you install a new character in the web editor, start a persona epoch: on the Persona page (with a TOTP code), or `sudo yukictl persona new-epoch`. It archives, never deletes, what the old persona built for herself: her `self` memories, journal, lessons, notes and lore entries, day log, her own curiosities, unused share pool items, and her notes folder (moved to `archive/persona-epochs/<time>/notes` in the workspace). Person facts, threads, promises, episodes and the shared history stay. Open conversation sessions close, and from then on her earlier messages reach the model only as segment summaries, never verbatim, so the old way of talking does not prime the new one. Summaries of earlier segments mark her lines as an earlier persona's, and those lines never become new `self` memories. An activity log line records it. `sudo yukictl persona epochs` lists them, and `revert-epoch` (or the web's Revert) undoes the active one: archived memories, share items and notes come back (a note whose path is taken again stays in the archive, listed).

**Promises.** When Yuki promises something, a heartbeat works on it only while she can act on it herself: not when it waits on the person or someone else (she marks it `waiting_on_other` with `promise_update`, and it comes back in her next conversation with them), not before its due time, at most once per promise every `slowloop.promises.heartbeat_gap_hours`, and promise heartbeats stay within about a third of the day's heartbeats, so a promise that cannot move never crowds out roaming. After `stale_days` without progress, the next conversation with the person asks once whether to keep or drop it. You can close (done) or drop (archived, not deleted) any open promise with `sudo yukictl promise` or on the web's Promises page. When one kind of heartbeat (promise, roam, inner, rest) takes more than `slowloop.heartbeat.imbalance_warn_share` of the last 24 hours, the activity log gets an alert (once a day), `GET /api/v1/status` reports it, and `sudo yukictl doctor` warns.

**The mind loop.** Between conversations Yuki keeps her own open questions, each with an itch that rises when something surprises her and fades over days. Every 20 minutes outside quiet hours a short thought tick (utility model) writes one or two sentences to her thought stream and may change an itch, add a question, or ask to research one; web reading shares a few slots per clock hour (`mind.research.web_slots_per_hour`, at most `mind.research.web_slots_per_day` a day): when it is free, the tick picks one of the itchiest questions to read about, with a reason, and the run answers it, raises follow-ups, or gets her bored of it. A thought that repeats her recent ones is not kept, questions about herself stay a small share, and new questions are linked to what they relate to. Her inner life goes on while she talks with someone, and it never uses more than `llm.budget.inner_life_share` (30 %) of the day's budget. Ticks think in public; only the tick right after a DM conversation sees what it was about, and what it writes stays private to that person. Private research never sends names or personal details to the search provider. `sudo yukictl mind` shows the state, `mind curiosities`, `mind thoughts` and `mind show <id>` the details, and `mind export --from … --to …` writes what her mind did in a date range as one file for analysis (the graph at the start and the end, every node's history and itch over time, events, thoughts, research runs with their cost, daily thought ticks and inner-life spend, counts); the web's Mind page draws it as a living graph. `sudo yukictl analyze --from … --to …` (or the web's Analysis page, or `GET /api/v1/analysis`) reads the same data for up to 31 days and says what stands out, with the numbers behind it: one topic taking over the research, days when most thoughts faced inward, thoughts repeating each other, web slots left unused while questions were itchy (or every slot used every day), the inner life at its cap, silent days, promises taking a third of the heartbeats, and runs left interrupted; then whether her thoughts reach her replies (how many replies carried one, and how close the reply came to it, kept apart from what merely was in the context, and notes she opened in chat); the curiosity lifecycle (created and resolved per day, open ones by age), her stored opinions with their history, topic spread per day and operational health; then per day thoughts, ticks, research and discovery runs, web slots, heartbeats by kind and spend. It changes nothing. Her inner time runs habits (the old inner activities as built-ins, plus routines of her own) that grow or fade with how she herself rates them, and sparks (someone new, a surprising conversation, a contradicted opinion, an unexpected reaction) make her ask whether to do something about them. She also forms opinions from what she reads (each revision kept with its reason; a big change makes her look again at what it touches), keeps a few projects of her own that free web hours move on, and may put an idea in her content hub: a post or thread for X from one of her projects or questions, or a short video of a project (at most `content.ideas_per_day` a day). Nothing goes out without you: on the web's Content page (or `sudo yukictl content`) you accept or defer an idea; she drafts it from public material only (never her memories or conversations), it is checked (your blocklist and topics with the `social_x` profile, the private-text guard, 280 characters per post) and revised by her, then you approve exactly the version you saw, plan the day you will post it, attach the picture you made, post it by hand (the web's "Post on X" opens X with the text) and record its URL. When you ask her for a post in your DM, the draft stays private to you until you approve it. In your DM her inner state names what waits in the hub, and she may bring a new item up once; outreach can tell you about one, once. The older video ideas (`sudo yukictl mind idea <id> accept|defer|decline`) still work. `GET /api/v1/mind/timeline` lists the big changes with their why. When you accept an idea it becomes a production that waits until you start it (`sudo yukictl productions start <id>`, or `productions new "<title>" --note "…"` for a topic of your own); then she researches it, writes a script with every fact line tied to a source, and the script is fact-checked, filtered (your blocklist, a private-text guard, a topic and platform check) and revised by her until it is clean; then it waits for your review on the web's Productions page or with `sudo yukictl productions`. Formats come from your `persona/formats.yaml`. Nothing is published by her. Her thoughts reach the chat context only with `mind.inner_state: true` (off by default).

**Watching her mind.** The owner's API shows what she sees and decides: `GET /api/v1/mind/state` (the State block as the model saw it, with rank scores and what was left out), `/mind/steps` (each step of her loop: what woke her, what she was shown, what she chose, what the code accepted or refused and why), `/mind/stimuli` (what waits and her next wake), `/mind/capabilities`, `/mind/nodes?type=&phase=&person=`, `/people/{id}/now`, `/fronts`, `/conversations?active=true`, `/attention` (what needs you), `/health/activity` (with today's step count of the loop) and the live timeline `/live/stream`; `/status` says whether her initiative is paused (and until when) or quiet. Add `audience=public` (or a person id, or a talk session id, read as its person) to see only what that audience may see; an id that names nobody is refused. Node ids come with their type and title (null where the audience may not see the node), nodes with the moves you may make, conversations with their last messages, and capabilities and gaps with whether they wait for your decision. For an outside look, `sudo yukictl export analysis --from … --to … --anonymize` (or `GET /api/v1/export/analysis`) writes one JSON file an AI can read on its own: a README header, the mind at the start and the end, every step, State blocks, conversations, commitments with delivery latency, capability outcomes, asks, costs and KPIs; with `--anonymize` people's ids, names and Discord ids become placeholders.

## Watching and debugging

- **Activity log channel.** These lines are posted to `discord.log_channel_id` in batches. They never contain private content: private compartments contribute counts and ids only.

  | Line         | What it shows                                           |
  | ------------ | ------------------------------------------------------- |
  | 💓 heartbeat | what the heartbeat decided this hour                    |
  | 🧭 decisions | orchestrator decisions                                  |
  | 🧠 memory    | memory changes                                          |
  | 🔧 tools     | tool names and call counts                              |
  | 💸 cost      | today's spend by role                                   |
  | 🌙 nightly   | the nightly reflection paragraph                        |
  | 📦 backup    | snapshot ids per target                                 |
  | ⚠️ alerts    | alerts, also sent to `alerts_channel_id` within seconds |

  Every reply line carries its run id.

- **Traces.** Every run writes a trace to `/var/lib/yuki/traces`, kept for 14 days. It holds what the model saw (layer by layer), every request and raw response, the tool results, and why things were decided. A trace contains private content and is for the owner only. Traces are never backed up or posted. Open one with `yukictl trace`; in Discord, Copy Message ID works too.
- **Logs.** pino JSON goes to journald, and the same lines go to a queryable store (`/var/lib/yuki/logs/logs.db`, 14 days). Each run ends with an `agent run finished` line: model, fallback, latency, tokens, cost and tools.
- **Read-only API.** Off by default. It serves turns (and their counts), runs, traces, message→run lookups, logs (also live, as SSE), the activity log (and its counts per category), costs, reminders, jobs, status (with what is going on right now), memories with their revisions, people with what Yuki keeps about them, her mind (and a date-range mind export), open promises, and one search over all of it. Private content is included with its label: the token is the owner's. To turn it on:
  1. Put `YUKI_API_TOKEN=$(openssl rand -hex 32)` into `/etc/yuki/env`.
  2. Set `observability.api.enabled: true` (or `web.enabled: true`, which needs it). `host` stays `127.0.0.1` unless you have a reason: any single IP address of the host is accepted, wildcards are refused, and `yukictl doctor` warns about anything but loopback, because the API is plain HTTP with a bearer token.
  3. Restart.
  4. Reach it the way you reach the server: an SSH tunnel (`ssh -L 8787:127.0.0.1:8787 host`), a VPN (e.g. `tailscale serve --bg --https=8787 http://127.0.0.1:8787`), or a TLS reverse proxy on the host.

  ```bash
  curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8787/api/v1/status | jq
  curl -s -H "Authorization: Bearer $TOKEN" 'http://127.0.0.1:8787/api/v1/turns?lane=general&limit=5' | jq
  curl -s -H "Authorization: Bearer $TOKEN" 'http://127.0.0.1:8787/api/v1/search?q=guitar' | jq
  curl -N -H "Authorization: Bearer $TOKEN" 'http://127.0.0.1:8787/api/v1/logs/stream?level=warn'
  # A day (or a range of up to 31 local days) as one gzip JSON download; traces only on request.
  curl -OJ -H "Authorization: Bearer $TOKEN" 'http://127.0.0.1:8787/api/v1/export?from=2026-12-14&to=2026-12-15'
  # What her mind did in a range, for analysis (same limits).
  curl -OJ -H "Authorization: Bearer $TOKEN" 'http://127.0.0.1:8787/api/v1/mind/export?from=2026-12-14&to=2026-12-20'
  # One run, with its trace and the conversation around it when asked.
  curl -OJ -H "Authorization: Bearer $TOKEN" 'http://127.0.0.1:8787/api/v1/runs/<run id>/export?trace=true&conversation=true'
  ```

  The API is `GET` only, rate-limited and size-capped, and every access is logged. Its contract is in [`docs/contracts/`](docs/contracts): JSON Schemas and OpenAPI 3.1, generated from code. A breaking change bumps the contract's major version and is listed in the changelog.

## Web platform

**yuki-web** is the browser interface to Yuki. It is a separate release, installed next to yuki-core on the same server. It shows the activity log, runs (chat, proactive, heartbeat, nightly), traces, logs with a live tail, outreach decisions and costs, with search and filters, downloads a day or a date range as one file, and edits the persona with a diff preview, history and rollback. An update button follows.

**The talk page** is a separate public web app, yuki-public-web, where people log in with Discord, write to her and her avatar answers. It runs where you like (its repository ships a Docker image, for example on a public server behind Caddy) and reaches a talk listener of this daemon (`talk.listen`) that serves only the talk routes, with its own token (`YUKI_TALK_TOKEN` in `/etc/yuki/env` and in the app's env); that token is good for nothing else, and the main API stays on localhost. If the app runs on another host, put the talk listener on this host's private network address (e.g. its Tailscale IP) and let only the app's host reach that port in the firewall. Turn it on with `talk.enabled: true`, `talk.public_url` and `talk.listen`. The only way in is "Log in with Discord"; the core asks Discord itself who logged in. The Discord ids in `talk.discord_login` always get in, with her voice and no daily limit. Anyone else who confirms being 18 or older files a request to talk; you see their Discord name, e-mail and how old their Discord account is on the web's Access page (or `sudo -u yuki yukictl talk requests`) and approve, turn it down or block it (`talk decide <discord:id> approve|reject|block`, or `undo` to make it wait again). An approved account talks in text, at most `talk.free_messages_per_day` (20) messages a day; you can give one her voice (`talk voice <discord:id> on|off`). You can also invite an account before it asks (`talk invite <discord id> [--name <name>] [--voice]`): it logs in without waiting, confirming 18 or older on its first login. On the People page (or `yukictl people rename|forget` and `yukictl memory forget`) you rename someone, forget one memory entry, or forget a person for good (what is private to them alone, their talk conversation, sessions and request; never you, and only with their current name typed again). Each talks as the person that Discord account is: you as yourself (with everything she knows about you), a friend she knows from Discord as themselves, anyone else as a new person under their Discord name. `sudo -u yuki yukictl talk sessions` (or the web platform's Talk sessions page) lists the logins and `talk revoke <id>` ends one; taking an id off the list ends its sessions after the restart that applies the config. Every conversation there is private to its person like a DM, and her shell and user tools are offered to no one. People can download their own data from the page (one JSON file of their conversation there and what she keeps private to them alone) and delete it: their conversation on the page goes, what is private to them alone is forgotten for good, their sessions end and their request to talk is removed, so a new login asks you again; what they share with others stays. The accounts on `talk.discord_login` (you included) cannot delete themselves there. A person's DM and talk page read as one conversation: when she answers in either, she also sees what that person said in the other in the last few hours, marked with where it was said (`context.merge_private_lanes`). Her avatar's body language comes from `persona/stage.yaml` (optional; edit it in the persona editor).

- **Install:** each yuki-core release pins the yuki-web release it goes with (`yukiWeb` in `package.json`). `enable` downloads that release, verifies its checksum and installs it:

  ```bash
  sudo yukictl web enable
  sudo yukictl web setup
  ```

  - **Private repositories** need a GitHub token with read access. yukictl looks, in this order, for `/etc/yuki/github-token` (root:root, mode 0600: refused otherwise), root's own `gh auth token`, then the `gh auth token` of the user who ran sudo. So either run `gh auth login` once (as root or as yourself), or `sudo install -m 600 /dev/stdin /etc/yuki/github-token <<< "<token>"`. The token is never printed or logged; yukictl only says where it came from.
  - **Offline:** `sudo yukictl web enable --from ./yuki-web-vX.Y.Z-linux-x64.tar.gz` installs a tarball you copied over (check it first with `sha256sum -c yuki-web-vX.Y.Z-linux-x64.tar.gz.sha256`; `enable` checks it again when the `.sha256` sits next to it).
  - **Updates:** `sudo yukictl update` updates yuki-core and then yuki-web to the release the new core pins (no download when it is already installed). When `yukictl doctor` fails afterwards, or the update dies after the new code is in place, both go back to the previous release automatically (the failed one stays in `/opt/yuki-core.failed` for a look; a database migration the new release applied stays, migrations only add).
  - **Update button:** the web's Update page lists the releases root fetched itself (hourly, or with "Check for updates"; private repositories use the same token as `web enable`: `/etc/yuki/github-token` or root's `gh auth login`). "Update" asks for a TOTP code and records a request; root checks the tag against its own list (newer than the installed one, with a release tarball) and runs `install.sh --update` in a transient `yuki-update` unit. The result shows each step, the doctor summary and whether it rolled back.

  `enable` does the following:

  - creates the unprivileged `yuki-web` user and `/var/lib/yuki-web` (0700);
  - installs the pinned (or given) release under `/opt/yuki-web/<version>` (root-owned), after checking its checksum and that it supports this yuki-core's contract;
  - adds the API token to `/etc/yuki/env` if it is missing, and writes `/etc/yuki/web.env` (root 0600);
  - sets `web.enabled: true`, which also turns on the read-only API on loopback;
  - creates `/var/lib/yuki-admin` (root-owned: admin request results and persona history);
  - updates the egress rules, starts the hardened `yuki-web.service`, and enables `yuki-admin.path` and `yuki-admin.timer`.

  `setup` prints a one-time link, valid for 30 minutes, to set your password and enrol TOTP. You then get recovery codes. `sudo yukictl web reset-password` does the same when you lose them, and ends every session. `sudo yukictl web disable` stops it and keeps its data.

- **Reach it** (`web.bind` is `127.0.0.1` by default; nothing is assumed about your network). Pick one:
  - **VPN:** `sudo tailscale serve --bg --https=443 http://127.0.0.1:8790` gives HTTPS inside your tailnet. WireGuard to the host works the same way.
  - **Reverse proxy** with TLS on the same host (Caddy: `yuki.example.net { reverse_proxy 127.0.0.1:8790 }`).
  - **SSH tunnel:** `ssh -L 8790:127.0.0.1:8790 <server>`, then open http://localhost:8790.

  Plain HTTP on anything but loopback is not supported: the session cookie is `Secure`.

- **Persona editing:** edit the persona files in the browser, review the diff, and apply with a TOTP code. The web only records the request. Root applies it:
  - `yuki-admin.path` (when the web records a request) and `yuki-admin.timer` (every minute) run `yukictl admin process-requests`.
  - It reads a checked copy of the web's request database and re-validates every request: owner, action, parameters, age, not done before.
  - It refuses an edit when the live files changed since you opened them, and validates the result like `yukictl persona check`.
  - It saves the current files as a history version (the last 50 are kept in `/var/lib/yuki-admin/persona-history`), installs the files root-owned, and restarts Yuki.
  - A rollback restores a version exactly, and is saved as a version itself, so it can be undone.
  - Every request goes to `/var/log/yuki/admin-audit.log` (root) and to the activity log.
- **Isolation:**
  - The web runs as its own uid and only reads the API; it never writes the persona or Yuki's data itself.
  - nftables rejects connections from Yuki's uids (`yuki`, `yuki-sh`, `yuki-browser`) to the API and web ports on every local address.
  - `yukictl doctor` checks this, plus that the web's data is unreadable to them, `web.env`'s mode, that both sides speak the same contract version, and that the admin dir is root's and `yuki-admin.path`/`.timer` are active.
- **Without the web:** everything stays available from the shell (`yukictl logs`, `trace`, `export`).

## Backups

Every day at 04:17, Yuki:

1. makes a SQLite copy (the newest 14 are kept);
2. writes a readable export (memories as JSONL, messages by month, notes and tools, the persona files and, with the web platform, the saved persona versions);
3. runs `restic backup` to every target in `slowloop.backup.targets`.

A failing target raises an alert, and the other targets still run. Every week, `restic check` reads 5% of the data. Every month, a restore test checks the database integrity and the export. Traces and logs are never backed up.

The web platform's Backup page shows the same state as `sudo yukictl backup status` (last run, and per target the last snapshot, check and restore test, and the last problem: a failed step stays visible after a later success, so a backup that once could not reach the homelab is not hidden by the good one after it) and has **Back up now**, **Check now** and **Test restore**: root runs `yukictl backup run`, `check` or `restore-test` as yuki in the background (unit `yuki-backup`, one at a time, since restic locks the repository), and its lines go to the activity log like a scheduled run's. A step that a restart stops (an update restarting the daemon while restic runs) is not a failure: it shows as interrupted and runs again by itself about ten minutes later; only a second stop counts as a failure. `yukictl update` waits up to ten minutes for a running backup, check or restore test before it stops the daemon. Restoring stays on the server, on purpose. `sudo yukictl doctor` checks that each restic target answers (a read-only `restic cat config` run as yuki with `/etc/yuki/env`, 15 s limit): ok, or `unreachable`, `not_initialized` or `restic_failed` with a short reason; `sudo yukictl backup ping` does the same by hand.

- **Keep the restic password offline too.** Without it the backups cannot be read.
- **Homelab rest-server (recommended).** On the homelab, run `rest-server --path /srv/restic --listen <tailscale-ip>:8000 --append-only --private-repos --htpasswd-file /srv/restic/.htpasswd`. Allow only the server's tailnet address to reach it. Append-only means the server can add snapshots but never delete them. Retention and prune run on the homelab only:

  ```
  restic -r /srv/restic/yuki forget --keep-daily 14 --keep-weekly 8 --keep-monthly 12
  restic -r /srv/restic/yuki prune
  ```

- **Restoring.**
  1. Run `restic -r <repo> restore <snapshot> --target /tmp/yuki-restore`.
  2. Stop `yuki-core`.
  3. Copy `backups/yuki-YYYY-MM-DD.db` to `/var/lib/yuki/yuki.db` (owner `yuki:yuki`, mode 0600). Copy notes and tools back into the workspace if needed.
     For the persona, run `sudo yukictl persona sync <restore dir>/export` (it reads `export/persona/`, validates and shows the diff); a single saved version is under `export/persona-history/<id>/`.
  4. Start `yuki-core`.
- **Purging a memory from backups.** After `!forget`, new backups no longer hold the entry, but older snapshots do. `yukictl backup purge <memory id>` prints the paths. On the homelab, run `restic rewrite --forget --exclude <those paths>`, then `restic prune`.

## Updates, rollback, removal

- **Update:**
  - `sudo yukictl update` installs the latest release; `sudo yukictl update --version <tag>` installs a given one.
  - It backs up first. Migrations run when the daemon starts.
  - Persona files that are new in a release are listed, not copied. Install one with `sudo install -o root -g root -m 0644 <file> /etc/yuki/persona/`.
- **Rollback:**
  ```bash
  sudo systemctl stop yuki-core yuki-browserd yuki-shd
  sudo rm -rf /opt/yuki-core && sudo mv /opt/yuki-core.prev /opt/yuki-core
  sudo systemctl start yuki-shd yuki-browserd yuki-core
  ```
  A migration that already ran is not undone. If needed, restore the database from the pre-update backup.
- **Remove:** `sudo yukictl uninstall` backs up, then removes the services and the code. Data, settings, persona and users stay; `--purge` deletes them too. Off-site snapshots are never touched.

## Running next to other services

Yuki is meant to have the host to herself. On a shared host:

- **Nothing else is touched.** The installer refuses paths owned by other users, and never changes SSH, the firewall, other users or other services.
- **Use your own bot and your own key.** Use a separate bot token (a test bot until cutover) and a separate OpenRouter key or budget.
- **Yuki's footprint.** She uses only these paths: `/opt/yuki-core*`, `/etc/yuki`, `/var/lib/yuki`, `/srv/yuki-workspace`, `/run/yuki*`. Her units and users are `yuki-*` and `yuki*`. Port 8787 is used only if the API is on.
- **Who can read the secrets.** Anyone who can become root can read `/etc/yuki/env`. `yukictl doctor` lists other passwordless sudoers and root-run agents as yellow warnings. Decide about each one.

## Development

Requirements: Node.js 24 (`.nvmrc`; at least 22.12) and pnpm 10.

```bash
pnpm install
pnpm build              # tsc build of every package
pnpm check              # typecheck + lint + format check + tests (green before every commit)
pnpm test               # vitest
pnpm dev                # daemon with config/dev.yaml and the fake LLM
pnpm dev:live           # daemon with config/local.yaml and .env (real Discord and models)
pnpm yukictl <cmd>      # the CLI from source (loads .env when present)
pnpm contracts          # regenerate docs/contracts after a contract schema change
pnpm contracts:freeze   # start the compatibility baseline of a new major contract version
```

**Layout.**

```
apps/
  daemon/            composition root: wires everything, process lifecycle
  shd/               shell runner service (yuki-sh)
  browserd/          headless browser service (yuki-browser)
  yukictl/           operator CLI; voicelab/ holds example voice situations and the variants
packages/
  kernel/            Clock, Result, ids, logger, config schema
  events/            event schemas and the write-ahead event bus
  orchestrator/      attention: aggregation, queue, lanes, modes, proactive rules, owner commands
  memory/            SQLite schema access, repositories, search, taint, traces
  context/           context builder, layers, budgets, recall
  llm/               provider interface, OpenRouter, FakeLlm, cost, budget guard
  agent/             agent loop, tool registry, built-in tools
  persona/           persona loading, moods, expressions
  slowloop/          scheduler, heartbeat, nightly, weekly, segmenter, outreach, backup
  perception/        attachments and image captions
  adapters-discord/  Discord text adapter and voice front
  outputs/           sinks, outbox, guards
  stage/             stage signals for an avatar and the hub that derives them
  activity-log/      activity log entries and delivery
  observability/     data contracts, read queries, read-only API
  migrate-hermes/    importer from the previous runtime (not finished)
config/              example.yaml (documented), dev.yaml
persona/             neutral example persona (seeded on install)
migrations/          numbered SQL migrations (never edited once shipped)
deploy/              installer, yukictl wrapper, systemd units, nftables, AppArmor
docs/                architecture.md, configuration.md; contracts/: generated API contract for the viewer
```

**Principles.**

- **Deterministic where possible.** Rhythm, routing, visibility, budgets and scheduling are code; the model supplies content and judgment.
- **Interfaces first.** Every module is a `createX(deps)` factory with a fake for tests.
- **Time and the LLM are always injected.** No test sleeps or calls a real model.
- **Strict typing.** TypeScript strict, ESM, zod at every boundary.
- **Expected failures are values.** They are returned as `Result` values.

**Voicelab** compares voice variants on scripted situations without touching the live database. The repository ships example situations. Keep your own, with your people's details, next to your persona, and pass `--situations <dir> --variants <file>`.

- `pnpm yukictl voicelab` shows the cost.
- `--yes` runs it.
- `voicelab report <run>` gives a blind side-by-side report.
- `rate` and `export` turn your rankings into fine-tune data.

## Versioning and releases

- **Semantic versioning.** The version is in the root `package.json`. Every change is listed in [CHANGELOG.md](CHANGELOG.md), under `[Unreleased]` until it ships.
- **Making a release:**
  1. Move `[Unreleased]` to a new `## [x.y.z] - YYYY-MM-DD` section.
  2. Set the same `version` in `package.json`.
  3. Commit, then push the tag `vx.y.z`.
- **What CI does with the tag.** It checks that the tag, `package.json` and the changelog agree. It builds, tests and packs the release tree. It attaches the tree to a GitHub release whose notes are that changelog section.
- **The API contract has its own version** (`CONTRACT_VERSION`). It appears in every schema and in the `X-Yuki-Contract` header.

## Roadmap

**Planned:**

- read coverage of everything through the API and owner commands;
- a semantic output guard;
- the migration from the previous runtime;
- Twitch and a stage avatar (Discord voice channels are in, see `discord.voice`);
- live sessions across several fronts.

The interfaces for voice, speech and stage outputs already exist.
