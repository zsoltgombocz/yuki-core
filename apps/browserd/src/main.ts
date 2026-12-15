/**
 * Process entry point of `yuki-browserd`, run by systemd as the
 * OS user `yuki-browser`. It cannot read the Yuki config (not in group
 * `yuki`), so its settings come from the command line:
 * `--socket <path> --page-timeout-ms <n> --max-page-bytes <n> --restart-after-pages <n>`.
 */
import { lookup } from 'node:dns/promises';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright-core';
import { createLogger, createSystemClock, toError } from '@yuki/kernel';
import { createBrowserService } from './service.js';
import { serveBrowser } from './server.js';

const { values } = parseArgs({
  options: {
    socket: { type: 'string', default: '/run/yuki-browserd/browserd.sock' },
    'page-timeout-ms': { type: 'string', default: '30000' },
    'max-page-bytes': { type: 'string', default: '10000000' },
    'restart-after-pages': { type: 'string', default: '50' },
  },
});
const num = (s: string, name: string): number => {
  const n = Number(s);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`--${name} must be a positive integer`);
  return n;
};
const logger = createLogger({ level: 'info' }).child({ module: 'browserd' });
const service = createBrowserService({
  // The browser keeps its own sandbox; no stealth or evasion flags.
  launch: () => chromium.launch({ headless: true, args: ['--disable-dev-shm-usage'] }),
  resolve: async (host) =>
    (await lookup(host, { all: true, order: 'verbatim' })).map((a) => a.address),
  limits: {
    pageTimeoutMs: num(values['page-timeout-ms'], 'page-timeout-ms'),
    maxPageBytes: num(values['max-page-bytes'], 'max-page-bytes'),
    restartAfterPages: num(values['restart-after-pages'], 'restart-after-pages'),
  },
  logger,
  clock: createSystemClock(),
});
try {
  const server = await serveBrowser({ service, socketPath: values.socket, logger });
  logger.info({ socket: values.socket }, 'yuki-browserd listening');
  const stop = (): void => {
    server.close();
    void service.close().then(() => process.exit(0));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
} catch (e) {
  logger.fatal({ err: toError(e) }, 'yuki-browserd failed to start');
  process.exit(1);
}
