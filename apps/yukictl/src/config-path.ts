import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/** The production config path. */
export const PRODUCTION_CONFIG = '/etc/yuki/config.yaml';
/** The local development config, relative to the working directory. */
export const LOCAL_CONFIG = 'config/local.yaml';

/**
 * Which config yukictl reads: `--config` when given, else `$YUKI_CONFIG`, else
 * the production path when it exists, else `config/local.yaml` when it exists
 * (local development). Falls back to the production path so the error names it.
 */
export function resolveConfigPath(
  flag: string | undefined,
  env: NodeJS.ProcessEnv,
  cwd: string,
  exists: (path: string) => boolean = existsSync,
): string {
  if (flag !== undefined) return resolve(cwd, flag);
  const fromEnv = env.YUKI_CONFIG;
  if (fromEnv !== undefined && fromEnv !== '') return resolve(cwd, fromEnv);
  if (exists(PRODUCTION_CONFIG)) return PRODUCTION_CONFIG;
  const local = resolve(cwd, LOCAL_CONFIG);
  if (exists(local)) return local;
  return PRODUCTION_CONFIG;
}
