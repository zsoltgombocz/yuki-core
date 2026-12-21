/** Process entry point of the Yuki-core daemon. */
import { resolve } from 'node:path';
import { createLogTee, createLogger, createSystemClock, loadConfig, toError } from '@yuki/kernel';
import { createDaemon } from './daemon.js';

function argValue(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const file = resolve(argValue('--config') ?? '/etc/yuki/config.yaml');
  const loaded = loadConfig(file, { env: process.env, requireSecrets: true });
  if (!loaded.ok) {
    console.error(`config error in ${file}:\n${JSON.stringify(loaded.error, null, 2)}`);
    process.exit(2);
  }
  const { config, secrets } = loaded.value;
  // stdout for journald, plus the queryable log store.
  const logTee = createLogTee();
  const logger = createLogger({
    level: config.log.level,
    base: { app: 'yuki-core' },
    destination: logTee,
  });
  for (const d of loaded.value.deprecations)
    logger.warn({ file }, `old config key accepted: ${d}; rename it in the file`);
  const clock = createSystemClock();
  const daemon = createDaemon({
    config,
    configFile: file,
    env: process.env,
    secrets,
    logger,
    clock,
    logTee,
  });
  // Keep the process alive even when no front holds a connection open (e.g. Discord disabled).
  // Clock timers are unref'd by design, so this one referenced timer lives here at the process boundary.
  // eslint-disable-next-line no-restricted-globals -- process keep-alive, not scheduling
  const keepAlive = setInterval(() => undefined, 3_600_000);
  let stopping = false;
  const shutdown = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    clearInterval(keepAlive);
    logger.info({ signal }, 'shutting down');
    daemon.stop().then(
      () => process.exit(0),
      (e: unknown) => {
        logger.error({ err: toError(e) }, 'shutdown failed');
        process.exit(1);
      },
    );
  };
  process.on('SIGINT', () => {
    shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    shutdown('SIGTERM');
  });
  await daemon.start();
}

main().catch((e: unknown) => {
  console.error('Yuki-core failed to start:', toError(e).message);
  process.exit(1);
});
