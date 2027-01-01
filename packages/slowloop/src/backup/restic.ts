import { spawn } from 'node:child_process';
import { err, ok, redactSecrets, type AppError, type Clock, type Result } from '@yuki/kernel';

/** A restic target as configured (`backup.targets[]`). */
export type ResticTarget = {
  name: string;
  repository: string;
  password_env: string;
  credentials_env?: string | undefined;
};

/** Why a restic call failed; `message` is redacted and short. */
export type ResticError = AppError<
  | 'restic_missing'
  | 'no_password'
  | 'unreachable'
  | 'not_initialized'
  | 'restic_failed'
  | 'bad_output'
  | 'interrupted'
>;

/**
 * The code of a failed restic call from its (redacted) error text. restic
 * words a repository it cannot reach like a missing one ("unable to open
 * config file … Is there a repository"), so a network failure (refused,
 * timed out, no route, unknown host) is told apart first: `unreachable`.
 */
export function resticErrorCode(text: string): 'unreachable' | 'not_initialized' | 'restic_failed' {
  if (
    /dial tcp|connection refused|no route to host|network is unreachable|i\/o timeout|timeout awaiting|context deadline exceeded|no such host|connection reset|server misbehaving|tls handshake timeout/i.test(
      text,
    )
  )
    return 'unreachable';
  if (/is there a repository|unable to open config file|repository does not exist/i.test(text))
    return 'not_initialized';
  return 'restic_failed';
}

/** The restic operations the backup jobs use. */
export interface Restic {
  /** Back up `paths`; returns the new snapshot id. */
  backup(
    target: ResticTarget,
    paths: readonly string[],
    tags: readonly string[],
  ): Promise<Result<string, ResticError>>;
  /** Snapshot ids and times, oldest first. */
  snapshots(target: ResticTarget): Promise<Result<{ id: string; time: string }[], ResticError>>;
  check(target: ResticTarget, readDataSubset: string): Promise<Result<void, ResticError>>;
  restore(
    target: ResticTarget,
    snapshotId: string,
    dir: string,
  ): Promise<Result<void, ResticError>>;
  /** `restic cat config`: whether the repository answers (read-only and cheap; the doctor's check). */
  ping(target: ResticTarget): Promise<Result<void, ResticError>>;
  /** Only for tests: an append-only server must refuse it. */
  forget(target: ResticTarget, snapshotId: string): Promise<Result<void, ResticError>>;
  init(target: ResticTarget): Promise<Result<void, ResticError>>;
}

/** Dependencies of {@link createRestic}. */
export type ResticDeps = {
  /** The restic binary (default `restic` on PATH). */
  binary?: string;
  /** Where restic keeps its cache (`{data_dir}/restic-cache`). */
  cacheDir: string;
  /** The process environment holding the target secrets (read by name only). */
  env: NodeJS.ProcessEnv;
  /** Time limit of one call. */
  timeoutMs?: number;
  clock: Clock;
};

const DEFAULT_TIMEOUT_MS = 6 * 3_600_000;

/**
 * restic through its CLI. Each call gets an explicit environment: `PATH`,
 * `HOME`, the cache directory, the repository, the password and (for a
 * rest-server) `RESTIC_REST_USERNAME` / `RESTIC_REST_PASSWORD` from the
 * target's `credentials_env` (`user:password`). Secrets never appear on the
 * command line or in errors (stderr is redacted and cut).
 */
export function createRestic(deps: ResticDeps): Restic {
  const binary = deps.binary ?? 'restic';
  const call = (
    target: ResticTarget,
    args: readonly string[],
  ): Promise<Result<string, ResticError>> => {
    const password = deps.env[target.password_env];
    if (password === undefined || password === '')
      return Promise.resolve(
        err({ code: 'no_password', message: `${target.password_env} is not set` }),
      );
    const env: Record<string, string> = {
      PATH: deps.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: deps.cacheDir,
      RESTIC_CACHE_DIR: deps.cacheDir,
      RESTIC_REPOSITORY: target.repository,
      RESTIC_PASSWORD: password,
    };
    if (target.credentials_env !== undefined) {
      const cred = deps.env[target.credentials_env] ?? '';
      const i = cred.indexOf(':');
      if (i > 0) {
        env.RESTIC_REST_USERNAME = cred.slice(0, i);
        env.RESTIC_REST_PASSWORD = cred.slice(i + 1);
      }
    }
    return new Promise((resolve) => {
      let out = '';
      let errText = '';
      let timedOut = false;
      let child;
      try {
        child = spawn(binary, [...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch {
        resolve(err({ code: 'restic_missing', message: `${binary} could not be started` }));
        return;
      }
      const limitMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const timer = deps.clock.setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, limitMs);
      child.stdout.on('data', (c: Buffer) => {
        out += c.toString('utf8');
      });
      child.stderr.on('data', (c: Buffer) => {
        if (errText.length < 20_000) errText += c.toString('utf8');
      });
      child.on('error', (e: NodeJS.ErrnoException) => {
        deps.clock.clearTimeout(timer);
        resolve(
          err({
            code: e.code === 'ENOENT' ? 'restic_missing' : 'restic_failed',
            message: e.code === 'ENOENT' ? `${binary} is not installed` : 'restic could not run',
          }),
        );
      });
      child.on('close', (code, signal) => {
        deps.clock.clearTimeout(timer);
        if (code === 0) {
          resolve(ok(out));
          return;
        }
        // Stopped by a signal from outside (a restart or an update stopping the service), not by
        // our own time limit: not a failure of the repository.
        if (!timedOut && code === null && signal !== null) {
          resolve(
            err({
              code: 'interrupted',
              message: 'restic was stopped before it finished (a restart?)',
            }),
          );
          return;
        }
        if (timedOut) {
          resolve(
            err({
              code: 'unreachable',
              message: `restic gave no answer within ${String(Math.round(limitMs / 1000))} s`,
            }),
          );
          return;
        }
        let msg = redactSecrets(errText).split(password).join('[REDACTED]').trim();
        if (env.RESTIC_REST_PASSWORD !== undefined)
          msg = msg.split(env.RESTIC_REST_PASSWORD).join('[REDACTED]');
        resolve(
          err({
            code: resticErrorCode(msg),
            message:
              msg.split('\n').slice(-3).join(' ').slice(0, 300) ||
              `restic exited with ${String(code)}`,
          }),
        );
      });
    });
  };

  return {
    async backup(target, paths, tags) {
      const r = await call(target, [
        'backup',
        '--json',
        '--no-scan',
        ...tags.flatMap((t) => ['--tag', t]),
        ...paths,
      ]);
      if (!r.ok) return r;
      for (const line of r.value.split('\n').reverse()) {
        try {
          const j = JSON.parse(line) as { message_type?: string; snapshot_id?: string };
          if (j.message_type === 'summary' && typeof j.snapshot_id === 'string')
            return ok(j.snapshot_id);
        } catch {
          // progress lines
        }
      }
      return err({ code: 'bad_output', message: 'restic did not report a snapshot id' });
    },
    async snapshots(target) {
      const r = await call(target, ['snapshots', '--json']);
      if (!r.ok) return r;
      try {
        const list = JSON.parse(r.value) as { id: string; time: string }[];
        return ok(list.map((s) => ({ id: s.id, time: s.time })));
      } catch {
        return err({ code: 'bad_output', message: 'restic snapshots: not JSON' });
      }
    },
    async check(target, subset) {
      const r = await call(target, ['check', `--read-data-subset=${subset}`]);
      return r.ok ? ok(undefined) : r;
    },
    async restore(target, snapshotId, dir) {
      const r = await call(target, ['restore', snapshotId, '--target', dir]);
      return r.ok ? ok(undefined) : r;
    },
    async ping(target) {
      const r = await call(target, ['cat', 'config']);
      return r.ok ? ok(undefined) : r;
    },
    async forget(target, snapshotId) {
      const r = await call(target, ['forget', snapshotId]);
      return r.ok ? ok(undefined) : r;
    },
    async init(target) {
      const r = await call(target, ['init']);
      return r.ok ? ok(undefined) : r;
    },
  };
}
