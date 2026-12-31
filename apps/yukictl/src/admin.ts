import type { TalkOutcome } from './talk.js';
import type { PeopleOutcome } from './people.js';
import { createHash, randomBytes } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { err, ok, type Clock, type Result } from '@yuki/kernel';
import { openUntrustedCopy } from '@yuki/memory';
import {
  ADMIN_MAX_PARAMS_BYTES,
  ADMIN_REQUEST_ID,
  PERSONA_FILE_NAME,
  PERSONA_HISTORY_ID,
  adminResultSchema,
  personaApplyParamsSchema,
  personaEpochNewParamsSchema,
  personaEpochRevertParamsSchema,
  promiseActionParamsSchema,
  memoryRevertParamsSchema,
  mergeActionParamsSchema,
  ideaDecideParamsSchema,
  influenceLabelParamsSchema,
  talkRevokeParamsSchema,
  talkApplicantDecideParamsSchema,
  talkApplicantVoiceParamsSchema,
  talkApplicantInviteParamsSchema,
  memoryForgetParamsSchema,
  personRenameParamsSchema,
  personForgetParamsSchema,
  productionReviewParamsSchema,
  productionNewParamsSchema,
  isMindAdminAction,
  mindRevertParamsSchema,
  type MindAdminAction,
  type MindAdminOutcome,
  contentApproveParamsSchema,
  contentDecideParamsSchema,
  contentEditParamsSchema,
  contentNewParamsSchema,
  contentPublishParamsSchema,
  contentPlanParamsSchema,
  contentImageParamsSchema,
  personaHistorySchema,
  personaRollbackParamsSchema,
  updateParamsSchema,
  voicelabParamsSchema,
  type Releases,
  type AdminResult,
  type AdminResultCode,
  type PersonaHistory,
} from '@yuki/observability';
import { loadPersona } from '@yuki/persona';
import { configRequest, type ConfigSystem } from './admin-config.js';
import type { EpochOutcome } from './persona-epoch.js';
import type { PromiseOutcome } from './promises.js';
import type { MemoryForgetOutcome, MemoryOutcome } from './memory.js';
import type { MergeOutcome } from './merges.js';
import type { IdeaOutcome, LabelOutcome, RevertOutcome } from './mind.js';
import type { ReviewOutcome } from './productions.js';
import type { ContentAction, ContentOutcome } from './content.js';
import { checkPersonaFiles } from './persona-sync.js';
import { isNewer, readReleases, RELEASES_MAX_AGE_MS, writeReleases } from './releases.js';

/** Where admin requests are read and their results, history and audit written. */
export type AdminPaths = {
  /** yuki-web's data dir: `requests.db`, `requests.db-journal`. Only read (a copy). */
  dataDir: string;
  /** Root-owned results and persona history (`results/`, `persona-history/`). */
  adminDir: string;
  /** The live persona files. */
  personaDir: string;
  /** Append-only audit log (JSON lines). */
  auditLog: string;
};

/** The host as the processor sees it (injected for tests). */
export type AdminSystem = {
  /** The uid that must own `requests.db`: yuki-web's on a server, the developer's locally. */
  requestsOwnerUid(): number | undefined;
  /** Chown an installed persona file to root (a no-op when not root). */
  ownAsRoot(path: string): void;
  /** Restart the daemon after persona changes; returns whether it did. */
  restartDaemon(): boolean;
  /** Config edits from the web; absent where they cannot run (locally, without root). */
  config?: ConfigSystem;
  /** Updates from the web; absent where they cannot run (locally, without root). */
  updates?: UpdateSystem;
  /** Voicelab runs from the web; absent where they cannot run. */
  voicelab?: VoicelabSystem;
  /**
   * Persona epochs from the web: runs `yukictl persona new-epoch | revert-epoch
   * --yes --json` as yuki (who owns the database and the notes) and returns its
   * outcome; absent where it cannot run.
   */
  personaEpoch?: (
    action: { kind: 'new' } | { kind: 'revert'; epochId: string },
  ) => EpochOutcome | undefined;
  /**
   * A backup, repository check or restore test from the web: `yukictl backup
   * run | check | restore-test` as yuki with the env file, in the background
   * (unit `yuki-backup`, one at a time); absent where it cannot run.
   */
  backup?: {
    /** Whether one started this way is still running. */
    running(): boolean;
    /** Start one; returns whether it started. */
    start(step: BackupStep): boolean;
  };
  /**
   * Closing or dropping a promise from the web: runs `yukictl promise done |
   * drop <id> --json` as yuki and returns its outcome; absent where it cannot run.
   */
  promise?: (action: 'done' | 'drop', id: string) => PromiseOutcome | undefined;
  /**
   * Reverting a memory from the web: runs `yukictl memory revert <id> <rev>
   * --json` as yuki and returns its outcome; absent where it cannot run.
   */
  memoryRevert?: (id: string, rev: number) => MemoryOutcome | undefined;
  /**
   * Forgetting a memory entry for good from the web: runs `yukictl memory forget <id> --json` as
   * yuki and returns its outcome; absent where it cannot run.
   */
  memoryForget?: (id: string) => MemoryForgetOutcome | undefined;
  /**
   * Renaming or forgetting a person from the web: `yukictl people rename|forget <id>
   * --name=…|--confirm=… --json` as yuki. The arguments are passed as an array, never through a
   * shell.
   */
  people?: (args: string[]) => PeopleOutcome | undefined;
  /**
   * Applying or rejecting a weekly merge proposal from the web: runs `yukictl
   * merges apply | reject <id> --json` as yuki; absent where it cannot run.
   */
  merge?: (action: 'apply' | 'reject', id: string) => MergeOutcome | undefined;
  /** A script review from the web: `yukictl productions review <id> <decision> [--note] --json` as yuki. */
  productionReview?: (
    id: string,
    decision: 'start' | 'approve' | 'changes' | 'reject',
    note: string | undefined,
  ) => ReviewOutcome | undefined;
  /** A video on the owner's own topic: `yukictl productions new <title> --note <pitch> --json` as yuki. */
  productionNew?: (title: string, pitch: string) => ReviewOutcome | undefined;
  /**
   * An owner action on the content hub from the web: `yukictl content apply <action>
   * --json` as yuki, the params as JSON on stdin (post texts never become arguments).
   */
  content?: (action: ContentAction, params: unknown) => ContentOutcome | undefined;
  /**
   * An owner action on the one mind from the web (`mind_transition`, `capability_decide`,
   * `ask_answer`, `mode_set`): `yukictl mind apply <action> --json` as yuki, the params
   * as JSON on stdin.
   */
  mindAction?: (action: MindAdminAction, params: unknown) => MindAdminOutcome | undefined;
  /** Undoing a mind change from the web: `yukictl mind revert <event id> --json` as yuki. */
  mindRevert?: (eventId: number) => RevertOutcome | undefined;
  /** Deciding a video idea from the web: `yukictl mind idea <id> <decision> --json` as yuki. */
  ideaDecide?: (id: string, decision: 'accept' | 'defer' | 'decline') => IdeaOutcome | undefined;
  /** Labelling an influence candidate from the web: `yukictl mind label … --json` as yuki. */
  influenceLabel?: (
    kind: 'finding' | 'thought' | 'opinion',
    runId: string,
    itemId: string,
    label: 'uses' | 'no' | 'unsure',
  ) => LabelOutcome | undefined;
  /**
   * The talk page from the web: `yukictl talk revoke <id> --json` (end a session), `yukictl talk
   * decide <discord:id> approve|reject|block|undo --json` (answer a request to talk), `talk voice
   * <discord:id> on|off` or `talk invite <discord id> [--name=…] [--voice]`, as yuki. The
   * arguments are passed as an array, never through a shell.
   */
  talk?: (args: string[]) => TalkOutcome | undefined;
  /** `yukictl doctor` from the web: the checks, run by root here; absent where it cannot run. */
  doctor?: () => { name: string; ok: boolean; warn?: boolean; detail?: string }[];
};

/** A voicelab job's request as root writes it for yuki (see `yukictl voicelab job`). */
export type VoicelabJobRequest = {
  mode: 'estimate' | 'run';
  from: string;
  to: string;
  variants: string[];
  samples: number;
  maxUsd: number;
};

/** `job.json` as yuki's job writes it. */
export type VoicelabJobState =
  | { status: 'running' }
  | {
      status: 'done';
      turns: number;
      estimate: { calls: number; usd: number; unpriced: string[] };
      run?: string | undefined;
      costUsd?: number | undefined;
    }
  | { status: 'failed'; code: string; message: string };

/** What the processor needs to run voicelab jobs as yuki and hand the results to the web. */
export type VoicelabSystem = {
  /** The variants a run may use (written to `<admin_dir>/voicelab/variants.json`). */
  variants(): { id: string; model: string }[];
  /** Write the job for yuki (request, and a persona dir with the given files over the live ones); returns its dir. */
  prepare(
    id: string,
    request: VoicelabJobRequest,
    persona?: { name: string; content: string }[],
  ): string;
  /** Run an estimate now, as yuki; returns its `job.json`. */
  estimate(jobDir: string): VoicelabJobState | undefined;
  /** Start a run in the background, as yuki. */
  start(jobDir: string): boolean;
  /** Whether a run is going on. */
  running(): boolean;
  /** A job's `job.json`, when there is one. */
  read(jobDir: string): VoicelabJobState | undefined;
  /** Copy a finished run's report, key and metrics to `<admin_dir>/voicelab/<id>/` (only the web's group can read). */
  publish(id: string, run: string): boolean;
  /** The job dir of a request id. */
  jobDir(id: string): string;
};

/** What the processor needs for release lists and updates. */
export type UpdateSystem = {
  /** The installed core release and yuki-web version. */
  installed(): { core: string; web: string | null };
  /** Fetch the release list from GitHub (root's own request, never the web's). */
  fetchReleases(installed: { core: string; web: string | null }): Promise<Result<Releases, string>>;
  /** Whether an update is running now. */
  running(): boolean;
  /** Start the installer for `tag` in the background; it writes the final result to `resultFile`. */
  start(tag: string, resultFile: string): boolean;
};

/** Summary of one processing run. */
export type AdminRunSummary = {
  /** Why nothing was read, when nothing was. */
  skipped?: 'no_db' | 'locked' | 'write_in_progress';
  results: AdminResult[];
};

/** A processing failure that stopped the run (nothing was executed). */
export type AdminError = { code: 'unsafe_db' | 'unreadable_db'; message: string };

/** The installer an update runs (it replaces the code it lives in; bash keeps the old file open). */
export const INSTALLER = '/opt/yuki-core/deploy/install.sh';

/** A backup step started from the web. */
export type BackupStep = 'run' | 'check' | 'restore-test';

/** The admin actions that start a backup step, and the step each starts. */
const BACKUP_ACTIONS: Record<string, { step: BackupStep; what: string }> = {
  backup_run: { step: 'run', what: 'backup' },
  backup_check: { step: 'check', what: 'repository check' },
  backup_restore_test: { step: 'restore-test', what: 'restore test' },
};

/** The transient unit of a backup started from the web. */
export const BACKUP_UNIT = 'yuki-backup';
/** The transient systemd unit an update runs in. */
export const UPDATE_UNIT = 'yuki-update';

/** The root audit log of admin requests on a server. */
export const ADMIN_AUDIT_LOG = '/var/log/yuki/admin-audit.log';

/** Pending rows older than this are expired. */
const MAX_AGE_MS = 24 * 3_600_000;
/** Rows dated further ahead than this are refused. */
const MAX_FUTURE_MS = 5 * 60_000;
/** A lock older than this belongs to a crashed run. */
const LOCK_STALE_MS = 10 * 60_000;
/** History versions kept. */
const HISTORY_KEEP = 50;
/** Largest requests.db copied. */
const MAX_DB_BYTES = 64 * 1024 * 1024;

type Row = {
  id: unknown;
  action: unknown;
  params: unknown;
  requested_by: unknown;
  created_at: unknown;
  status: unknown;
};

type Outcome = Omit<AdminResult, 'id' | 'action' | 'processedAt'>;

const refused = (
  code: AdminResultCode,
  message: string,
  extra: Partial<Outcome> = {},
): Outcome => ({
  status: 'refused',
  code,
  message,
  ...extra,
});

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** Write a file atomically: a fresh temp name (`wx`), mode, rename. */
function writeAtomic(path: string, text: string, mode: number, own?: (p: string) => void): void {
  const temp = join(dirname(path), `.${randomBytes(6).toString('hex')}.tmp`);
  writeFileSync(temp, text, { mode, flag: 'wx' });
  chmodSync(temp, mode);
  own?.(temp);
  renameSync(temp, path);
}

/**
 * The live persona set: top-level regular files with a persona name (symlinks and other
 * types left out, as yuki-web does). A file over the size limit still counts, so the
 * stale check covers it; it just cannot be sent in an edit.
 */
export function readPersonaSet(dir: string): Map<string, string> {
  const files = new Map<string, string>();
  for (const name of readdirSync(dir).sort()) {
    if (!PERSONA_FILE_NAME.test(name)) continue;
    const st = lstatSync(join(dir, name));
    if (!st.isFile()) continue;
    files.set(name, readFileSync(join(dir, name), 'utf8'));
  }
  return files;
}

/** Whether `base` names exactly the live files with their hashes. */
function matchesBase(live: ReadonlyMap<string, string>, base: Record<string, string>): boolean {
  const names = Object.keys(base);
  if (names.length !== live.size) return false;
  return names.every((n) => {
    const text = live.get(n);
    return text !== undefined && sha256(text) === base[n];
  });
}

/** Validate a complete persona set the way the daemon loads it (in a root-only stage dir). */
function validateSet(files: ReadonlyMap<string, string>): string[] {
  const stage = mkdtempSync(join(tmpdir(), 'yuki-admin-persona-'));
  try {
    for (const [name, text] of files) writeFileSync(join(stage, name), text, { mode: 0o600 });
    return checkPersonaFiles(stage, files);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/** History index (missing or invalid → empty; an invalid file is replaced on the next save). */
function readHistory(adminDir: string): PersonaHistory {
  const file = join(adminDir, 'persona-history', 'index.json');
  try {
    const parsed = personaHistorySchema.safeParse(JSON.parse(readFileSync(file, 'utf8')));
    return parsed.success ? parsed.data : { versions: [] };
  } catch {
    return { versions: [] };
  }
}

/** `20261215T143005Z-1a2b3c` */
function historyIdAt(nowMs: number): string {
  const stamp = new Date(nowMs)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
  return `${stamp}-${randomBytes(3).toString('hex')}`;
}

/** Save the live set as a history version, keep the last {@link HISTORY_KEEP}; returns its id. */
function saveHistory(
  adminDir: string,
  live: ReadonlyMap<string, string>,
  meta: { requestId: string; action: string; nowMs: number },
): string {
  const root = join(adminDir, 'persona-history');
  mkdirSync(root, { recursive: true, mode: 0o755 });
  const id = historyIdAt(meta.nowMs);
  const dir = join(root, id);
  mkdirSync(dir, { mode: 0o755 });
  for (const [name, text] of live)
    writeFileSync(join(dir, name), text, { mode: 0o644, flag: 'wx' });
  const index = readHistory(adminDir);
  const versions = [
    {
      id,
      createdAt: new Date(meta.nowMs).toISOString(),
      requestId: meta.requestId,
      action: meta.action,
      files: [...live].map(([name, text]) => ({
        name,
        sha256: sha256(text),
        bytes: Buffer.byteLength(text, 'utf8'),
      })),
    },
    ...index.versions,
  ];
  for (const old of versions.slice(HISTORY_KEEP))
    if (PERSONA_HISTORY_ID.test(old.id))
      rmSync(join(root, old.id), { recursive: true, force: true });
  writeAtomic(
    join(root, 'index.json'),
    `${JSON.stringify({ versions: versions.slice(0, HISTORY_KEEP) }, null, 2)}\n`,
    0o644,
  );
  return id;
}

/** Read a saved version's files, or undefined when it is not in the index or incomplete. */
function readVersion(adminDir: string, id: string): Map<string, string> | undefined {
  const entry = readHistory(adminDir).versions.find((v) => v.id === id);
  if (!entry) return undefined;
  const dir = join(adminDir, 'persona-history', id);
  const files = new Map<string, string>();
  for (const f of entry.files) {
    const path = join(dir, f.name);
    if (!existsSync(path) || !lstatSync(path).isFile()) return undefined;
    const text = readFileSync(path, 'utf8');
    if (sha256(text) !== f.sha256) return undefined;
    files.set(f.name, text);
  }
  return files;
}

/** Install the target set over the live one: changed files atomically root:root 0644, extras removed when asked. */
function install(
  personaDir: string,
  live: ReadonlyMap<string, string>,
  target: ReadonlyMap<string, string>,
  removeExtra: boolean,
  sys: AdminSystem,
): { changed: string[]; removed: string[] } {
  const changed: string[] = [];
  for (const [name, text] of target) {
    if (live.get(name) === text) continue;
    writeAtomic(join(personaDir, name), text, 0o644, (p) => {
      sys.ownAsRoot(p);
    });
    changed.push(name);
  }
  const removed: string[] = [];
  if (removeExtra)
    for (const name of live.keys())
      if (!target.has(name)) {
        unlinkSync(join(personaDir, name));
        removed.push(name);
      }
  return { changed, removed };
}

/** Copy requests.db into a private temp dir after checking it (no symlink, one link, the expected owner). */
function copyRequestsDb(
  file: string,
  ownerUid: number | undefined,
): Result<{ copy: string; cleanup: () => void }, AdminError> {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (e) {
    return err({
      code: 'unsafe_db',
      message: `${file}: cannot open without following links (${(e as NodeJS.ErrnoException).code ?? 'error'})`,
    });
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return err({ code: 'unsafe_db', message: `${file}: not a regular file` });
    if (st.nlink !== 1) return err({ code: 'unsafe_db', message: `${file}: has hard links` });
    if (ownerUid === undefined || st.uid !== ownerUid)
      return err({ code: 'unsafe_db', message: `${file}: not owned by the web platform's user` });
    if (st.size > MAX_DB_BYTES) return err({ code: 'unsafe_db', message: `${file}: too large` });
    const bytes = readFileSync(fd);
    const dir = mkdtempSync(join(tmpdir(), 'yuki-admin-'));
    const copy = join(dir, 'requests.db');
    writeFileSync(copy, bytes, { mode: 0o600 });
    return ok({
      copy,
      cleanup: () => {
        rmSync(dir, { recursive: true, force: true });
      },
    });
  } finally {
    closeSync(fd);
  }
}

/** Most rows read in one run. */
const MAX_ROWS_PER_RUN = 200;

/**
 * Pending rows of the copy that have no result yet, by explicit columns, oldest first.
 * yuki-web never changes or removes a row (every row stays `pending`; the result file is
 * the answer), so the rows already answered are left out by id first: a limit over all
 * rows would fill up with old, answered ones and never reach a new request.
 */
function readPending(copy: string, answered: (id: string) => boolean): Result<Row[], AdminError> {
  let db;
  try {
    db = openUntrustedCopy(copy);
    const table = db.prepare("SELECT type FROM sqlite_master WHERE name = 'requests'").get() as
      { type: string } | undefined;
    if (table?.type !== 'table')
      return err({ code: 'unreadable_db', message: 'requests.db has no requests table' });
    const ids = db
      .prepare("SELECT id FROM requests WHERE status = 'pending' ORDER BY created_at, id")
      .pluck()
      .all();
    // An id that cannot name a result file is still read once per run, so it is audited.
    const open = ids
      .filter((id) => typeof id !== 'string' || !ADMIN_REQUEST_ID.test(id) || !answered(id))
      .slice(0, MAX_ROWS_PER_RUN);
    const one = db.prepare(
      "SELECT id, action, params, requested_by, created_at, status FROM requests WHERE status = 'pending' AND id IS ?",
    );
    const rows = open.flatMap((id) => {
      const row = one.get(id) as Row | undefined;
      return row ? [row] : [];
    });
    return ok(rows);
  } catch (e) {
    return err({
      code: 'unreadable_db',
      message: `requests.db: ${e instanceof Error ? e.message : String(e)}`,
    });
  } finally {
    db?.close();
  }
}

/** Take the run lock; false when another run holds it. */
function takeLock(path: string, nowMs: number): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, 'wx', 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return true;
    } catch {
      try {
        if (nowMs - statSync(path).mtimeMs <= LOCK_STALE_MS) return false;
        rmSync(path, { force: true });
      } catch {
        return false;
      }
    }
  }
  return false;
}

/**
 * `yukictl admin process-requests` (root on a server):
 * read the web platform's pending admin requests from a checked private copy
 * of its `requests.db`, re-validate each (action, params, owner, age, not
 * processed before), execute persona applies and rollbacks with the same
 * validation as `yukictl persona check` (stale previews refused, the live set
 * saved as a history version first, files installed atomically root:root
 * 0644), restart the daemon once if anything changed, and write one result
 * file per request plus an audit line. Root never writes the web's files and
 * trusts nothing in them.
 */
export async function processAdminRequests(deps: {
  paths: AdminPaths;
  sys: AdminSystem;
  clock: Clock;
  out: (line: string) => void;
}): Promise<Result<AdminRunSummary, AdminError>> {
  const { paths, sys, clock } = deps;
  const audit = (entry: Record<string, unknown>): void => {
    mkdirSync(dirname(paths.auditLog), { recursive: true, mode: 0o750 });
    appendFileSync(
      paths.auditLog,
      `${JSON.stringify({ time: new Date(clock.nowMs()).toISOString(), ...entry })}\n`,
      { mode: 0o600 },
    );
  };
  const dbFile = join(paths.dataDir, 'requests.db');
  const resultsDir = join(paths.adminDir, 'results');
  mkdirSync(resultsDir, { recursive: true, mode: 0o755 });
  const lock = join(paths.adminDir, '.lock');
  if (!takeLock(lock, clock.nowMs())) return ok({ skipped: 'locked', results: [] });
  try {
    // The release list: root fetches it itself, hourly and when a request needs it.
    const updates = sys.updates;
    const refresh = async (): Promise<string | undefined> => {
      if (!updates) return 'updates are not available here';
      const installed = updates.installed();
      const r = await updates.fetchReleases(installed);
      const now = new Date(clock.nowMs()).toISOString();
      if (r.ok) {
        writeReleases(paths.adminDir, r.value);
        return undefined;
      }
      const old = readReleases(paths.adminDir);
      writeReleases(paths.adminDir, {
        fetchedAt: old?.fetchedAt ?? now,
        installed,
        releases: old?.releases ?? [],
        error: r.error,
      });
      return r.error;
    };
    let known = readReleases(paths.adminDir);
    // After an update (or a rollback) the list still names the release it was fetched under:
    // stamp the versions installed now, so the web does not offer the release just installed.
    if (updates && known) {
      const current = updates.installed();
      if (current.core !== known.installed.core || current.web !== known.installed.web) {
        known = { ...known, installed: current };
        writeReleases(paths.adminDir, known);
      }
    }
    let refreshed = false;
    if (updates && (!known || clock.nowMs() - Date.parse(known.fetchedAt) > RELEASES_MAX_AGE_MS)) {
      await refresh();
      refreshed = true;
    }

    // Voicelab (web): the variant list for the web, and finished runs picked up.
    if (sys.voicelab) {
      const dir = join(paths.adminDir, 'voicelab');
      mkdirSync(dir, { recursive: true, mode: 0o755 });
      writeAtomic(
        join(dir, 'variants.json'),
        `${JSON.stringify({ variants: sys.voicelab.variants() }, null, 2)}\n`,
        0o644,
      );
      sweepVoicelab(sys.voicelab, resultsDir, clock, audit, deps.out);
    }

    if (!existsSync(dbFile)) return ok({ skipped: 'no_db', results: [] });
    if (existsSync(`${dbFile}-journal`)) return ok({ skipped: 'write_in_progress', results: [] });
    const copied = copyRequestsDb(dbFile, sys.requestsOwnerUid());
    if (!copied.ok) {
      audit({ event: 'refused_db', code: copied.error.code, message: copied.error.message });
      return copied;
    }
    let rows: Row[];
    try {
      const read = readPending(copied.value.copy, (id) =>
        existsSync(join(resultsDir, `${id}.json`)),
      );
      if (!read.ok) {
        audit({ event: 'refused_db', code: read.error.code, message: read.error.message });
        return read;
      }
      rows = read.value;
    } finally {
      copied.value.cleanup();
    }

    const done: { id: string; action: string; outcome: Outcome }[] = [];
    let installed = false;
    let updateStarted = false;
    let voicelabStarted = false;
    for (const row of rows) {
      if (typeof row.id !== 'string' || !ADMIN_REQUEST_ID.test(row.id)) {
        audit({ event: 'request', id: null, status: 'refused', code: 'invalid_request' });
        continue;
      }
      const id = row.id;
      if (existsSync(join(resultsDir, `${id}.json`))) continue;
      const action = typeof row.action === 'string' ? row.action.slice(0, 40) : 'unknown';
      let outcome = handle(row, action, { paths, sys, nowMs: clock.nowMs(), id });
      const vl = sys.voicelab;
      if (
        outcome.code === 'not_supported' &&
        sys.config &&
        (action === 'config_apply' || action === 'config_rollback')
      ) {
        // Root checks, saves, installs, restarts and waits for the daemon (or rolls back).
        outcome = await configRequest(action, JSON.parse(String(row.params)), {
          adminDir: paths.adminDir,
          nowMs: clock.nowMs(),
          id,
          sys: sys.config,
        });
      } else if (outcome.code === 'not_supported' && vl && action.startsWith('voicelab_')) {
        outcome = voicelabRequest(row, action, { vl, busy: voicelabStarted || vl.running(), id });
        if (outcome.status === 'running') voicelabStarted = true;
      } else if (outcome.code === 'not_supported' && updates && !action.startsWith('voicelab_')) {
        // A valid refresh_releases or update request: handled here.
        if (!refreshed) {
          const failed = await refresh();
          refreshed = true;
          if (failed !== undefined && action === 'refresh_releases')
            outcome = { status: 'failed', code: 'update_failed', message: failed.slice(0, 300) };
        }
        if (action === 'refresh_releases' && outcome.code === 'not_supported') {
          const n = readReleases(paths.adminDir)?.releases.length ?? 0;
          outcome = { status: 'applied', code: 'ok', message: `${String(n)} release(s) listed` };
        } else if (action === 'update') {
          outcome = startUpdate(row, {
            updates,
            adminDir: paths.adminDir,
            resultFile: join(resultsDir, `${id}.json`),
            busy: updateStarted || updates.running(),
          });
          if (outcome.status === 'running') {
            updateStarted = true;
            // The running state goes out now; the installer writes the final result.
            const running = adminResultSchema.parse({
              id,
              action,
              processedAt: new Date(clock.nowMs()).toISOString(),
              ...outcome,
            });
            writeAtomic(
              join(resultsDir, `${id}.json`),
              `${JSON.stringify(running, null, 2)}\n`,
              0o644,
            );
            audit({ event: 'request', id, action, status: 'running', code: 'ok' });
            deps.out(`${id} update: running (${running.from ?? '?'} → ${running.to ?? '?'})`);
            if (!updates.start(running.to ?? '', join(resultsDir, `${id}.json`))) {
              outcome = {
                status: 'failed',
                code: 'update_failed',
                message: 'the installer could not be started',
              };
              updateStarted = false;
            } else continue;
          }
        }
      }
      // A persona epoch, a backup, a promise, a memory or a content item changes no installed file: no restart.
      if (
        outcome.status === 'applied' &&
        !action.startsWith('persona_epoch_') &&
        !action.startsWith('content_') &&
        !action.startsWith('promise_') &&
        !action.startsWith('memory_') &&
        !action.startsWith('config_') &&
        !action.startsWith('merge_') &&
        action !== 'doctor_run' &&
        action !== 'idea_decide' &&
        action !== 'influence_label' &&
        action !== 'talk_revoke' &&
        action !== 'talk_applicant_decide' &&
        action !== 'talk_applicant_voice' &&
        action !== 'talk_applicant_invite' &&
        action !== 'person_rename' &&
        action !== 'person_forget' &&
        action !== 'production_review' &&
        action !== 'production_new' &&
        action !== 'mind_revert' &&
        // A mind change needs no restart; a mode change is read when the daemon starts.
        (!isMindAdminAction(action) || action === 'mode_set') &&
        !(action in BACKUP_ACTIONS)
      )
        installed = true;
      done.push({ id, action, outcome });
    }

    const restarted = installed ? sys.restartDaemon() : undefined;
    const results: AdminResult[] = [];
    for (const d of done) {
      const result = adminResultSchema.parse({
        id: d.id,
        action: d.action,
        processedAt: new Date(clock.nowMs()).toISOString(),
        ...d.outcome,
        ...(d.outcome.status === 'applied' && restarted !== undefined ? { restarted } : {}),
      });
      writeAtomic(join(resultsDir, `${d.id}.json`), `${JSON.stringify(result, null, 2)}\n`, 0o644);
      audit({
        event: 'request',
        id: d.id,
        action: d.action,
        status: result.status,
        code: result.code,
      });
      deps.out(`${d.id} ${d.action}: ${result.status} (${result.code}) ${result.message}`);
      results.push(result);
    }
    if (installed && restarted === false)
      deps.out('Persona changed, but the daemon was not restarted: restart it to load the change.');
    return ok({ results });
  } finally {
    rmSync(lock, { force: true });
  }
}

/**
 * A persona epoch request from the web. `persona_epoch_new` names the persona
 * the owner confirmed: refused when the live persona has another name (the
 * page was stale). `persona_epoch_revert` names the epoch: refused when another
 * one is active. The work runs as yuki (see {@link AdminSystem.personaEpoch}).
 */
function epochRequest(
  action: 'persona_epoch_new' | 'persona_epoch_revert',
  params: unknown,
  ctx: { paths: AdminPaths; sys: AdminSystem },
): Outcome {
  const run = ctx.sys.personaEpoch;
  let request: { kind: 'new' } | { kind: 'revert'; epochId: string };
  if (action === 'persona_epoch_new') {
    const p = personaEpochNewParamsSchema.safeParse(params);
    if (!p.success) return refused('invalid_request', 'params do not match persona_epoch_new');
    if (!run) return refused('not_supported', 'persona epochs are not available on this host');
    const live = loadPersona(ctx.paths.personaDir);
    if (!live.ok) return { status: 'failed', code: 'epoch_failed', message: live.error.message };
    if (live.value.name !== p.data.name)
      return refused(
        'stale',
        `the live persona is ${live.value.name}, not ${p.data.name}: reload the page`,
      );
    request = { kind: 'new' };
  } else {
    const p = personaEpochRevertParamsSchema.safeParse(params);
    if (!p.success) return refused('invalid_request', 'params do not match persona_epoch_revert');
    if (!run) return refused('not_supported', 'persona epochs are not available on this host');
    request = { kind: 'revert', epochId: p.data.epochId };
  }
  const o = run(request);
  if (!o) return { status: 'failed', code: 'epoch_failed', message: 'the epoch command failed' };
  if (!o.ok)
    return o.code === 'no_epoch'
      ? refused('no_epoch', o.message)
      : o.code === 'other_epoch'
        ? refused('stale', o.message)
        : { status: 'failed', code: 'epoch_failed', message: o.message.slice(0, 300) };
  return {
    status: 'applied',
    code: 'ok',
    message:
      o.action === 'new'
        ? `epoch started for ${o.epoch.name}: ${String(o.counts.memories)} memories, ${String(o.counts.shares)} share items, ${String(o.counts.notes)} notes archived`
        : `epoch reverted: ${String(o.counts.memories)} memories, ${String(o.counts.shares)} share items, ${String(o.counts.notes)} notes restored`,
    epoch: {
      id: o.epoch.id,
      startedAt: o.epoch.startedAt,
      name: o.epoch.name,
      memories: o.counts.memories,
      shares: o.counts.shares,
      notes: o.counts.notes,
      ...(o.kept ? { kept: o.kept } : {}),
    },
  };
}

/**
 * Check an update request against root's own release list: a tag in the list,
 * installable, newer than the installed release, then no other update running. `running` means the
 * caller starts the installer.
 */
function startUpdate(
  row: Row,
  ctx: { updates: UpdateSystem; adminDir: string; resultFile: string; busy: boolean },
): Outcome {
  const params = updateParamsSchema.parse(JSON.parse(String(row.params)));
  const list = readReleases(ctx.adminDir);
  const release = list?.releases.find((r) => r.tag === params.tag);
  if (!release) return refused('unknown_tag', `${params.tag} is not in the release list`);
  if (!release.installable)
    return refused('not_installable', `${params.tag} has no release tarball with its checksum`);
  const installed = ctx.updates.installed();
  if (!isNewer(release.version, installed.core))
    return refused('not_newer', `${params.tag} is not newer than the installed ${installed.core}`);
  // Checked last, so a wrong request is reported as wrong even while another update runs.
  if (ctx.busy) return refused('busy', 'another update is running');
  return {
    status: 'running',
    code: 'ok',
    message: `updating ${installed.core} to ${release.version}`,
    from: installed.core,
    to: params.tag,
  };
}

/** Start a voicelab estimate (runs now) or run (in the background) for a valid request. */
function voicelabRequest(
  row: Row,
  action: string,
  ctx: { vl: VoicelabSystem; busy: boolean; id: string },
): Outcome {
  const params = voicelabParamsSchema.parse(JSON.parse(String(row.params)));
  const mode = action === 'voicelab_run' ? 'run' : 'estimate';
  if (mode === 'run' && ctx.busy) return refused('busy', 'another voicelab run is going on');
  const jobDir = ctx.vl.prepare(
    ctx.id,
    {
      mode,
      from: params.from,
      to: params.to,
      variants: params.variants,
      samples: params.samples,
      maxUsd: params.maxUsd,
    },
    params.persona,
  );
  if (mode === 'run')
    return ctx.vl.start(jobDir)
      ? { status: 'running', code: 'ok', message: 'the voicelab run is going', voicelab: {} }
      : { status: 'failed', code: 'voicelab_failed', message: 'the run could not be started' };
  const state = ctx.vl.estimate(jobDir);
  if (state?.status === 'done')
    return {
      status: 'applied',
      code: 'ok',
      message: `${String(state.turns)} turns, ${String(state.estimate.calls)} calls, about $${state.estimate.usd.toFixed(2)}`,
      voicelab: { turns: state.turns, estimate: state.estimate },
    };
  return {
    status: 'failed',
    code: 'voicelab_failed',
    message:
      state?.status === 'failed' ? state.message.slice(0, 300) : 'the estimate did not finish',
  };
}

/** Pick up finished voicelab runs: publish the report for the web and write the final result. */
function sweepVoicelab(
  vl: VoicelabSystem,
  resultsDir: string,
  clock: Clock,
  audit: (e: Record<string, unknown>) => void,
  out: (line: string) => void,
): void {
  let names: string[];
  try {
    names = readdirSync(resultsDir).filter((n) => n.endsWith('.json'));
  } catch {
    return;
  }
  for (const name of names) {
    const id = name.slice(0, -5);
    if (!ADMIN_REQUEST_ID.test(id)) continue;
    let current: AdminResult;
    try {
      const r = adminResultSchema.safeParse(
        JSON.parse(readFileSync(join(resultsDir, name), 'utf8')),
      );
      if (!r.success) continue;
      current = r.data;
    } catch {
      continue;
    }
    if (current.action !== 'voicelab_run' || current.status !== 'running') continue;
    const state = vl.read(vl.jobDir(id));
    let outcome: Outcome | undefined;
    if (state?.status === 'done' && state.run !== undefined) {
      outcome = vl.publish(id, state.run)
        ? {
            status: 'applied',
            code: 'ok',
            message: `${String(state.turns)} turns, $${(state.costUsd ?? 0).toFixed(2)}`,
            voicelab: {
              turns: state.turns,
              estimate: state.estimate,
              run: state.run,
              ...(state.costUsd !== undefined ? { costUsd: state.costUsd } : {}),
            },
          }
        : {
            status: 'failed',
            code: 'voicelab_failed',
            message: 'the report could not be published',
          };
    } else if (state?.status === 'failed') {
      outcome = { status: 'failed', code: 'voicelab_failed', message: state.message.slice(0, 300) };
    } else if (!vl.running()) {
      outcome = {
        status: 'failed',
        code: 'voicelab_failed',
        message: 'the run stopped without a result',
      };
    }
    if (!outcome) continue;
    const result = adminResultSchema.parse({
      id,
      action: 'voicelab_run',
      processedAt: new Date(clock.nowMs()).toISOString(),
      ...outcome,
    });
    writeAtomic(join(resultsDir, name), `${JSON.stringify(result, null, 2)}\n`, 0o644);
    audit({
      event: 'request',
      id,
      action: 'voicelab_run',
      status: result.status,
      code: result.code,
    });
    out(`${id} voicelab_run: ${result.status} (${result.code}) ${result.message}`);
  }
}

/** The content hub's admin actions: their params and the `yukictl content apply` action. */
const CONTENT_REQUESTS: Readonly<
  Record<
    string,
    | {
        schema: { safeParse: (v: unknown) => { success: boolean; data?: unknown } };
        action: ContentAction;
      }
    | undefined
  >
> = {
  content_new: { schema: contentNewParamsSchema, action: 'new' },
  content_decide: { schema: contentDecideParamsSchema, action: 'decide' },
  content_approve: { schema: contentApproveParamsSchema, action: 'approve' },
  content_edit: { schema: contentEditParamsSchema, action: 'edit' },
  content_publish: { schema: contentPublishParamsSchema, action: 'publish' },
  content_plan: { schema: contentPlanParamsSchema, action: 'plan' },
  content_image: { schema: contentImageParamsSchema, action: 'image' },
};

/** Validate and execute one row. */
function handle(
  row: Row,
  action: string,
  ctx: { paths: AdminPaths; sys: AdminSystem; nowMs: number; id: string },
): Outcome {
  if (row.requested_by !== 'owner') return refused('not_owner', 'not requested by the owner');
  if (
    action !== 'persona_apply' &&
    action !== 'persona_rollback' &&
    action !== 'update' &&
    action !== 'refresh_releases' &&
    action !== 'voicelab_estimate' &&
    action !== 'voicelab_run' &&
    action !== 'persona_epoch_new' &&
    action !== 'persona_epoch_revert' &&
    !(action in BACKUP_ACTIONS) &&
    action !== 'promise_close' &&
    action !== 'promise_drop' &&
    action !== 'memory_revert' &&
    action !== 'config_apply' &&
    action !== 'config_rollback' &&
    action !== 'merge_apply' &&
    action !== 'merge_reject' &&
    action !== 'doctor_run' &&
    action !== 'idea_decide' &&
    action !== 'influence_label' &&
    action !== 'talk_revoke' &&
    action !== 'talk_applicant_decide' &&
    action !== 'talk_applicant_voice' &&
    action !== 'talk_applicant_invite' &&
    action !== 'memory_forget' &&
    action !== 'person_rename' &&
    action !== 'person_forget' &&
    action !== 'production_review' &&
    action !== 'production_new' &&
    action !== 'mind_revert' &&
    !isMindAdminAction(action) &&
    !(action in CONTENT_REQUESTS)
  )
    return refused('unknown_action', 'unknown action');
  const created = typeof row.created_at === 'string' ? Date.parse(row.created_at) : NaN;
  if (Number.isNaN(created)) return refused('invalid_request', 'created_at is not a time');
  if (ctx.nowMs - created > MAX_AGE_MS)
    return { status: 'expired', code: 'expired', message: 'older than 24 hours' };
  if (created - ctx.nowMs > MAX_FUTURE_MS)
    return refused('invalid_request', 'created_at is in the future');
  if (
    typeof row.params !== 'string' ||
    Buffer.byteLength(row.params, 'utf8') > ADMIN_MAX_PARAMS_BYTES
  )
    return refused('invalid_request', 'params missing or too large');
  let params: unknown;
  try {
    params = JSON.parse(row.params);
  } catch {
    return refused('invalid_request', 'params are not JSON');
  }
  // Config edits are run by the caller (they wait for the daemon to come back) where supported.
  if (action === 'config_apply' || action === 'config_rollback')
    return refused('not_supported', 'config edits are not available on this host');
  // Updates and the release list are run by the caller when this host supports them.
  if (action === 'update') {
    if (!updateParamsSchema.safeParse(params).success)
      return refused('invalid_request', 'params do not match update');
    return refused('not_supported', 'updates are not available on this host');
  }
  if (action === 'refresh_releases') {
    if (params === null || typeof params !== 'object' || Object.keys(params).length > 0)
      return refused('invalid_request', 'refresh_releases takes no params');
    return refused('not_supported', 'release lists are not available on this host');
  }
  if (action === 'voicelab_estimate' || action === 'voicelab_run') {
    if (!voicelabParamsSchema.safeParse(params).success)
      return refused('invalid_request', `params do not match ${action}`);
    return refused('not_supported', 'voicelab runs are not available on this host');
  }

  if (action === 'persona_epoch_new' || action === 'persona_epoch_revert')
    return epochRequest(action, params, ctx);
  if (action === 'promise_close' || action === 'promise_drop') {
    const p = promiseActionParamsSchema.safeParse(params);
    if (!p.success) return refused('invalid_request', `params do not match ${action}`);
    const run = ctx.sys.promise;
    if (!run) return refused('not_supported', 'promises cannot be changed from the web here');
    const o = run(action === 'promise_close' ? 'done' : 'drop', p.data.id);
    if (!o)
      return { status: 'failed', code: 'promise_failed', message: 'the promise command failed' };
    if (!o.ok)
      return o.code === 'unknown_promise'
        ? refused('unknown_promise', o.message)
        : { status: 'failed', code: 'promise_failed', message: o.message.slice(0, 300) };
    return {
      status: 'applied',
      code: 'ok',
      message: `promise ${o.id} ${o.action === 'done' ? 'closed' : 'dropped'}`,
    };
  }
  if (action === 'memory_revert') {
    const p = memoryRevertParamsSchema.safeParse(params);
    if (!p.success) return refused('invalid_request', 'params do not match memory_revert');
    const run = ctx.sys.memoryRevert;
    if (!run) return refused('not_supported', 'memories cannot be reverted from the web here');
    const o = run(p.data.id, p.data.rev);
    if (!o)
      return { status: 'failed', code: 'memory_failed', message: 'the memory command failed' };
    // The memory store refusing the revert (its code first in the message) is a refusal too.
    if (!o.ok)
      return o.code === 'failed'
        ? refused(
            'memory_failed',
            `${o.cause !== undefined ? `${o.cause}: ` : ''}${o.message}`.slice(0, 300),
          )
        : refused('unknown_memory', o.message.slice(0, 300));
    return {
      status: 'applied',
      code: 'ok',
      message: `memory ${o.id} reverted to rev ${String(o.rev)}`,
    };
  }
  if (action === 'production_new') {
    const p = productionNewParamsSchema.safeParse(params);
    if (!p.success) return refused('invalid_request', 'params do not match production_new');
    const run = ctx.sys.productionNew;
    if (!run) return refused('not_supported', 'productions cannot be started from the web here');
    const o = run(p.data.title, p.data.pitch);
    if (!o)
      return {
        status: 'failed',
        code: 'production_failed',
        message: 'the productions command failed',
      };
    if (!o.ok)
      return refused(
        o.code === 'failed' ? 'production_failed' : 'invalid_request',
        o.message.slice(0, 300),
      );
    return { status: 'applied', code: 'ok', message: `production ${o.id}: ${o.state}` };
  }
  const contentRequest = CONTENT_REQUESTS[action];
  if (contentRequest !== undefined) {
    const p = contentRequest.schema.safeParse(params);
    if (!p.success) return refused('invalid_request', `params do not match ${action}`);
    if (
      action === 'content_decide' &&
      (p.data as { decision?: string }).decision === 'changes' &&
      ((p.data as { note?: string }).note ?? '').trim() === ''
    )
      return refused('invalid_request', 'say what should change (a note is required)');
    const run = ctx.sys.content;
    if (!run) return refused('not_supported', 'content cannot be changed from the web here');
    const o = run(contentRequest.action, p.data);
    if (!o)
      return { status: 'failed', code: 'content_failed', message: 'the content command failed' };
    if (!o.ok)
      return o.code === 'failed'
        ? { status: 'failed', code: 'content_failed', message: o.message.slice(0, 300) }
        : refused(o.code === 'invalid' ? 'invalid_request' : o.code, o.message.slice(0, 300));
    return {
      status: 'applied',
      code: 'ok',
      message: `content ${o.id}: ${o.status} (${o.message})`,
    };
  }
  if (isMindAdminAction(action)) {
    const run = ctx.sys.mindAction;
    if (!run) return refused('not_supported', 'her mind cannot be changed from the web here');
    const o = run(action, params);
    if (!o) return { status: 'failed', code: 'mind_failed', message: 'the mind command failed' };
    return { status: o.status, code: o.code, message: o.message.slice(0, 300) };
  }
  if (action === 'mind_revert') {
    const p = mindRevertParamsSchema.safeParse(params);
    if (!p.success) return refused('invalid_request', 'params do not match mind_revert');
    const run = ctx.sys.mindRevert;
    if (!run) return refused('not_supported', 'mind changes cannot be undone from the web here');
    const o = run(p.data.eventId);
    if (!o) return { status: 'failed', code: 'revert_failed', message: 'the mind command failed' };
    if (!o.ok)
      return refused(
        o.code === 'failed'
          ? 'revert_failed'
          : o.code === 'not_found'
            ? 'unknown_event'
            : 'not_revertible',
        o.message.slice(0, 300),
      );
    return {
      status: 'applied',
      code: 'ok',
      message: `event ${String(o.event)} undone (${o.undid} of ${o.node})`,
    };
  }
  if (action === 'production_review') {
    const p = productionReviewParamsSchema.safeParse(params);
    if (!p.success) return refused('invalid_request', 'params do not match production_review');
    const run = ctx.sys.productionReview;
    if (!run) return refused('not_supported', 'productions cannot be reviewed from the web here');
    const o = run(p.data.id, p.data.decision, p.data.note);
    if (!o)
      return {
        status: 'failed',
        code: 'production_failed',
        message: 'the productions command failed',
      };
    if (!o.ok)
      return refused(
        o.code === 'unknown_production'
          ? 'unknown_production'
          : o.code === 'failed'
            ? 'production_failed'
            : 'invalid_request',
        o.message.slice(0, 300),
      );
    return { status: 'applied', code: 'ok', message: `production ${o.id}: ${o.state}` };
  }
  if (action === 'influence_label') {
    const p = influenceLabelParamsSchema.safeParse(params);
    if (!p.success) return refused('invalid_request', 'params do not match influence_label');
    // The ids become command-line arguments of the mind command: one starting with a dash
    // would be read as an option there.
    if (p.data.runId.startsWith('-') || p.data.itemId.startsWith('-'))
      return refused('invalid_request', 'ids must not start with a dash');
    const run = ctx.sys.influenceLabel;
    if (!run) return refused('not_supported', 'candidates cannot be labelled from the web here');
    const o = run(p.data.kind, p.data.runId, p.data.itemId, p.data.label);
    if (!o) return { status: 'failed', code: 'label_failed', message: 'the mind command failed' };
    if (!o.ok)
      return refused(
        o.code === 'unknown_candidate' ? 'unknown_candidate' : 'label_failed',
        o.message.slice(0, 300),
      );
    return {
      status: 'applied',
      code: 'ok',
      message: `${o.kind} ${o.itemId} in run ${o.runId}: ${o.label}`,
    };
  }
  if (action === 'talk_revoke') {
    const p = talkRevokeParamsSchema.safeParse(params);
    if (!p.success) return refused('invalid_request', 'params do not match talk_revoke');
    if (!/^[A-Za-z0-9]+$/.test(p.data.id)) return refused('invalid_request', 'not an id');
    const run = ctx.sys.talk;
    if (!run) return refused('not_supported', 'talk sessions cannot be ended from the web here');
    const o = run(['revoke', p.data.id]);
    if (!o) return { status: 'failed', code: 'talk_failed', message: 'the talk command failed' };
    if (!o.ok)
      return refused(
        o.code === 'not_found' ? 'not_found' : 'invalid_request',
        o.message.slice(0, 300),
      );
    return { status: 'applied', code: 'ok', message: `session ${o.id} ended` };
  }
  if (action === 'talk_applicant_decide') {
    const p = talkApplicantDecideParamsSchema.safeParse(params);
    if (!p.success) return refused('invalid_request', 'params do not match talk_applicant_decide');
    const run = ctx.sys.talk;
    if (!run)
      return refused('not_supported', 'requests to talk cannot be answered from the web here');
    const o = run(['decide', p.data.personId, p.data.decision]);
    if (!o) return { status: 'failed', code: 'talk_failed', message: 'the talk command failed' };
    if (!o.ok)
      return refused(
        o.code === 'not_found' ? 'not_found' : 'invalid_request',
        o.message.slice(0, 300),
      );
    return {
      status: 'applied',
      code: 'ok',
      message: `${p.data.personId}: ${o.action === 'decide' || o.action === 'undo' ? o.status : 'done'}`,
    };
  }
  if (action === 'talk_applicant_voice') {
    const p = talkApplicantVoiceParamsSchema.safeParse(params);
    if (!p.success) return refused('invalid_request', 'params do not match talk_applicant_voice');
    const run = ctx.sys.talk;
    if (!run) return refused('not_supported', 'her voice cannot be given from the web here');
    const o = run(['voice', p.data.personId, p.data.voice ? 'on' : 'off']);
    if (!o) return { status: 'failed', code: 'talk_failed', message: 'the talk command failed' };
    if (!o.ok)
      return refused(
        o.code === 'not_found' || o.code === 'not_approved' ? o.code : 'invalid_request',
        o.message.slice(0, 300),
      );
    return {
      status: 'applied',
      code: 'ok',
      message: `${p.data.personId}: voice ${p.data.voice ? 'on' : 'off'}`,
    };
  }
  if (action === 'talk_applicant_invite') {
    const p = talkApplicantInviteParamsSchema.safeParse(params);
    if (!p.success) return refused('invalid_request', 'params do not match talk_applicant_invite');
    const run = ctx.sys.talk;
    if (!run) return refused('not_supported', 'invitations cannot be made from the web here');
    // The name is the owner's own text: one argument in `--name=` form, never read as an option.
    const o = run([
      'invite',
      p.data.discordId,
      ...(p.data.name !== undefined ? [`--name=${p.data.name}`] : []),
      ...(p.data.voice === true ? ['--voice'] : []),
    ]);
    if (!o) return { status: 'failed', code: 'talk_failed', message: 'the talk command failed' };
    if (!o.ok)
      return refused(
        o.code === 'listed' || o.code === 'exists' || o.code === 'blocked' || o.code === 'invited'
          ? o.code
          : 'invalid_request',
        o.message.slice(0, 300),
      );
    return { status: 'applied', code: 'ok', message: `discord:${p.data.discordId}: invited` };
  }
  if (action === 'memory_forget') {
    const p = memoryForgetParamsSchema.safeParse(params);
    if (!p.success) return refused('invalid_request', 'params do not match memory_forget');
    const run = ctx.sys.memoryForget;
    if (!run) return refused('not_supported', 'memories cannot be forgotten from the web here');
    const o = run(p.data.id);
    if (!o)
      return { status: 'failed', code: 'memory_failed', message: 'the memory command failed' };
    if (!o.ok)
      return refused(
        o.code === 'unknown_memory' ? 'unknown_memory' : 'memory_failed',
        o.message.slice(0, 300),
      );
    return { status: 'applied', code: 'ok', message: `memory ${o.id} forgotten` };
  }
  if (action === 'person_rename' || action === 'person_forget') {
    const rename = action === 'person_rename';
    const p = rename
      ? personRenameParamsSchema.safeParse(params)
      : personForgetParamsSchema.safeParse(params);
    if (!p.success) return refused('invalid_request', `params do not match ${action}`);
    const run = ctx.sys.people;
    if (!run) return refused('not_supported', 'people cannot be changed from the web here');
    // Names are the owner's own text: one argument in `--name=` form, never read as an option.
    const o = run(
      'name' in p.data
        ? ['rename', p.data.personId, `--name=${p.data.name}`]
        : ['forget', p.data.personId, `--confirm=${p.data.confirmName}`],
    );
    if (!o)
      return { status: 'failed', code: 'people_failed', message: 'the people command failed' };
    if (!o.ok)
      return refused(
        o.code === 'not_found' || o.code === 'owner' || o.code === 'name_mismatch'
          ? o.code
          : 'invalid_request',
        o.message.slice(0, 300),
      );
    return {
      status: 'applied',
      code: 'ok',
      message:
        o.action === 'rename'
          ? `${o.id} renamed`
          : `${o.id} forgotten (${String(o.messages)} messages, ${String(o.memories)} memories, ${String(o.mindNodes)} mind nodes)`,
    };
  }
  if (action === 'idea_decide') {
    const p = ideaDecideParamsSchema.safeParse(params);
    if (!p.success) return refused('invalid_request', 'params do not match idea_decide');
    const run = ctx.sys.ideaDecide;
    if (!run) return refused('not_supported', 'video ideas cannot be decided from the web here');
    const o = run(p.data.id, p.data.decision);
    if (!o) return { status: 'failed', code: 'idea_failed', message: 'the mind command failed' };
    if (!o.ok)
      return refused(
        o.code === 'unknown_idea' ? 'unknown_idea' : 'idea_failed',
        o.message.slice(0, 300),
      );
    return {
      status: 'applied',
      code: 'ok',
      message: `video idea ${o.id}: ${o.decision === 'accept' ? 'accepted' : o.decision === 'defer' ? 'deferred' : 'declined'}${o.production !== undefined ? `, production ${o.production}` : ''}`,
    };
  }
  if (action === 'doctor_run') {
    if (params === null || typeof params !== 'object' || Object.keys(params).length > 0)
      return refused('invalid_request', 'doctor_run takes no params');
    const run = ctx.sys.doctor;
    if (!run) return refused('not_supported', 'the doctor cannot run from the web here');
    const checks = run().map((c) => ({
      name: c.name.slice(0, 200),
      ok: c.ok,
      ...(c.warn === true ? { warn: true } : {}),
      ...(c.detail !== undefined ? { detail: c.detail.slice(0, 500) } : {}),
    }));
    const failed = checks.filter((c) => !c.ok);
    const warned = checks.filter((c) => c.ok && c.warn === true).length;
    return {
      status: 'applied',
      code: 'ok',
      message: `${String(checks.length - failed.length)} passed, ${String(failed.length)} failed, ${String(warned)} warning(s)`,
      checks,
      doctor: { passed: checks.length - failed.length, failed: failed.map((c) => c.name) },
    };
  }
  if (action === 'merge_apply' || action === 'merge_reject') {
    const p = mergeActionParamsSchema.safeParse(params);
    if (!p.success) return refused('invalid_request', `params do not match ${action}`);
    const run = ctx.sys.merge;
    if (!run)
      return refused('not_supported', 'merge proposals cannot be decided from the web here');
    const verb = action === 'merge_apply' ? 'apply' : 'reject';
    const o = run(verb, p.data.id);
    if (!o) return { status: 'failed', code: 'merge_failed', message: 'the merges command failed' };
    if (!o.ok)
      return refused(
        o.code === 'unknown_merge' ? 'unknown_merge' : 'merge_failed',
        o.message.slice(0, 300),
      );
    return {
      status: 'applied',
      code: 'ok',
      message:
        verb === 'apply'
          ? `merged ${o.sourceId} into ${o.targetId} (revertible from the memory's history)`
          : `proposal ${o.id} rejected; it will not be proposed again`,
    };
  }
  const backupAction = BACKUP_ACTIONS[action];
  if (backupAction !== undefined) {
    if (params === null || typeof params !== 'object' || Object.keys(params).length > 0)
      return refused('invalid_request', `${action} takes no params`);
    const backup = ctx.sys.backup;
    if (!backup) return refused('not_supported', 'backups from the web are not available here');
    // restic locks the repository: one step at a time.
    if (backup.running())
      return refused('busy', 'a backup, check or restore test is already running');
    if (!backup.start(backupAction.step))
      return {
        status: 'failed',
        code: 'backup_failed',
        message: `the ${backupAction.what} could not be started`,
      };
    return {
      status: 'applied',
      code: 'ok',
      message: `${backupAction.what} started; its result appears on the backup page and in the activity log`,
    };
  }

  const { paths, sys } = ctx;
  let live: Map<string, string>;
  try {
    live = readPersonaSet(paths.personaDir);
  } catch {
    return { status: 'failed', code: 'install_failed', message: 'cannot read the persona dir' };
  }

  let target: Map<string, string>;
  let removeExtra: boolean;
  if (action === 'persona_apply') {
    const p = personaApplyParamsSchema.safeParse(params);
    if (!p.success) return refused('invalid_request', 'params do not match persona_apply');
    if (new Set(p.data.files.map((f) => f.name)).size !== p.data.files.length)
      return refused('invalid_request', 'a file is listed twice');
    if (!matchesBase(live, p.data.base))
      return refused('stale', 'the persona changed since this edit was started');
    target = new Map(live);
    for (const f of p.data.files) target.set(f.name, f.content);
    removeExtra = false;
  } else {
    const p = personaRollbackParamsSchema.safeParse(params);
    if (!p.success) return refused('invalid_request', 'params do not match persona_rollback');
    if (!matchesBase(live, p.data.base))
      return refused('stale', 'the persona changed since this rollback was chosen');
    const version = readVersion(paths.adminDir, p.data.historyId);
    if (!version) return refused('unknown_history', 'no such history version');
    target = version;
    removeExtra = true;
  }

  const same = target.size === live.size && [...target].every(([n, t]) => live.get(n) === t);
  if (same) return refused('invalid_request', 'nothing would change');
  const problems = validateSet(target);
  if (problems.length > 0)
    return refused('invalid_persona', 'the persona would not load', {
      problems: problems.slice(0, 50).map((p) => p.slice(0, 300)),
    });

  let historyId: string;
  try {
    historyId = saveHistory(paths.adminDir, live, { requestId: ctx.id, action, nowMs: ctx.nowMs });
  } catch {
    return { status: 'failed', code: 'install_failed', message: 'cannot save the history version' };
  }
  try {
    const { changed, removed } = install(paths.personaDir, live, target, removeExtra, sys);
    return {
      status: 'applied',
      code: 'ok',
      message: `${String(changed.length)} file(s) installed${removed.length > 0 ? `, ${String(removed.length)} removed` : ''}`,
      historyId,
      changed,
      ...(removed.length > 0 ? { removed } : {}),
    };
  } catch {
    // Put the previous set back as far as possible; the history version has it in full.
    try {
      install(paths.personaDir, readPersonaSet(paths.personaDir), live, true, sys);
    } catch {
      // Reported below: the owner rolls back to historyId.
    }
    return {
      status: 'failed',
      code: 'install_failed',
      message: `installing failed; the previous set is history version ${historyId}`,
      historyId,
    };
  }
}
