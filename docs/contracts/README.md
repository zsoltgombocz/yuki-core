# yuki-core observability contracts (v1)

This folder is everything a separate viewer app needs to talk to a yuki-core daemon. The `*.schema.json` files and `openapi.json` are **generated** from the zod schemas in `packages/observability/src/contracts.ts` (`pnpm contracts`); do not edit them by hand.

Contract version: **2.22.0** (also in every schema as `x-contract-version`, in `GET /api/v1/status` as `contractVersion`, and in the `X-Yuki-Contract` response header). Breaking changes bump the major version and are listed in `CHANGELOG.md`; additions bump the minor version, so clients should ignore unknown fields.

## Files

| File                                                                                    | What it describes                                                                                                                                                                     |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openapi.json`                                                                          | OpenAPI 3.1: every endpoint, parameter and response. Generate the client from this.                                                                                                   |
| `turn-summary.schema.json`                                                              | One agent run as a list row (`GET /turns` items).                                                                                                                                     |
| `run-detail.schema.json`                                                                | `GET /runs/{id}`: summary, taint, model calls, tool calls, messages, links.                                                                                                           |
| `trace.schema.json`                                                                     | `GET /runs/{id}/trace`: the full run trace (`schemaVersion` is the trace's own version).                                                                                              |
| `message-run.schema.json`                                                               | `GET /messages/{id}/run`.                                                                                                                                                             |
| `log-event.schema.json`                                                                 | `GET /logs` items and every SSE `data:` of `GET /logs/stream`.                                                                                                                        |
| `activity-log-entry.schema.json`                                                        | `GET /activity-log` items.                                                                                                                                                            |
| `cost-summary.schema.json`                                                              | `GET /costs`.                                                                                                                                                                         |
| `reminder.schema.json`, `job.schema.json`                                               | `GET /reminders`, `GET /jobs` items.                                                                                                                                                  |
| `status.schema.json`                                                                    | `GET /status`.                                                                                                                                                                        |
| `error.schema.json`                                                                     | Every non-2xx body: `{ "error": { "code", "message", "issues"? } }`.                                                                                                                  |
| `export.schema.json`                                                                    | The JSON document inside the gzip download of `GET /export`.                                                                                                                          |
| `admin-request.schema.json`                                                             | One row of the web platform's admin request DB (`params` parsed), as root re-reads it.                                                                                                |
| `persona-apply-params.schema.json`                                                      | `params` of a `persona_apply` request.                                                                                                                                                |
| `persona-rollback-params.schema.json`                                                   | `params` of a `persona_rollback` request.                                                                                                                                             |
| `admin-result.schema.json`                                                              | Root's result of one admin request (`<admin_dir>/results/<id>.json`).                                                                                                                 |
| `persona-history.schema.json`                                                           | `<admin_dir>/persona-history/index.json`: saved persona versions, newest first.                                                                                                       |
| `persona.schema.json`                                                                   | `GET /persona`: the live persona files with hashes, for the web editor.                                                                                                               |
| `backup-status.schema.json`                                                             | `GET /backup`: last run, jobs and per-target snapshot, check, restore test and last problem.                                                                                          |
| `config-view.schema.json`                                                               | `GET /config`: the live config file, its hash, the parsed config, JSON Schema, key descriptions, read-only keys, env var names set or not.                                            |
| `config-apply-params.schema.json`, `config-rollback-params.schema.json`                 | `config_apply` (`changes` or `yaml`, against `base`) and `config_rollback` admin request params.                                                                                      |
| `config-history.schema.json`                                                            | `<admin_dir>/config-history/index.json`: the saved config files, newest first.                                                                                                        |
| `merge-list.schema.json`, `merge-action-params.schema.json`                             | `GET /merges` (weekly near-duplicate proposals with both entries) and the `merge_apply` / `merge_reject` params `{ id }`.                                                             |
| `mind-timeline.schema.json`, `mind-ideas.schema.json`, `idea-decide-params.schema.json` | `GET /mind/timeline` (major changes with their why), `GET /mind/ideas` (her video ideas) and the `idea_decide` params `{ id, decision }`.                                             |
| `update-params.schema.json`                                                             | `params` of an `update` request (`{ tag }`).                                                                                                                                          |
| `releases.schema.json`                                                                  | `<admin_dir>/releases.json`: the core releases root fetched itself.                                                                                                                   |
| `voicelab-params.schema.json`                                                           | `params` of a `voicelab_estimate` / `voicelab_run` request (a replay of the owner's DM).                                                                                              |
| `voicelab-variants.schema.json`                                                         | `<admin_dir>/voicelab/variants.json`: the variants a web voicelab run may use.                                                                                                        |
| `persona-epoch-new-params.schema.json`                                                  | `persona_epoch_new` params: the persona name the owner confirmed.                                                                                                                     |
| `persona-epoch-revert-params.schema.json`                                               | `persona_epoch_revert` params: the epoch the owner chose to revert.                                                                                                                   |
| `open-promises.schema.json`                                                             | `GET /promises`: every open promise with its person, state, due time and staleness.                                                                                                   |
| `closed-promise.schema.json`                                                            | `GET /promises` `recentlyClosed` items: promises closed or dropped in the last 7 days, with the run that made them.                                                                   |
| `promise-action-params.schema.json`                                                     | `promise_close` / `promise_drop` params: the promise id.                                                                                                                              |
| `mind-graph.schema.json`                                                                | `GET /mind/graph`: her mind's nodes, links and person anchors, now or at a past time.                                                                                                 |
| `mind-event.schema.json`                                                                | `GET /mind/events` items and every SSE `data:` of `GET /mind/stream`.                                                                                                                 |
| `mind-node-detail.schema.json`                                                          | `GET /mind/nodes/{id}`: one node's history, links, thoughts and runs with cost.                                                                                                       |
| `mind-export.schema.json`                                                               | The JSON document inside the gzip download of `GET /mind/export`: graphs at start and end, node histories with itch over time, events, thoughts, runs with cost, daily ticks, counts. |
| `analysis.schema.json`                                                                  | `GET /analysis`: a read-only analysis of a range of local days: warnings, per-day counts, research topics, repeating thoughts, curiosities and promises.                              |
| `thought.schema.json`                                                                   | `GET /mind/thoughts` items.                                                                                                                                                           |
| `memory-item.schema.json`                                                               | `GET /memories` items: one memory with its person, label and revision count.                                                                                                          |
| `memory-detail.schema.json`                                                             | `GET /memories/{id}`: one memory and its revisions, newest first.                                                                                                                     |
| `memory-revert-params.schema.json`                                                      | `memory_revert` params: the memory id and the revision to restore.                                                                                                                    |
| `person-summary.schema.json`                                                            | `GET /people` items: a person with outreach, last DM, last message and counts.                                                                                                        |
| `person-detail.schema.json`                                                             | `GET /people/{id}`: threads, promises, curiosities, facts, mind nodes and recent turns.                                                                                               |
| `search-result.schema.json`                                                             | `GET /search`: grouped hits (people, memories, messages, promises, runs, mind nodes).                                                                                                 |
| `turn-stats.schema.json`                                                                | `GET /turns/stats`: how many turns match, by kind and outcome, and their cost.                                                                                                        |
| `activity-log-stats.schema.json`                                                        | `GET /activity-log/stats`: how many lines match, per category.                                                                                                                        |

## Connecting

- **Address:** `http://127.0.0.1:8787` by default (config `observability.api.host`/`port`; any single IP address of the host, never a wildcard). The API is plain HTTP with a bearer token and assumes no network setup: keep it on loopback and call it from a server-side component on the same host (as yuki-web does), or reach it through a VPN, a TLS reverse proxy or an SSH tunnel. A browser app on another origin must be listed in `observability.api.cors_origins`.
- **Auth:** every request sends `Authorization: Bearer <token>` (the owner's token from `/etc/yuki/env`, `YUKI_API_TOKEN`). Never put the token in a URL or in browser storage. 401 means missing or wrong.
- **Read-only:** only `GET` (and `HEAD`). 405 for anything else.
- **Limits:** 429 with `Retry-After` when rate limited; lists are capped by `max_page_size` and by `max_response_bytes` (a capped list still returns a `nextCursor`); 413 for one object that is too large; 503 when the log store is off or too many streams are open.

## Conventions

- JSON bodies use **camelCase**; query parameters use **snake_case** (`run_id`, `after_id`).
- Times are ISO 8601 UTC (`2026-12-12T10:05:00.000Z`). Cost days (`/costs`) are local days in the daemon's timezone.
- Lists are **newest first** (reminders: soonest due first; jobs: by name) and return `{ "items": [...], "nextCursor": "…" | null }`. Pass `cursor=<nextCursor>` with the same filters for the next page. Cursors are opaque.
- Filters: `since` (inclusive), `until` (exclusive), `lane` or `channel` (lane id like `discord:ch:123`, a channel name `general`/`#general`, or a DM name `DM with Morgan`), `person` (`discord:…` or a display name), `outcome` (turns), `level` (minimum; logs), `module`, `run_id`, `event_id`, `category` and `person` (activity log), `status` (reminders, memories), `kind` (turns, memories), `role`/`model` (costs), `q` (case-insensitive text), `limit` (default 50). An unknown or repeated parameter or a bad value → 400 with `issues`.
- Ids: run ids are ULID-like strings; `GET /messages/{id}/run` takes a **Discord message id** (or an internal message id). Yuki's message resolves to the run that wrote it; a user's message resolves to the run that answered it.

## Live log tail

`GET /api/v1/logs/stream?level=warn&module=runner` returns `text/event-stream`:

```
: connected

id: 1042
event: log
data: {"id":1042,"time":"…","level":"warn","module":"runner","lane":"discord:ch:1","runId":"01…","eventId":null,"msg":"…","fields":{…}}

: ping
```

A `: ping` comment arrives every 15 s. To resume after a disconnect, send `Last-Event-ID: <last id>` (or `after_id=`); events after it are replayed first. Use a fetch-based SSE client (for example `@microsoft/fetch-event-source`), because the browser's `EventSource` cannot send the Authorization header.

## What the viewer shows

1. **Turns:** `GET /turns` with date range, lane, person, outcome and `q`. Rows show time, lane name, person, outcome, models (`fallback` flag), tools (failed ones marked), latency, cost, and the question and reply previews.
2. **Turn view:** `GET /runs/{id}` plus `GET /runs/{id}/trace` (when `run.hasTrace`):
   - `trace.turn`: why the orchestrator ran it (`reason`, aggregated events, priority, wait);
   - `trace.context.layers`: per layer `tokens`, included `items` (id and kind) and `dropped` (trimmed by the budget);
   - `trace.llm[]`: each `request` exactly as sent and the raw `response` (mood tag, tool calls, model, fallback, tokens, cost, latency) or `error`;
   - `trace.tools[]`: arguments and results (`truncated` when capped);
   - `trace.rationale`: show its `label`; it is the model's own explanation, not verified;
   - `trace.repetition`, `trace.guard`, `trace.delivery`: guard decisions and the final text and delivery status;
   - log lines: `GET /logs?run_id=…`; activity log lines: `GET /activity-log?run_id=…` (`run.links` has both).
3. **Live logs:** the SSE stream with level and module filters.
4. **Costs:** `GET /costs?since=…`, grouped by `day` and `role`; `budget` holds today's spend and limit.
5. **Jobs and reminders:** `GET /jobs`, `GET /reminders?status=pending`.
6. **Memories:** `GET /memories?q=…` (full-text, best match first; without `q` newest first) and `GET /memories/{id}` with its revisions. Reverting one is an admin request `memory_revert` with `{ "id", "rev" }`; the result codes `unknown_memory` (no such memory or revision) and `memory_failed` (the memory store refused it: its code leads the message) are added. A repository check and a restore test are admin requests `backup_check` and `backup_restore_test` without params, like `backup_run` (`busy` while any of them runs). The config file is read with `GET /config` and changed by the admin requests `config_apply` and `config_rollback` (TOTP); their result codes `invalid_config` (with `problems`: path and message), `read_only_key`, `secret_value`, `stale` and `rolled_back` (the daemon did not come back on the new file; the old one is back), and the result fields `paths` (changed keys, never values) and `deprecations`. Weekly merge proposals are listed with `GET /merges?status=open|all|…` and decided with `merge_apply` / `merge_reject` (`{ id }`, no step-up: an applied merge is revertible from the memory's history); codes `unknown_merge` and `merge_failed`. Her video ideas are decided with `idea_decide` (`{ id, decision: accept | defer | decline }`, no step-up; codes `unknown_idea`, `idea_failed`); nothing is produced automatically. `doctor_run` (no params) runs `yukictl doctor` as root; its result carries `checks` (name, ok, warn, detail) and `doctor` (counts).
7. **People:** `GET /people` (the most recent DM first) and `GET /people/{id}` (with `pages`: her pages about them, one per compartment). A thread that is a time-bound activity has `endsAt` (memory items everywhere). Ids contain a colon (`discord:…`); encode it or not, both work.
8. **Search:** `GET /search?q=…&limit=5`: one call, six groups, each hit with `id`, `kind`, `title`, `snippet`, `personName`, `when`, `visibility` (null for people) and `runId`.
9. **Counts:** `GET /turns/stats` and `GET /activity-log/stats` take the filters of their lists and return totals for filter chips and headers.
10. **Mind export:** `GET /mind/export?from=…&to=…` is a gzip download like `/export` (same day validation and limits). Analyse `nodes[].itch` and `itchAtStart` for the itch at the end and start of the range, `nodes[].scoreSeries` for the itch over time, `events` to replay the range on `graphAtStart`, `runs` for what research cost, and `ticks` against `innerLifeCapUsd`.
11. **Analysis:** `GET /analysis?from=…&to=…` (at most 31 local days, the same day validation as the exports) answers one JSON document. `warnings` come first, each with a plain `text`, the `days` it concerns and the `numbers` behind it; `days[]` has per day thoughts (outward, inward, and how many were judged by their words), thought ticks, research and discovery runs, web slots, heartbeats by kind, inner-life spend against its cap and total spend. `webSlots` and `heartbeats` are null for days before their bounded logs reach back (`coverage`). `topics`, `repetition` (the rumination guard's own rule, with example clusters labelled by visibility), `curiosities` and `promises` summarise the range. It changes nothing. Since 2.20.0, `GET /backup` targets also carry `lastProblem`: the last failed step, kept after a later success.
12. **Right now:** `GET /status` → `now`: `running` runs, `lanes` that moved today, `jobRunning`, and `research` (the curiosity a research run is on). `mind.webSlot` is the hourly web slot (free or not and why, who has it, the day's count, when the next opens, the curiosity planned for it) and `mind.facing` counts the last 24 hours of thoughts that turned outward or inward (each thought has `facing` too). A run a restart broke off ends with the outcome `interrupted`.
13. **Deep links:** `/runs/{runId}` and `/messages/{discordMessageId}` (resolve through `GET /messages/{id}/run`). Activity log lines in Discord link to `{viewer_base_url}/runs/{runId}` when the daemon has `observability.viewer_base_url`.

Private content (DMs, private traces) is served to the owner token. The viewer is a single-user, owner-only tool: do not add sharing, do not cache responses on shared storage, and keep it reachable only through a private path you control (VPN, TLS proxy with authentication, SSH tunnel).
