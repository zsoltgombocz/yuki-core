import { createConnection } from 'node:net';
import { err, ok, type AppError, type Clock, type Result } from '@yuki/kernel';
import { shellResponseSchema, type ShellResponse } from './protocol.js';

/** Why a command could not be run; `unavailable`: the runner could not be reached. */
export type ShellError = AppError<
  'unavailable' | 'timeout' | 'bad_request' | 'cwd_outside_workspace' | 'spawn_failed'
>;

/** Runs commands through `yuki-shd`. */
export interface ShellClient {
  run(
    input: { command: string; cwd?: string; timeoutMs: number; stdin?: string },
    signal: AbortSignal,
  ): Promise<Result<ShellResponse, ShellError>>;
}

/** Largest answer accepted (output is capped by the runner). */
const MAX_ANSWER_BYTES = 5_000_000;

/**
 * Client of the shell runner over its Unix socket: one connection per
 * command, one request line, one answer line. The daemon never runs
 * commands itself; it only talks to `yuki-shd`, which runs as `yuki-sh`.
 */
export function createShellClient(deps: {
  socketPath: string;
  clock: Clock;
  ids: () => string;
}): ShellClient {
  return {
    run(input, signal) {
      const id = deps.ids();
      const req = {
        id,
        command: input.command,
        timeout_ms: input.timeoutMs,
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        ...(input.stdin !== undefined ? { stdin: input.stdin } : {}),
      };
      return new Promise((resolve) => {
        let done = false;
        let buf = '';
        const sock = createConnection(deps.socketPath);
        const finish = (r: Result<ShellResponse, ShellError>): void => {
          if (done) return;
          done = true;
          deps.clock.clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          sock.destroy();
          resolve(r);
        };
        const onAbort = (): void => {
          finish(err({ code: 'timeout', message: 'the command was stopped' }));
        };
        // The runner enforces the timeout; this only covers a hung runner.
        const timer = deps.clock.setTimeout(() => {
          finish(err({ code: 'timeout', message: 'the runner did not answer' }));
        }, input.timeoutMs + 10_000);
        signal.addEventListener('abort', onAbort, { once: true });
        sock.on('error', (e) => {
          finish(err({ code: 'unavailable', message: `shell runner unreachable: ${e.message}` }));
        });
        sock.on('connect', () => {
          sock.write(`${JSON.stringify(req)}\n`);
        });
        sock.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          if (buf.length > MAX_ANSWER_BYTES) {
            finish(err({ code: 'unavailable', message: 'runner answer too large' }));
            return;
          }
          const nl = buf.indexOf('\n');
          if (nl < 0) return;
          let raw: unknown;
          try {
            raw = JSON.parse(buf.slice(0, nl));
          } catch {
            finish(err({ code: 'unavailable', message: 'runner answer is not JSON' }));
            return;
          }
          const r = shellResponseSchema.safeParse(raw);
          if (!r.success || r.data.id !== id) {
            finish(err({ code: 'unavailable', message: 'runner answer has the wrong shape' }));
            return;
          }
          if (r.data.error) {
            finish(err({ code: r.data.error.code, message: r.data.error.message }));
            return;
          }
          finish(ok(r.data));
        });
        sock.on('end', () => {
          finish(err({ code: 'unavailable', message: 'shell runner closed the connection' }));
        });
      });
    },
  };
}
