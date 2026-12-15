/**
 * Process entry point of `yuki-shd`, run by systemd as the OS
 * user `yuki-sh`. It cannot read the Yuki config, so its settings come from
 * the command line: `--socket <path> --workspace <dir> --timezone <tz>
 * --max-output-bytes <n> --max-timeout-ms <n> --cpu-seconds <n> --memory-mb <n>`.
 */
import { homedir, userInfo } from 'node:os';
import { parseArgs } from 'node:util';
import { createLogger, createSystemClock, toError } from '@yuki/kernel';
import { createRunner } from './runner.js';
import { serveShell } from './server.js';

const { values } = parseArgs({
  options: {
    socket: { type: 'string', default: '/run/yuki-shd/shd.sock' },
    workspace: { type: 'string', default: '/srv/yuki-workspace' },
    timezone: { type: 'string', default: 'Europe/Budapest' },
    'max-output-bytes': { type: 'string', default: '200000' },
    'max-timeout-ms': { type: 'string', default: '120000' },
    'cpu-seconds': { type: 'string', default: '120' },
    'memory-mb': { type: 'string', default: '1024' },
  },
});
const num = (s: string, name: string): number => {
  const n = Number(s);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`--${name} must be a positive integer`);
  return n;
};
const logger = createLogger({ level: 'info' }).child({ module: 'shd' });
try {
  const runner = createRunner({
    workspaceDir: values.workspace,
    homeDir: homedir(),
    user: userInfo().username,
    timezone: values.timezone,
    limits: {
      maxOutputBytes: num(values['max-output-bytes'], 'max-output-bytes'),
      maxTimeoutMs: num(values['max-timeout-ms'], 'max-timeout-ms'),
      cpuSeconds: num(values['cpu-seconds'], 'cpu-seconds'),
      memoryMb: num(values['memory-mb'], 'memory-mb'),
    },
    clock: createSystemClock(),
    logger,
  });
  const server = await serveShell({ runner, socketPath: values.socket, logger });
  logger.info({ socket: values.socket, workspace: values.workspace }, 'yuki-shd listening');
  const stop = (): void => {
    server.close(() => process.exit(0));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
} catch (e) {
  logger.fatal({ err: toError(e) }, 'yuki-shd failed to start');
  process.exit(1);
}
