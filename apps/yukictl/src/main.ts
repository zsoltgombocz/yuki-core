/** Process entry point of yukictl. */
import { spawnSync } from 'node:child_process';
import { chownSync, existsSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createLaneNamer } from '@yuki/context';
import { createNullLogger, createSystemClock, err, loadConfig, type Config } from '@yuki/kernel';
import { createPersonRepository, createTraceStore, openDatabase } from '@yuki/memory';
import { formatRunLine, parseSince, readRunLog } from './logs.js';
import { formatTrace, resolveTraceRun } from './trace.js';
import { voicelabCommand } from './voicelab/cli.js';
import { resolveConfigPath } from './config-path.js';
import { waitForDaemon } from './daemon-health.js';
import { backupPing, backupPurge, backupRun, backupStatus } from './backup.js';
import { exportCommand } from './export.js';
import { analysisExportCommand } from './export-analysis.js';
import {
  realWebSystem,
  type WebSource,
  WEB_PATHS,
  WEB_USER,
  webDisable,
  webEnable,
  writeSetupToken,
} from './web.js';
import {
  ADMIN_AUDIT_LOG,
  BACKUP_UNIT,
  INSTALLER,
  processAdminRequests,
  UPDATE_UNIT,
  type UpdateSystem,
} from './admin.js';
import { fetchReleases, readCoreVersion, readReleaseRepo } from './releases.js';
import { statusCommand } from './status.js';
import { realVoicelabSystem } from './voicelab-system.js';
import {
  downloadWebRelease,
  findGithubToken,
  GITHUB_TOKEN_FILE,
  readWebPin,
} from './web-release.js';
import { fileURLToPath } from 'node:url';
import { mergeOutcomeSchema, mergesCommand } from './merges.js';
import { proposalsCommand } from './proposals.js';
import { selfCommand } from './self.js';
import { formatDoctor, realSystem, runDoctor } from './doctor.js';
import { epochOutcomeSchema, personaEpochCommand } from './persona-epoch.js';
import { personaSync } from './persona-sync.js';
import { talkCommand, talkOutcomeSchema } from './talk.js';
import {
  ideaOutcomeSchema,
  labelOutcomeSchema,
  mindApplyOutcomeSchema,
  mindCommand,
  revertOutcomeSchema,
} from './mind.js';
import { productionsCommand, reviewOutcomeSchema } from './productions.js';
import { contentCommand, contentOutcomeSchema } from './content.js';
import { mindExportCommand } from './mind-export.js';
import { mindLabelsCommand } from './mind-labels.js';
import { analyzeCommand } from './analyze.js';
import { heartbeatsCommand, promiseCommand, promiseOutcomeSchema } from './promises.js';
import { memoryCommand, memoryForgetOutcomeSchema, memoryOutcomeSchema } from './memory.js';
import { peopleCommand, peopleOutcomeSchema } from './people.js';
import { createInterface } from 'node:readline/promises';

const USAGE = `Config: --config <file>, else $YUKI_CONFIG, else /etc/yuki/config.yaml, else config/local.yaml.

usage:
  yukictl status [--json] [--config <file>]
      One short look: version and service, mode, today's spend against the budget, when someone
      last wrote and she last replied, the mind, the last backup per target, optional features.
  yukictl logs [--lane <name|id>] [--since <HH:MM|30m|2h|1d|ISO>] [--limit <n>] [--config <file>]
      One line per agent run: time, lane, kind, outcome, model, tools (! = failed), latency, cost.
  yukictl trace <run-id | message-id | discord-message-id> [--full] [--config <file>]
  yukictl trace --last [--lane <name|id>] [--full] [--config <file>]
      The debug trace of one run, layer by layer (owner only; private content included).
  yukictl voicelab [--only <ids>] [--variant <ids>] [--samples <n>] [--situations <dir>] [--variants <file>] [--metrics] [--yes] [--config <file>]
      Compare voice variants on test situations (apps/yukictl/voicelab). Shows the cost estimate;
      --yes calls the models and stores the outputs in {data_dir}/voicelab/<timestamp>/.
      --samples n: n replies per situation × variant (default 1). Never touches the live database.
      --metrics: afterwards, per variant: average reply length, share asking about the person,
      share opening a new topic (small utility-model calls).
  yukictl voicelab replay --from "YYYY-MM-DD HH:MM" --to "YYYY-MM-DD HH:MM" [--config <file>]
      Owner only: the owner's DM in that span as situations (each run of owner messages is a
      turn, with the real history before it) in {data_dir}/voicelab/replays/, private.
  yukictl voicelab metrics <run> [--config <file>]
      The per-variant metrics of an existing run (metrics.json).
  yukictl voicelab report <run> [--html] [--config <file>]
      Blind side-by-side report of a run (labels shuffled per situation) and key.json to unblind.
  yukictl voicelab rate <run> [--config <file>]
      Write the run's rankings.yaml template (order labels best first, optional note and edit).
  yukictl voicelab export <run> [--config <file>]
      Training data from the rankings: {data_dir}/finetune/<run>/sft.jsonl and dpo.jsonl.
      Only models in finetune.export_models are exported; Anthropic models never are.
  yukictl backup status [--config <file>]
      Last backup, snapshot ids, check and restore-test results per restic target, and each
      target's last problem (kept after a later success).
  yukictl backup ping [<target>] [--json] [--config <file>]
      Whether each restic target answers (read-only restic cat config, 15 s limit), with the
      target secrets of this environment: ok, or unreachable / not_initialized / restic_failed.
      The doctor runs it as yuki with /etc/yuki/env.
  yukictl backup run [--config <file>]
      Run the daily backup now (DB copy, export, restic to every target).
  yukictl promise list | done <id> | drop <id> [--json] [--config <file>]
      Open promises (who, whether they wait on someone, due time, stale); done closes one
      as kept, drop archives one that is no longer wanted. Both write an activity log line.
  yukictl memory search <text> [--kind <kind>] [--person <id|name>] [--json] [--config <file>]
  yukictl memory show <id> [--json] [--config <file>]
  yukictl memory revert <id> <rev> [--json] [--config <file>]
  yukictl memory forget <id> [--json] [--config <file>]
      Every memory (all compartments, with their labels): full-text search, one entry with its
      revisions, restoring a revision (the revert is a new revision and an activity log line),
      and forgetting one for good the way her forget tool does (cannot be undone).
  yukictl mind [status] | curiosities | thoughts [n] | show <id> [--json] [--config <file>]
      Her mind: open curiosities with their itch, the thought stream, one node's history and cost.
  yukictl productions [list] | show <id> | start <id> [--note <text>] [--json] [--config <file>]
  yukictl productions new "<title>" --note "<what it should be about>" [--json] [--config <file>]
  yukictl productions review <id> approve|changes|reject [--note <text>] [--json] [--config <file>]
      Short videos: an accepted video idea waits until you start it; new starts one on a topic
      of yours. Then she researches and writes the script (fact marks, sources), and it waits for
      your review: approve freezes it, changes (with --note) sends it back, reject ends it.
      The web's Productions page does the same.
  yukictl content [list] [--json] [--config <file>]
      Her content hub: posts, threads, replies and video items with their status, newest change
      first; items waiting for you are marked. The web's Content page decides, approves (exactly
      the version shown), edits, plans the day of posting, attaches your picture and records
      the URL once you posted it by hand.
  yukictl content apply new|decide|approve|edit|publish|plan|image --json [--config <file>]
      One owner action with its params as JSON on stdin (what the web's admin requests run).
  yukictl mind apply mind_transition|capability_decide|ask_answer|mode_set --json [--config <file>]
      One owner action on her mind with its params as JSON on stdin (what the web's admin
      requests run): move a node, grant or decline what she lacks, answer her question, or set
      the mode the daemon starts with.
  yukictl mind revert <event id> [--json] [--config <file>]
      Undo one change of her mind (a node's previous values come back; a new node is archived).
      The undo is itself an event. The web's Mind page does the same.
  yukictl mind export [--from <YYYY-MM-DD>] [--to <YYYY-MM-DD>] [--out <file>] [--config <file>]
      What her mind did in a day (default today) or a range of local days, for analysis: the graph
      at the start and the end, every node's history and itch over time, events, thoughts, runs
      with cost, daily ticks and counts. gzip JSON (plain JSON when --out ends with .json),
      written 0600. The same document as GET /api/v1/mind/export.
  yukictl mind labels [status] | fill [--limit N] [--dry-run] [--json] [--config <file>]
      Short labels (at most 32 characters) of her mind's nodes for the owner's Mind page. status
      counts them and estimates a fill; fill names the nodes without one through the cheap utility
      model (about 40 per call, recorded with its cost; the daily budget guard stops it). Run it as
      root: it runs as yuki with /etc/yuki/env. The daemon's mind_labels job does the same hourly.
  yukictl analyze [--from <YYYY-MM-DD>] [--to <YYYY-MM-DD>] [--json] [--config <file>]
      Read-only analysis of her inner life over local days (default the last 7, at most 31):
      warnings first (a topic taking over research, inward days, repeating thoughts, web slots
      under- or over-used, the inner-life cap, silent days, promise-heavy heartbeats,
      interrupted runs), then per day thoughts, ticks, research, web slots, heartbeats and
      spend; topics, repetition examples, curiosities and promises. The same as
      GET /api/v1/analysis.
  yukictl heartbeats [--json] [--config <file>]
      The last 24 hours of heartbeats by kind (promise, roam, inner, rest) and whether one dominates.
  yukictl doctor [--quiet] [--json] [--config <file>]
      Check the installation (run as root): permissions, sandbox isolation, egress rules,
      services, secrets. Green/red per line; exits non-zero when a check fails.
  yukictl talk sessions [--json]
  yukictl talk revoke <session id> [--json]
      Sessions of the talk page (run as yuki on a server). The Discord ids in
      talk.discord_login log in there; sessions lists every login and whether it is still let
      in, revoke ends one.
  yukictl talk requests [--json]
  yukictl talk decide <discord:id> approve|reject|block|undo [--json]
  yukictl talk voice <discord:id> on|off [--json]
  yukictl talk invite <discord id> [--name <name>] [--voice] [--json]
      Requests to talk from other accounts and the owner's answers: undo makes a decided
      request wait again (or withdraws an unused invitation), voice gives an approved request
      her voice, invite lets an account in before it asks (it confirms being 18 or older on its
      first login).
  yukictl people rename <person id> --name <name> [--json]
  yukictl people forget <person id> --confirm <their name> [--json]
      The people she knows: rename sets the name she knows them by; forget forgets a person for
      good (their talk page conversation, what is private to them alone, their talk sessions
      and request), never the owner, and only with their current name typed again. Anything
      shared with others stays.
  yukictl merges list | apply <id…> | reject <id…> [--config <file>]
      Near-duplicate merges proposed by the weekly consolidation (merge_mode: propose).
  yukictl proposals list | show <id> | apply <id> | reject <id…> [--config <file>]
      Yuki's proposed persona changes. Never applied automatically; apply shows the diff first.
  yukictl persona new-epoch [--yes] [--json]
      A clean start for a new persona: archive (never delete) the old persona's own memories
      (self, journal, lessons, notes, lore, day log, her own curiosities), unused share pool
      items and her notes folder; keep person facts, threads, promises and shared history.
      From then on the context shows the old persona's messages only as summaries.
  yukictl persona epochs [--json]
  yukictl persona revert-epoch [--yes] [--json]
      Undo the active epoch: archived memories, share items and notes come back.
  yukictl persona check <path> [--config <file>]
  yukictl persona sync <path> [--yes] [--config <file>]
      Install the persona files of a checkout (<path>/persona, or <path> itself) into the
      persona directory: validated like the daemon loads them, shown as a diff, installed
      after a yes (run as root on the server). With the web platform, edit the persona there;
      sync is for restoring a backup (<restore dir>/export) or a server without the web.
  yukictl export [--from <YYYY-MM-DD>] [--to <YYYY-MM-DD>] [--traces] [--out <file>] [--config <file>]
      A day (default today) or a range of local days as one gzip JSON file: activity log, runs,
      logs, outreach decisions, messages, memories, costs (and traces with --traces). Private
      content: the file is written 0600. The same document as GET /api/v1/export.
  yukictl export analysis [--from <YYYY-MM-DD>] [--to <YYYY-MM-DD>] [--anonymize] [--out <file>] [--config <file>]
      One JSON bundle for an AI to analyse (README header, mind at start and end, every loop
      step, State blocks, the prompts of her replies, conversations, commitments, capabilities,
      asks, costs, KPIs). Owner only (0600); --anonymize replaces person ids, names and
      Discord ids for sharing.
      The same document as GET /api/v1/export/analysis.
  yukictl web enable [--from <yuki-web-vX.Y.Z-linux-x64.tar.gz>] | disable | setup | reset-password
      The web platform (root, on the server). enable installs it next to yuki-core (own uid,
      unit, web.enabled, API token): the yuki-web release pinned by this core, downloaded and
      checksum-verified (private repositories: a token in /etc/yuki/github-token, or gh auth
      login as root or as your user), or --from a tarball offline; setup and reset-password print a one-time link (30 min)
      to set the password and TOTP.
  yukictl admin process-requests [--config <file>]
      Run the web platform's pending admin requests (persona apply and rollback): re-validated,
      history saved, installed, daemon restarted. Started by yuki-admin.path and .timer as root;
      locally, run it yourself after applying in the web.
  yukictl self [--config <file>]
      What Yuki has learned about herself (memory kind self), newest first.
  yukictl backup purge <memory_id> [--config <file>]
      How to remove a memory from older snapshots (run on the homelab; see README.md, Backups).`;

function main(): number | Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      lane: { type: 'string' },
      since: { type: 'string' },
      limit: { type: 'string', default: '200' },
      'dry-run': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      last: { type: 'boolean' },
      full: { type: 'boolean' },
      quiet: { type: 'boolean' },
      json: { type: 'boolean' },
      metrics: { type: 'boolean' },
      request: { type: 'string' },
      yes: { type: 'boolean' },
      html: { type: 'boolean' },
      only: { type: 'string' },
      variant: { type: 'string' },
      samples: { type: 'string', default: '1' },
      situations: { type: 'string', default: 'apps/yukictl/voicelab' },
      variants: { type: 'string', default: 'apps/yukictl/voicelab/variants.yaml' },
      from: { type: 'string' },
      to: { type: 'string' },
      traces: { type: 'boolean' },
      out: { type: 'string' },
      epoch: { type: 'string' },
      kind: { type: 'string' },
      person: { type: 'string' },
      note: { type: 'string' },
      anonymize: { type: 'boolean' },
      name: { type: 'string' },
      voice: { type: 'boolean' },
      confirm: { type: 'string' },
    },
  });
  const cmd = positionals[0];
  if (
    values.help === true ||
    (cmd !== 'logs' &&
      cmd !== 'status' &&
      cmd !== 'trace' &&
      cmd !== 'voicelab' &&
      cmd !== 'backup' &&
      cmd !== 'merges' &&
      cmd !== 'proposals' &&
      cmd !== 'paths' &&
      cmd !== 'self' &&
      cmd !== 'persona' &&
      cmd !== 'export' &&
      cmd !== 'web' &&
      cmd !== 'admin' &&
      cmd !== 'promise' &&
      cmd !== 'memory' &&
      cmd !== 'heartbeats' &&
      cmd !== 'mind' &&
      cmd !== 'productions' &&
      cmd !== 'content' &&
      cmd !== 'analyze' &&
      cmd !== 'talk' &&
      cmd !== 'people' &&
      cmd !== 'doctor')
  ) {
    console.log(USAGE);
    return cmd === undefined || values.help === true ? 0 : 2;
  }
  const file = resolveConfigPath(values.config, process.env, process.cwd());
  const loaded = loadConfig(file, { env: process.env });
  if (!loaded.ok) {
    console.error(`config error in ${file}:\n${JSON.stringify(loaded.error, null, 2)}`);
    return 2;
  }
  const { config, deprecations } = loaded.value;
  const clock = createSystemClock();
  if (cmd === 'voicelab')
    return voicelabCommand(
      {
        positionals: positionals.slice(1),
        yes: values.yes === true,
        html: values.html === true,
        ...(values.only !== undefined ? { only: values.only } : {}),
        ...(values.variant !== undefined ? { variant: values.variant } : {}),
        samples: values.samples,
        situationsDir: values.situations,
        variantsFile: values.variants,
        metrics: values.metrics === true,
        ...(values.request !== undefined ? { request: values.request } : {}),
        ...(values.out !== undefined ? { out: values.out } : {}),
        ...(values.from !== undefined ? { from: values.from } : {}),
        ...(values.to !== undefined ? { to: values.to } : {}),
      },
      {
        config,
        clock,
        logger: createNullLogger(),
        out: (line) => {
          console.log(line);
        },
        env: process.env,
      },
    );
  const since = parseSince(values.since, clock.now(), config.timezone);
  if (!since.ok) {
    console.error(since.error);
    return 2;
  }
  if (cmd === 'status')
    return statusCommand(
      config,
      { json: values.json === true },
      {
        clock,
        out: (l) => {
          console.log(l);
        },
        version: readCoreVersion(fileURLToPath(new URL('../../../package.json', import.meta.url))),
        serviceState: () => {
          const r = spawnSync('systemctl', ['is-active', 'yuki-core'], {
            encoding: 'utf8',
            timeout: 10_000,
          });
          const state = typeof r.stdout === 'string' ? r.stdout.trim() : '';
          return r.error || state === '' ? undefined : state;
        },
      },
    );
  if (cmd === 'trace') return trace(config, positionals[1], values);
  if (cmd === 'web') {
    const sub = positionals[1];
    const sys = realWebSystem((c, a) => {
      // Longer than yuki-core's stop timeout (TimeoutStopSec=120) plus a start: a restart that
      // waits for running background jobs must not be cut off and reported as a failure.
      const r = spawnSync(c, a, { encoding: 'utf8', timeout: 300_000 });
      const timedOut = r.error !== undefined && r.status === null;
      return {
        code: r.status ?? -1,
        stdout: r.stdout,
        stderr: timedOut
          ? `timed out after 300 s; it may still finish: check systemctl status`
          : r.stderr,
      };
    });
    const io = {
      out: (l: string) => {
        console.log(l);
      },
      err: (l: string) => {
        console.error(l);
      },
    };
    if (process.getuid?.() !== 0) {
      console.error('yukictl web: run it as root on the server: sudo yukictl web …');
      return 1;
    }
    const deps = {
      paths: { ...WEB_PATHS, dataDir: config.web.data_dir, adminDir: config.web.admin_dir },
      sys,
      clock,
      ...io,
    };
    if (sub === 'enable') {
      let source: WebSource;
      if (values.from !== undefined) source = { from: values.from };
      else {
        // The yuki-web release pinned in this core's package.json.
        const pin = readWebPin(fileURLToPath(new URL('../../../package.json', import.meta.url)));
        if (!pin.ok) {
          console.error(pin.error);
          return 1;
        }
        const found = findGithubToken({
          tokenFile: GITHUB_TOKEN_FILE,
          sudoUser: process.env.SUDO_USER,
          run: (c, a) => {
            const r = spawnSync(c, a, { encoding: 'utf8', timeout: 20_000 });
            return { code: r.status ?? -1, stdout: r.stdout };
          },
        });
        if (found.source === 'unsafe_file') {
          console.error(found.message);
          return 1;
        }
        // Where the token came from, never the token itself.
        console.log(
          found.source === 'none'
            ? 'no GitHub token: downloading anonymously (public repositories only)'
            : `GitHub token from ${found.source === 'file' ? GITHUB_TOKEN_FILE : found.source === 'gh_root' ? "root's gh login" : `${process.env.SUDO_USER ?? 'the sudo user'}'s gh login`}`,
        );
        source = {
          pin: pin.value,
          download: (dir) =>
            downloadWebRelease({
              pin: pin.value,
              dir,
              token: found.token,
              fetchFn: fetch,
              tokenHint: `put a token with read access in ${GITHUB_TOKEN_FILE} (root:root 0600), or run \`gh auth login\` as root or as your user`,
            }),
        };
      }
      return webEnable(config, source, deps).then((r) => {
        if (!r.ok) console.error(r.error.message);
        return r.ok ? 0 : 1;
      });
    }
    if (sub === 'disable') {
      const r = webDisable(deps);
      if (!r.ok) console.error(r.error.message);
      return r.ok ? 0 : 1;
    }
    if (sub === 'setup' || sub === 'reset-password') {
      const r = writeSetupToken(config, sub === 'setup' ? 'setup' : 'reset', deps);
      if (!r.ok) {
        console.error(r.error.message);
        return 1;
      }
      console.log(
        sub === 'setup'
          ? 'Open this link once, within 30 minutes, to set your password and TOTP:'
          : 'Open this link once, within 30 minutes: it replaces the password and TOTP and ends every session:',
      );
      console.log(r.value);
      console.log(
        '(Reach the address through your VPN, reverse proxy or SSH tunnel: README.md, Web platform.)',
      );
      return 0;
    }
    console.error(
      'usage: sudo yukictl web enable [--from <tarball>] | disable | setup | reset-password',
    );
    return 2;
  }
  if (cmd === 'admin') {
    if (positionals[1] !== 'process-requests') {
      console.error('usage: sudo yukictl admin process-requests');
      return 2;
    }
    const isRoot = process.getuid?.() === 0;
    const run = (c: string, a: readonly string[]): number =>
      spawnSync(c, a, { encoding: 'utf8', timeout: 120_000 }).status ?? -1;
    const pkgFile = fileURLToPath(new URL('../../../package.json', import.meta.url));
    // Updates from the web run only as root on an installed server.
    const updates: UpdateSystem | undefined =
      isRoot && existsSync(INSTALLER)
        ? {
            installed: () => {
              const core = readCoreVersion(pkgFile) ?? '0.0.0';
              let web: string | null = null;
              try {
                web = readlinkSync('/opt/yuki-web/current');
              } catch {
                web = null;
              }
              return { core, web };
            },
            fetchReleases: (installed) => {
              const repo = readReleaseRepo(pkgFile);
              if (repo === undefined)
                return Promise.resolve(err(`${pkgFile} names no releaseRepo`));
              const found = findGithubToken({
                tokenFile: GITHUB_TOKEN_FILE,
                sudoUser: undefined,
                run: (c, a) => {
                  const x = spawnSync(c, a, { encoding: 'utf8', timeout: 20_000 });
                  return { code: x.status ?? -1, stdout: x.stdout };
                },
              });
              return fetchReleases({
                repo,
                token: found.token,
                fetchFn: fetch,
                installed,
                now: clock.now(),
              });
            },
            running: () => run('systemctl', ['is-active', '--quiet', UPDATE_UNIT]) === 0,
            start: (tag, resultFile) =>
              run('systemd-run', [
                `--unit=${UPDATE_UNIT}`,
                '--collect',
                '--quiet',
                '--setenv=HOME=/root',
                INSTALLER,
                '--update',
                '--version',
                tag,
                '--result',
                resultFile,
              ]) === 0,
          }
        : undefined;
    return processAdminRequests({
      paths: {
        dataDir: config.web.data_dir,
        adminDir: config.web.admin_dir,
        personaDir: config.paths.persona_dir,
        auditLog: isRoot ? ADMIN_AUDIT_LOG : join(config.web.admin_dir, 'admin-audit.log'),
      },
      sys: {
        requestsOwnerUid: () => {
          if (!isRoot) return process.getuid?.();
          const u = spawnSync('id', ['-u', WEB_USER], { encoding: 'utf8' });
          return u.status === 0 ? Number(u.stdout.trim()) : undefined;
        },
        ownAsRoot: (path) => {
          if (isRoot) chownSync(path, 0, 0);
        },
        restartDaemon: () => isRoot && run('systemctl', ['restart', 'yuki-core']) === 0,
        ...(updates ? { updates } : {}),
        // Config edits from the web: root installs /etc/yuki/config.yaml and waits for the daemon.
        ...(isRoot && existsSync(INSTALLER)
          ? {
              config: {
                file,
                ownConfig: (path) => {
                  run('chown', ['root:yuki', path]);
                },
                ownForWeb: (path) => {
                  run('chown', [`root:${WEB_USER}`, path]);
                },
                restart: () => run('systemctl', ['restart', 'yuki-core']) === 0,
                healthy: () =>
                  waitForDaemon({
                    unit: 'yuki-core',
                    api:
                      config.observability.api.enabled || config.web.enabled
                        ? {
                            host: config.observability.api.host,
                            port: config.observability.api.port,
                          }
                        : undefined,
                    nowMs: () => clock.nowMs(),
                    sleep: (ms) =>
                      new Promise((resolve) => {
                        // eslint-disable-next-line no-restricted-globals -- a CLI process waiting for systemd, not scheduling
                        setTimeout(resolve, ms);
                      }),
                  }),
              },
            }
          : {}),
        // Persona epochs from the web: the epoch command as yuki (on a server), else as this user.
        personaEpoch: (request) => {
          const args = [
            fileURLToPath(import.meta.url),
            'persona',
            request.kind === 'new' ? 'new-epoch' : 'revert-epoch',
            '--yes',
            '--json',
            '--config',
            file,
            ...(request.kind === 'revert' ? ['--epoch', request.epochId] : []),
          ];
          const r = isRoot
            ? spawnSync('runuser', ['-u', 'yuki', '--', process.execPath, ...args], {
                cwd: '/var/lib/yuki',
                encoding: 'utf8',
                timeout: 120_000,
              })
            : spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 120_000 });
          const last = r.stdout.trim().split('\n').at(-1) ?? '';
          try {
            const o = epochOutcomeSchema.safeParse(JSON.parse(last));
            return o.success ? o.data : undefined;
          } catch {
            return undefined;
          }
        },
        // Promises from the web: the promise command as yuki (on a server), else as this user.
        promise: (action, id) => {
          const args = [
            fileURLToPath(import.meta.url),
            'promise',
            action,
            id,
            '--json',
            '--config',
            file,
          ];
          const r = isRoot
            ? spawnSync('runuser', ['-u', 'yuki', '--', process.execPath, ...args], {
                cwd: '/var/lib/yuki',
                encoding: 'utf8',
                timeout: 60_000,
              })
            : spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60_000 });
          const last = r.stdout.trim().split('\n').at(-1) ?? '';
          try {
            const o = promiseOutcomeSchema.safeParse(JSON.parse(last));
            return o.success ? o.data : undefined;
          } catch {
            return undefined;
          }
        },
        // The doctor from the web: root runs the same checks as `sudo yukictl doctor`.
        ...(isRoot ? { doctor: () => runDoctor(config, realSystem) } : {}),
        // Content actions from the web: the content command as yuki, the params on stdin.
        content: (action, params) => {
          const args = [
            fileURLToPath(import.meta.url),
            'content',
            'apply',
            action,
            '--json',
            '--config',
            file,
          ];
          const input = JSON.stringify(params);
          const r = isRoot
            ? spawnSync('runuser', ['-u', 'yuki', '--', process.execPath, ...args], {
                cwd: '/var/lib/yuki',
                encoding: 'utf8',
                timeout: 60_000,
                input,
              })
            : spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60_000, input });
          const last = r.stdout.trim().split('\n').at(-1) ?? '';
          try {
            const o = contentOutcomeSchema.safeParse(JSON.parse(last));
            return o.success ? o.data : undefined;
          } catch {
            return undefined;
          }
        },
        // Script reviews from the web: the productions command as yuki (on a server), else as this user.
        productionReview: (id, decision, note) => {
          const args = [
            fileURLToPath(import.meta.url),
            'productions',
            ...(decision === 'start' ? ['start', id] : ['review', id, decision]),
            ...(note !== undefined && note !== '' ? ['--note', note] : []),
            '--json',
            '--config',
            file,
          ];
          const r = isRoot
            ? spawnSync('runuser', ['-u', 'yuki', '--', process.execPath, ...args], {
                cwd: '/var/lib/yuki',
                encoding: 'utf8',
                timeout: 60_000,
              })
            : spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60_000 });
          const last = r.stdout.trim().split('\n').at(-1) ?? '';
          try {
            const o = reviewOutcomeSchema.safeParse(JSON.parse(last));
            return o.success ? o.data : undefined;
          } catch {
            return undefined;
          }
        },
        // A video on the owner's own topic: the productions command as yuki.
        productionNew: (title, pitch) => {
          const args = [
            fileURLToPath(import.meta.url),
            'productions',
            'new',
            title,
            '--note',
            pitch,
            '--json',
            '--config',
            file,
          ];
          const r = isRoot
            ? spawnSync('runuser', ['-u', 'yuki', '--', process.execPath, ...args], {
                cwd: '/var/lib/yuki',
                encoding: 'utf8',
                timeout: 60_000,
              })
            : spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60_000 });
          const last = r.stdout.trim().split('\n').at(-1) ?? '';
          try {
            const o = reviewOutcomeSchema.safeParse(JSON.parse(last));
            return o.success ? o.data : undefined;
          } catch {
            return undefined;
          }
        },
        // Owner actions on the one mind from the web: the mind command as yuki, the params on stdin.
        mindAction: (action, params) => {
          const args = [
            fileURLToPath(import.meta.url),
            'mind',
            'apply',
            action,
            '--json',
            '--config',
            file,
          ];
          const input = JSON.stringify(params);
          const r = isRoot
            ? spawnSync('runuser', ['-u', 'yuki', '--', process.execPath, ...args], {
                cwd: '/var/lib/yuki',
                encoding: 'utf8',
                timeout: 60_000,
                input,
              })
            : spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60_000, input });
          const last = r.stdout.trim().split('\n').at(-1) ?? '';
          try {
            const o = mindApplyOutcomeSchema.safeParse(JSON.parse(last));
            return o.success ? o.data : undefined;
          } catch {
            return undefined;
          }
        },
        // Undoing a mind change from the web: the mind command as yuki (on a server), else as this user.
        mindRevert: (eventId) => {
          const args = [
            fileURLToPath(import.meta.url),
            'mind',
            'revert',
            String(eventId),
            '--json',
            '--config',
            file,
          ];
          const r = isRoot
            ? spawnSync('runuser', ['-u', 'yuki', '--', process.execPath, ...args], {
                cwd: '/var/lib/yuki',
                encoding: 'utf8',
                timeout: 60_000,
              })
            : spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60_000 });
          const last = r.stdout.trim().split('\n').at(-1) ?? '';
          try {
            const o = revertOutcomeSchema.safeParse(JSON.parse(last));
            return o.success ? o.data : undefined;
          } catch {
            return undefined;
          }
        },
        // Video ideas from the web: the mind command as yuki (on a server), else as this user.
        ideaDecide: (id, decision) => {
          const args = [
            fileURLToPath(import.meta.url),
            'mind',
            'idea',
            id,
            decision,
            '--json',
            '--config',
            file,
          ];
          const r = isRoot
            ? spawnSync('runuser', ['-u', 'yuki', '--', process.execPath, ...args], {
                cwd: '/var/lib/yuki',
                encoding: 'utf8',
                timeout: 60_000,
              })
            : spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60_000 });
          const last = r.stdout.trim().split('\n').at(-1) ?? '';
          try {
            const o = ideaOutcomeSchema.safeParse(JSON.parse(last));
            return o.success ? o.data : undefined;
          } catch {
            return undefined;
          }
        },
        // Influence labels from the web: the mind command as yuki (on a server), else as this user.
        influenceLabel: (kind, runId, itemId, label) => {
          const args = [
            fileURLToPath(import.meta.url),
            'mind',
            'label',
            kind,
            runId,
            itemId,
            label,
            '--json',
            '--config',
            file,
          ];
          const r = isRoot
            ? spawnSync('runuser', ['-u', 'yuki', '--', process.execPath, ...args], {
                cwd: '/var/lib/yuki',
                encoding: 'utf8',
                timeout: 60_000,
              })
            : spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60_000 });
          const last = r.stdout.trim().split('\n').at(-1) ?? '';
          try {
            const o = labelOutcomeSchema.safeParse(JSON.parse(last));
            return o.success ? o.data : undefined;
          } catch {
            return undefined;
          }
        },
        // Ending a talk session from the web: the talk command as yuki (on a server), else as this user.
        talk: (talkArgs) => {
          const args = [
            fileURLToPath(import.meta.url),
            'talk',
            ...talkArgs,
            '--json',
            '--config',
            file,
          ];
          const r = isRoot
            ? spawnSync('runuser', ['-u', 'yuki', '--', process.execPath, ...args], {
                cwd: '/var/lib/yuki',
                encoding: 'utf8',
                timeout: 60_000,
              })
            : spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60_000 });
          const last = r.stdout.trim().split('\n').at(-1) ?? '';
          try {
            const o = talkOutcomeSchema.safeParse(JSON.parse(last));
            return o.success ? o.data : undefined;
          } catch {
            return undefined;
          }
        },
        // Renaming or forgetting a person from the web: the people command as yuki, else as this user.
        people: (peopleArgs) => {
          const args = [
            fileURLToPath(import.meta.url),
            'people',
            ...peopleArgs,
            '--json',
            '--config',
            file,
          ];
          const r = isRoot
            ? spawnSync('runuser', ['-u', 'yuki', '--', process.execPath, ...args], {
                cwd: '/var/lib/yuki',
                encoding: 'utf8',
                timeout: 60_000,
              })
            : spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60_000 });
          const last = r.stdout.trim().split('\n').at(-1) ?? '';
          try {
            const o = peopleOutcomeSchema.safeParse(JSON.parse(last));
            return o.success ? o.data : undefined;
          } catch {
            return undefined;
          }
        },
        // Forgetting a memory from the web: the memory command as yuki, else as this user.
        memoryForget: (id) => {
          const args = [
            fileURLToPath(import.meta.url),
            'memory',
            'forget',
            id,
            '--json',
            '--config',
            file,
          ];
          const r = isRoot
            ? spawnSync('runuser', ['-u', 'yuki', '--', process.execPath, ...args], {
                cwd: '/var/lib/yuki',
                encoding: 'utf8',
                timeout: 60_000,
              })
            : spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60_000 });
          const last = r.stdout.trim().split('\n').at(-1) ?? '';
          try {
            const o = memoryForgetOutcomeSchema.safeParse(JSON.parse(last));
            return o.success ? o.data : undefined;
          } catch {
            return undefined;
          }
        },
        // Merge proposals from the web: the merges command as yuki (on a server), else as this user.
        merge: (action, id) => {
          const args = [
            fileURLToPath(import.meta.url),
            'merges',
            action,
            id,
            '--json',
            '--config',
            file,
          ];
          const r = isRoot
            ? spawnSync('runuser', ['-u', 'yuki', '--', process.execPath, ...args], {
                cwd: '/var/lib/yuki',
                encoding: 'utf8',
                timeout: 60_000,
              })
            : spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60_000 });
          const last = r.stdout.trim().split('\n').at(-1) ?? '';
          try {
            const o = mergeOutcomeSchema.safeParse(JSON.parse(last));
            return o.success ? o.data : undefined;
          } catch {
            return undefined;
          }
        },
        // Memory reverts from the web: the memory command as yuki (on a server), else as this user.
        memoryRevert: (id, rev) => {
          const args = [
            fileURLToPath(import.meta.url),
            'memory',
            'revert',
            id,
            String(rev),
            '--json',
            '--config',
            file,
          ];
          const r = isRoot
            ? spawnSync('runuser', ['-u', 'yuki', '--', process.execPath, ...args], {
                cwd: '/var/lib/yuki',
                encoding: 'utf8',
                timeout: 60_000,
              })
            : spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60_000 });
          const last = r.stdout.trim().split('\n').at(-1) ?? '';
          try {
            const o = memoryOutcomeSchema.safeParse(JSON.parse(last));
            return o.success ? o.data : undefined;
          } catch {
            return undefined;
          }
        },
        // Backups from the web: as yuki with the env file (root only, on an installed server).
        ...(isRoot && existsSync(INSTALLER)
          ? {
              backup: {
                running: () => run('systemctl', ['is-active', '--quiet', BACKUP_UNIT]) === 0,
                start: (step) =>
                  run('systemd-run', [
                    `--unit=${BACKUP_UNIT}`,
                    '--quiet',
                    '--collect',
                    '--uid=yuki',
                    '--gid=yuki',
                    '-p',
                    'EnvironmentFile=/etc/yuki/env',
                    '-p',
                    'WorkingDirectory=/var/lib/yuki',
                    process.execPath,
                    fileURLToPath(import.meta.url),
                    'backup',
                    step,
                    '--config',
                    file,
                  ]) === 0,
              },
            }
          : {}),
        // Voicelab runs from the web, as yuki (root only, on an installed server).
        ...(isRoot && existsSync(INSTALLER)
          ? {
              voicelab: realVoicelabSystem({
                config,
                configFile: file,
                cli: fileURLToPath(import.meta.url),
                variantsFile: fileURLToPath(new URL('../voicelab/variants.yaml', import.meta.url)),
              }),
            }
          : {}),
      },
      clock,
      out: (l) => {
        console.log(l);
      },
    }).then((r) => {
      if (!r.ok) {
        console.error(r.error.message);
        return 1;
      }
      if (r.value.skipped !== undefined && r.value.skipped !== 'no_db')
        console.log(`skipped: ${r.value.skipped}`);
      return 0;
    });
  }
  if (cmd === 'export' && positionals[1] === 'analysis')
    return analysisExportCommand(
      config,
      {
        ...(values.from !== undefined ? { from: values.from } : {}),
        ...(values.to !== undefined ? { to: values.to } : {}),
        anonymize: values.anonymize === true,
        ...(values.out !== undefined ? { out: values.out } : {}),
      },
      {
        clock,
        cwd: process.cwd(),
        out: (l) => {
          console.log(l);
        },
        err: (l) => {
          console.error(l);
        },
      },
    );
  if (cmd === 'export')
    return exportCommand(
      config,
      {
        ...(values.from !== undefined ? { from: values.from } : {}),
        ...(values.to !== undefined ? { to: values.to } : {}),
        traces: values.traces === true,
        ...(values.out !== undefined ? { out: values.out } : {}),
      },
      {
        clock,
        cwd: process.cwd(),
        out: (l) => {
          console.log(l);
        },
        err: (l) => {
          console.error(l);
        },
      },
    );
  if (cmd === 'doctor') {
    const results = [
      ...runDoctor(config, realSystem),
      ...deprecations.map((d) => ({
        name: 'config uses current key names',
        ok: true,
        warn: true,
        detail: `${d}: rename it in ${file}`,
      })),
    ];
    // --json: one object for scripts (the update path's result).
    if (values.json === true) {
      console.log(
        JSON.stringify({
          passed: results.filter((r) => r.ok).length,
          failed: results.filter((r) => !r.ok).map((r) => r.name),
        }),
      );
      return results.every((r) => r.ok) ? 0 : 1;
    }
    for (const l of formatDoctor(results, process.stdout.isTTY, values.quiet === true))
      console.log(l);
    return results.every((r) => r.ok) ? 0 : 1;
  }
  if (cmd === 'paths') {
    // Used by the server wrapper (as root, config only): `yukictl paths persona_dir`.
    const key = positionals[1];
    // The admin plane's ports for the egress rules.
    if (key === 'admin_ports') {
      console.log(`${String(config.observability.api.port)}, ${String(config.web.port)}`);
      return 0;
    }
    const value =
      key === 'persona_dir' ||
      key === 'sessions_dir' ||
      key === 'data_dir' ||
      key === 'workspace_dir'
        ? config.paths[key]
        : undefined;
    if (value === undefined) {
      console.error(
        'usage: yukictl paths persona_dir | sessions_dir | data_dir | workspace_dir | admin_ports',
      );
      return 2;
    }
    console.log(value);
    return 0;
  }
  if (cmd === 'analyze')
    return analyzeCommand(
      config,
      {
        ...(values.from !== undefined ? { from: values.from } : {}),
        ...(values.to !== undefined ? { to: values.to } : {}),
        json: values.json === true,
      },
      {
        clock,
        out: (l) => {
          console.log(l);
        },
        err: (l) => {
          console.error(l);
        },
      },
    );
  if (cmd === 'mind' && positionals[1] === 'labels') {
    // --limit has a default for other commands: here only an explicit one limits the fill.
    const limited = process.argv.some((a) => a === '--limit' || a.startsWith('--limit='));
    const limit = Number.parseInt(values.limit, 10);
    return mindLabelsCommand(
      config,
      positionals[2],
      {
        ...(limited && Number.isFinite(limit) && limit > 0 ? { limit } : {}),
        dryRun: values['dry-run'] === true,
        json: values.json === true,
      },
      {
        clock: createSystemClock(),
        out: (l) => {
          console.log(l);
        },
        env: process.env,
        configFile: file,
      },
    );
  }
  if (cmd === 'mind' && positionals[1] === 'export')
    return mindExportCommand(
      config,
      {
        ...(values.from !== undefined ? { from: values.from } : {}),
        ...(values.to !== undefined ? { to: values.to } : {}),
        ...(values.out !== undefined ? { out: values.out } : {}),
      },
      {
        clock,
        cwd: process.cwd(),
        out: (l) => {
          console.log(l);
        },
        err: (l) => {
          console.error(l);
        },
      },
    );
  if (cmd === 'content')
    return contentCommand(
      config,
      positionals[1],
      positionals[2],
      { json: values.json === true },
      {
        clock,
        out: (l) => {
          console.log(l);
        },
        readInput: () => readFileSync(0, 'utf8'),
      },
    );
  if (cmd === 'productions')
    return productionsCommand(
      config,
      positionals[1],
      {
        ...(positionals[2] !== undefined ? { id: positionals[2] } : {}),
        ...(positionals[3] !== undefined ? { decision: positionals[3] } : {}),
        ...(values.note !== undefined ? { note: values.note } : {}),
        json: values.json === true,
      },
      {
        clock,
        out: (l) => {
          console.log(l);
        },
      },
    );
  if (cmd === 'mind')
    return mindCommand(
      config,
      positionals[1],
      positionals[2],
      {
        json: values.json === true,
        ...(positionals[3] !== undefined ? { decision: positionals[3] } : {}),
        rest: positionals.slice(3),
      },
      {
        clock: createSystemClock(),
        out: (l) => {
          console.log(l);
        },
        readInput: () => readFileSync(0, 'utf8'),
      },
    );
  if (cmd === 'memory')
    return memoryCommand(
      config,
      positionals.slice(1),
      {
        json: values.json === true,
        ...(values.kind !== undefined ? { kind: values.kind } : {}),
        ...(values.person !== undefined ? { person: values.person } : {}),
      },
      {
        clock: createSystemClock(),
        out: (l) => {
          console.log(l);
        },
      },
    );
  if (cmd === 'promise' || cmd === 'heartbeats') {
    const promiseDeps = {
      clock: createSystemClock(),
      out: (l: string) => {
        console.log(l);
      },
    };
    return cmd === 'promise'
      ? promiseCommand(
          config,
          positionals[1],
          positionals[2],
          { json: values.json === true },
          promiseDeps,
        )
      : heartbeatsCommand(config, { json: values.json === true }, promiseDeps);
  }
  if (cmd === 'proposals')
    return proposalsCommand(config, positionals.slice(1), (l) => {
      console.log(l);
    });
  if (cmd === 'persona') {
    const [sub, path] = positionals.slice(1);
    if (sub === 'new-epoch' || sub === 'epochs' || sub === 'revert-epoch')
      return personaEpochCommand(
        config,
        sub,
        {
          yes: values.yes === true,
          json: values.json === true,
          ...(values.epoch !== undefined ? { epochId: values.epoch } : {}),
        },
        {
          clock: createSystemClock(),
          out: (l) => {
            console.log(l);
          },
          confirm: async (question) => {
            if (!process.stdin.isTTY) return false;
            const rl = createInterface({ input: process.stdin, output: process.stdout });
            try {
              return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
            } finally {
              rl.close();
            }
          },
        },
      );
    if ((sub !== 'sync' && sub !== 'check') || path === undefined) {
      console.log(USAGE);
      return 2;
    }
    const isRoot = process.getuid?.() === 0;
    return personaSync(
      path,
      config.paths.persona_dir,
      { yes: values.yes === true, checkOnly: sub === 'check' },
      {
        out: (l) => {
          console.log(l);
        },
        confirm: async (question) => {
          if (!process.stdin.isTTY) return false;
          const rl = createInterface({ input: process.stdin, output: process.stdout });
          try {
            return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
          } finally {
            rl.close();
          }
        },
        // The persona is root-owned on the server (README, Paths).
        ...(isRoot ? { owner: { uid: 0, gid: 0 } } : {}),
      },
    );
  }
  if (cmd === 'self')
    return selfCommand(config, (l) => {
      console.log(l);
    });
  if (cmd === 'talk')
    return talkCommand(
      config,
      positionals.slice(1),
      (l) => {
        console.log(l);
      },
      {
        json: values.json === true,
        ...(values.name !== undefined ? { name: values.name } : {}),
        ...(values.voice === true ? { voice: true } : {}),
      },
    );
  if (cmd === 'people')
    return peopleCommand(
      config,
      positionals.slice(1),
      {
        json: values.json === true,
        ...(values.name !== undefined ? { name: values.name } : {}),
        ...(values.confirm !== undefined ? { confirm: values.confirm } : {}),
      },
      {
        clock,
        out: (l) => {
          console.log(l);
        },
      },
    );
  if (cmd === 'merges')
    return mergesCommand(
      config,
      positionals.slice(1),
      (l) => {
        console.log(l);
      },
      { json: values.json === true },
    );
  if (cmd === 'backup') {
    const out = (l: string): void => {
      console.log(l);
    };
    const sub = positionals[1];
    if (sub === 'status') return backupStatus(config, out);
    if (sub === 'run' || sub === 'check' || sub === 'restore-test')
      return backupRun(config, process.env, out, sub);
    if (sub === 'purge') return backupPurge(config, positionals[2], out);
    if (sub === 'ping')
      return backupPing(config, process.env, positionals[2], out, { json: values.json === true });
    console.error(
      'usage: yukictl backup status | run | check | restore-test | ping [<target>] | purge <memory_id>',
    );
    return 2;
  }
  const limit = Number(values.limit);
  if (!Number.isInteger(limit) || limit <= 0) {
    console.error('--limit must be a positive integer');
    return 2;
  }
  const db = openDatabase(join(config.paths.data_dir, 'yuki.db'));
  try {
    const persons = createPersonRepository(db, { clock });
    const laneName = createLaneNamer({
      channelNames: new Map(
        config.discord.channels.flatMap((c) =>
          c.name !== undefined ? [[c.id, c.name] as const] : [],
        ),
      ),
      personName: (id) => persons.get(id)?.displayName,
    });
    const roles: Record<string, string> = Object.fromEntries(
      Object.entries(config.llm.roles).map(([role, r]) => [role, r.model]),
    );
    const lines = readRunLog(db, {
      since: since.value,
      ...(values.lane !== undefined ? { lane: values.lane } : {}),
      limit,
      laneName,
      primaryModel: (role) => roles[role],
    });
    for (const l of lines) console.log(formatRunLine(l, config.timezone));
    if (lines.length === 0) console.log('(no runs)');
    return 0;
  } finally {
    db.close();
  }
}

function trace(
  config: Config,
  id: string | undefined,
  values: { lane?: string | undefined; last?: boolean | undefined; full?: boolean | undefined },
): number {
  if (id === undefined && values.last !== true) {
    console.error(USAGE);
    return 2;
  }
  const clock = createSystemClock();
  const db = openDatabase(join(config.paths.data_dir, 'yuki.db'));
  try {
    const persons = createPersonRepository(db, { clock });
    const laneName = createLaneNamer({
      channelNames: new Map(
        config.discord.channels.flatMap((c) =>
          c.name !== undefined ? [[c.id, c.name] as const] : [],
        ),
      ),
      personName: (pid) => persons.get(pid)?.displayName,
    });
    const runId = resolveTraceRun(
      db,
      id !== undefined
        ? { id }
        : { last: true, laneName, ...(values.lane !== undefined ? { lane: values.lane } : {}) },
    );
    if (runId === undefined) {
      console.error('no such run or message');
      return 1;
    }
    const store = createTraceStore({
      dir: join(config.paths.data_dir, 'traces'),
      retentionDays: config.debug.trace_retention_days,
      clock,
      logger: createNullLogger(),
    });
    // yukictl is the local operator path: it reads every trace.
    const t = store.read(runId, { kind: 'operator' });
    if (!t) {
      console.error(
        `run ${runId} has no trace (traces off, older than ${String(config.debug.trace_retention_days)} days, or not an agent run)`,
      );
      return 1;
    }
    console.log(formatTrace(t, { tz: config.timezone, full: values.full === true, laneName }));
    return 0;
  } finally {
    db.close();
  }
}

void Promise.resolve()
  .then(main)
  .then(
    (code) => {
      process.exitCode = code;
    },
    (e: unknown) => {
      console.error(e instanceof Error ? e.message : String(e));
      process.exitCode = 1;
    },
  );
