import { spawnSync } from 'node:child_process';
import { createConnection } from 'node:net';

/** Whether something answers on a TCP port within `timeoutMs`. */
export function tcpAnswers(host: string, port: number, timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const done = (ok: boolean): void => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => {
      done(false);
    });
    socket.once('connect', () => {
      done(true);
    });
    socket.once('error', () => {
      done(false);
    });
  });
}

/**
 * Wait until the daemon is up after a restart: `systemd` reports it active and
 * its API port answers, and it is still active a few seconds later (a config
 * that crashes it right after start is caught). Undefined when it is up, else
 * why not; gives up after about `maxMs`.
 */
export async function waitForDaemon(input: {
  unit: string;
  api: { host: string; port: number } | undefined;
  maxMs?: number;
  sleep: (ms: number) => Promise<void>;
  /** Epoch ms now. */
  nowMs: () => number;
}): Promise<string | undefined> {
  const active = (): boolean =>
    spawnSync('systemctl', ['is-active', '--quiet', input.unit], { timeout: 10_000 }).status === 0;
  const deadline = input.nowMs() + (input.maxMs ?? 60_000);
  while (input.nowMs() < deadline) {
    const up =
      active() && (input.api === undefined || (await tcpAnswers(input.api.host, input.api.port)));
    if (up) {
      await input.sleep(5000);
      if (active()) return undefined;
    }
    await input.sleep(2000);
  }
  return active()
    ? 'the daemon did not answer on its API port within 60 s'
    : 'the daemon did not start within 60 s';
}
