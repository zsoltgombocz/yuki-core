import { spawn } from 'node:child_process';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ShellRequest, ShellResponse } from '@yuki/agent';
import type { Clock, Logger } from '@yuki/kernel';

/** Limits of the runner. */
export type RunnerLimits = {
  /** stdout + stderr kept per command; more kills the process group. */
  maxOutputBytes: number;
  /** Upper bound of a command's timeout. */
  maxTimeoutMs: number;
  /** CPU seconds per command (`ulimit -t`). */
  cpuSeconds: number;
  /** Virtual memory per process in MiB (`ulimit -v`; ignored where unsupported). */
  memoryMb: number;
};

/** Dependencies of {@link createRunner}. */
export type RunnerDeps = {
  workspaceDir: string;
  /** Home of the runner user (`HOME`; user-level installs live here). */
  homeDir: string;
  /** Login name of the runner user (`USER`). */
  user: string;
  timezone: string;
  limits: RunnerLimits;
  clock: Clock;
  logger: Logger;
};

/** Runs commands for Yuki inside the workspace. */
export interface Runner {
  run(req: ShellRequest): Promise<ShellResponse>;
}

/** The only variables a command sees. */
export const ALLOWED_ENV = ['PATH', 'HOME', 'LANG', 'TZ', 'USER'] as const;

/** Files scanned before and after a command to find changes outside `notes/`. */
const MAX_SCAN_FILES = 5_000;
const MAX_CHANGED = 50;

type Snapshot = Map<string, string>;

/** mtime+size of workspace files outside `notes/` (bounded). */
function snapshot(root: string): Snapshot {
  const out: Snapshot = new Map();
  const walk = (dir: string): void => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const n of names) {
      if (out.size >= MAX_SCAN_FILES) return;
      const p = join(dir, n);
      const rel = relative(root, p);
      if (rel === 'notes' || rel.startsWith(`notes${sep}`)) continue;
      let st;
      try {
        st = lstatSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(p);
      else out.set(rel, `${String(st.mtimeMs)}:${String(st.size)}`);
    }
  };
  walk(root);
  return out;
}

function diff(before: Snapshot, after: Snapshot): string[] {
  const changed: string[] = [];
  for (const [k, v] of after) if (before.get(k) !== v) changed.push(k);
  for (const k of before.keys()) if (!after.has(k)) changed.push(k);
  return changed.sort().slice(0, MAX_CHANGED);
}

/**
 * The shell runner. Each command runs with `bash` in a fresh
 * process group with an explicit minimal environment (only {@link
 * ALLOWED_ENV}), its `cwd` confined to the workspace, CPU and memory
 * `ulimit`s, an output cap and a timeout; both kill the whole group and
 * report `truncated`. Profile files are not read (`--noprofile --norc`), so
 * nothing can add variables; user-level bin directories are on `PATH`
 * instead. Every command and its exit code is logged.
 */
export function createRunner(deps: RunnerDeps): Runner {
  const root = realpathSync(deps.workspaceDir);
  const env: Record<(typeof ALLOWED_ENV)[number], string> = {
    PATH: [
      join(deps.homeDir, '.local', 'bin'),
      join(deps.homeDir, '.npm-global', 'bin'),
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
    ].join(':'),
    HOME: deps.homeDir,
    LANG: 'C.UTF-8',
    TZ: deps.timezone,
    USER: deps.user,
  };

  /** The resolved cwd inside the workspace, or undefined when outside. */
  const confine = (cwd: string | undefined): string | undefined => {
    if (cwd !== undefined && isAbsolute(cwd)) return undefined;
    const target = resolve(root, cwd ?? '.');
    let real: string;
    try {
      real = realpathSync(target);
    } catch {
      return undefined;
    }
    return real === root || real.startsWith(root + sep) ? real : undefined;
  };

  return {
    run(req) {
      const started = deps.clock.nowMs();
      const refuse = (code: 'cwd_outside_workspace' | 'spawn_failed', message: string) => ({
        id: req.id,
        exit_code: -1,
        stdout: '',
        stderr: '',
        truncated: false,
        timed_out: false,
        duration_ms: deps.clock.nowMs() - started,
        changed: [],
        error: { code, message },
      });
      const cwd = confine(req.cwd);
      if (cwd === undefined) {
        deps.logger.warn({ id: req.id, cwd: req.cwd }, 'cwd outside the workspace refused');
        return Promise.resolve(
          refuse('cwd_outside_workspace', 'cwd must be a directory inside the workspace'),
        );
      }
      const timeoutMs = Math.min(req.timeout_ms, deps.limits.maxTimeoutMs);
      const before = snapshot(root);
      const prelude = `ulimit -S -t ${String(deps.limits.cpuSeconds)} 2>/dev/null; ulimit -S -v ${String(deps.limits.memoryMb * 1024)} 2>/dev/null;`;
      return new Promise((done) => {
        let child;
        try {
          child = spawn(
            '/bin/bash',
            ['--noprofile', '--norc', '-c', `${prelude}\n${req.command}`],
            {
              cwd,
              env,
              detached: true,
              stdio: ['pipe', 'pipe', 'pipe'],
            },
          );
        } catch (e) {
          done(refuse('spawn_failed', e instanceof Error ? e.message : String(e)));
          return;
        }
        const out: Buffer[] = [];
        const errOut: Buffer[] = [];
        let bytes = 0;
        let truncated = false;
        let timedOut = false;
        let finished = false;
        const killGroup = (): void => {
          if (child.pid === undefined) return;
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {
            // already gone
          }
        };
        const take = (target: Buffer[]) => (chunk: Buffer) => {
          if (truncated) return;
          const room = deps.limits.maxOutputBytes - bytes;
          if (chunk.length > room) {
            target.push(chunk.subarray(0, Math.max(0, room)));
            bytes = deps.limits.maxOutputBytes;
            truncated = true;
            killGroup();
            return;
          }
          target.push(chunk);
          bytes += chunk.length;
        };
        child.stdout.on('data', take(out));
        child.stderr.on('data', take(errOut));
        child.stdin.on('error', () => undefined);
        if (req.stdin !== undefined) child.stdin.end(req.stdin);
        else child.stdin.end();
        const timer = deps.clock.setTimeout(() => {
          timedOut = true;
          truncated = true;
          killGroup();
        }, timeoutMs);
        const finish = (code: number | null): void => {
          if (finished) return;
          finished = true;
          deps.clock.clearTimeout(timer);
          // Anything the command left running in its group goes too.
          killGroup();
          const changed = diff(before, snapshot(root));
          const res: ShellResponse = {
            id: req.id,
            exit_code: timedOut || code === null ? -1 : code,
            stdout: Buffer.concat(out).toString('utf8'),
            stderr: Buffer.concat(errOut).toString('utf8'),
            truncated,
            timed_out: timedOut,
            duration_ms: deps.clock.nowMs() - started,
            changed,
          };
          deps.logger.info(
            {
              id: req.id,
              command: req.command.slice(0, 500),
              exit_code: res.exit_code,
              truncated,
              timed_out: timedOut,
              duration_ms: res.duration_ms,
              changed: changed.length,
            },
            'shell command',
          );
          done(res);
        };
        child.on('error', (e) => {
          if (finished) return;
          finished = true;
          deps.clock.clearTimeout(timer);
          done(refuse('spawn_failed', e.message));
        });
        // When bash exits, background jobs it left would keep the pipes open: end them.
        child.on('exit', () => {
          killGroup();
        });
        child.on('close', (code) => {
          finish(code);
        });
      });
    },
  };
}
