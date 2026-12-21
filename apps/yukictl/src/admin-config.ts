import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  containsSecret,
  formatConfigPath,
  parseConfigYaml,
  readOnlyChanges,
  changedPaths,
  valueAt,
} from '@yuki/kernel';
import {
  configApplyParamsSchema,
  configHistorySchema,
  configRollbackParamsSchema,
  PERSONA_HISTORY_ID,
  type AdminResult,
  type ConfigHistory,
} from '@yuki/observability';
import { parse as parseYaml, parseDocument } from 'yaml';
import { editYaml } from './yaml-edit.js';

type Outcome = Omit<AdminResult, 'id' | 'action' | 'processedAt'>;

/** What the processor needs to edit the config file (injected for tests). */
export type ConfigSystem = {
  /** The live config file (`/etc/yuki/config.yaml`). */
  file: string;
  /** Give an installed file its owner (root:yuki on a server; a no-op locally). */
  ownConfig(path: string): void;
  /** Give a saved history file to the web's group (root:yuki-web on a server). */
  ownForWeb(path: string): void;
  /** Restart the daemon; returns whether the restart command succeeded. */
  restart(): boolean;
  /**
   * Wait until the daemon is up again on the new file (active, and its API
   * port answers); undefined when it is, else why not. At most about 60 s.
   */
  healthy(): Promise<string | undefined>;
};

/** Saved config versions kept. */
const HISTORY_KEEP = 50;
/** Changed paths listed in a result. */
const PATHS_SHOWN = 100;

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

const refused = (
  code: AdminResult['code'],
  message: string,
  extra: Partial<Outcome> = {},
): Outcome => ({
  status: 'refused',
  code,
  message,
  ...extra,
});

function writeAtomic(path: string, text: string, mode: number, own?: (p: string) => void): void {
  const temp = join(dirname(path), `.${randomBytes(6).toString('hex')}.tmp`);
  writeFileSync(temp, text, { mode, flag: 'wx' });
  chmodSync(temp, mode);
  own?.(temp);
  renameSync(temp, path);
}

/** `20261215T143005Z-1a2b3c` */
function historyIdAt(nowMs: number): string {
  const stamp = new Date(nowMs)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
  return `${stamp}-${randomBytes(3).toString('hex')}`;
}

/** The saved config versions (missing or invalid → none). */
export function readConfigHistory(adminDir: string): ConfigHistory {
  try {
    const r = configHistorySchema.safeParse(
      JSON.parse(readFileSync(join(adminDir, 'config-history', 'index.json'), 'utf8')),
    );
    return r.success ? r.data : { versions: [] };
  } catch {
    return { versions: [] };
  }
}

/** Save the live file as a version (the web's group may read it), keep the last 50. */
function saveVersion(
  adminDir: string,
  text: string,
  meta: { requestId: string; action: string; nowMs: number; paths: string[]; note?: string },
  sys: ConfigSystem,
): string {
  const root = join(adminDir, 'config-history');
  mkdirSync(root, { recursive: true, mode: 0o755 });
  const id = historyIdAt(meta.nowMs);
  const dir = join(root, id);
  mkdirSync(dir, { mode: 0o750 });
  sys.ownForWeb(dir);
  writeAtomic(join(dir, 'config.yaml'), text, 0o640, (p) => {
    sys.ownForWeb(p);
  });
  const versions = [
    {
      id,
      createdAt: new Date(meta.nowMs).toISOString(),
      requestId: meta.requestId,
      action: meta.action,
      sha256: sha256(text),
      paths: meta.paths.slice(0, PATHS_SHOWN),
      ...(meta.note !== undefined && meta.note !== '' ? { note: meta.note } : {}),
    },
    ...readConfigHistory(adminDir).versions,
  ];
  for (const old of versions.slice(HISTORY_KEEP))
    rmSync(join(root, old.id), { recursive: true, force: true });
  writeAtomic(
    join(root, 'index.json'),
    `${JSON.stringify({ versions: versions.slice(0, HISTORY_KEEP) }, null, 2)}\n`,
    0o644,
  );
  return id;
}

/** A saved version's file, or undefined. */
function readVersion(adminDir: string, id: string): string | undefined {
  if (!PERSONA_HISTORY_ID.test(id)) return undefined;
  try {
    return readFileSync(join(adminDir, 'config-history', id, 'config.yaml'), 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * A `config_apply` or `config_rollback` request: the new file is built
 * (changes go into the YAML document, so comments and key order stay),
 * checked like the daemon loads it, refused when it is stale, holds a
 * secret-looking value or touches a key the web may not change, then the live
 * file is saved as a version, the new one installed atomically and the daemon
 * restarted. When the daemon does not come back, the saved file goes back and
 * the result says `rolled_back`.
 */
export async function configRequest(
  action: 'config_apply' | 'config_rollback',
  params: unknown,
  ctx: { adminDir: string; nowMs: number; id: string; sys: ConfigSystem },
): Promise<Outcome> {
  const { sys } = ctx;
  let live: string;
  try {
    live = readFileSync(sys.file, 'utf8');
  } catch {
    return { status: 'failed', code: 'install_failed', message: 'cannot read the config file' };
  }

  let next: string;
  let note: string | undefined;
  if (action === 'config_apply') {
    const p = configApplyParamsSchema.safeParse(params);
    if (!p.success) return refused('invalid_request', 'params do not match config_apply');
    if (sha256(live) !== p.data.base)
      return refused('stale', 'the config file changed since this edit was started');
    note = p.data.note;
    if (p.data.yaml !== undefined) next = p.data.yaml;
    else {
      if (parseDocument(live).errors.length > 0)
        return refused('invalid_config', 'the live config file is not valid YAML');
      // Only the touched values change in the text: comments, order and layout stay.
      next = editYaml(live, p.data.changes ?? []);
    }
  } else {
    const p = configRollbackParamsSchema.safeParse(params);
    if (!p.success) return refused('invalid_request', 'params do not match config_rollback');
    if (sha256(live) !== p.data.base)
      return refused('stale', 'the config file changed since this rollback was chosen');
    const version = readVersion(ctx.adminDir, p.data.historyId);
    if (version === undefined) return refused('unknown_history', 'no such saved config');
    next = version;
  }
  if (next === live) return refused('invalid_request', 'nothing would change');

  let before: unknown;
  let after: unknown;
  try {
    before = parseYaml(live);
    after = parseYaml(next);
  } catch {
    return refused('invalid_config', 'the new file is not valid YAML');
  }
  const paths = changedPaths(before, after);
  const shown = paths.map(formatConfigPath).slice(0, PATHS_SHOWN);

  // Checked like the daemon loads it (the secrets themselves are not needed here).
  const loaded = parseConfigYaml(next, { env: {}, requireSecrets: false });
  if (!loaded.ok)
    return refused('invalid_config', 'the config would not load', {
      problems: (loaded.error.issues.length > 0
        ? loaded.error.issues.map((i) => (i.path === '' ? i.message : `${i.path}: ${i.message}`))
        : [loaded.error.message]
      )
        .slice(0, 50)
        .map((x) => x.slice(0, 300)),
      paths: shown,
    });
  const locked = readOnlyChanges(before, after);
  if (locked.length > 0)
    return refused('read_only_key', 'these keys change only on the server', {
      problems: locked.map(formatConfigPath).slice(0, 50),
      paths: shown,
    });
  const secret = paths.filter((p) => {
    const v = valueAt(after, p);
    return v !== undefined && containsSecret(typeof v === 'string' ? v : JSON.stringify(v));
  });
  if (secret.length > 0)
    return refused('secret_value', 'a value looks like a secret: keep secrets in /etc/yuki/env', {
      problems: secret.map(formatConfigPath).slice(0, 50),
      paths: shown,
    });

  let historyId: string;
  try {
    historyId = saveVersion(
      ctx.adminDir,
      live,
      { requestId: ctx.id, action, nowMs: ctx.nowMs, paths: shown, ...(note ? { note } : {}) },
      sys,
    );
  } catch {
    return { status: 'failed', code: 'install_failed', message: 'cannot save the current config' };
  }
  const install = (text: string): void => {
    writeAtomic(sys.file, text, 0o640, (p) => {
      sys.ownConfig(p);
    });
  };
  try {
    install(next);
  } catch {
    return {
      status: 'failed',
      code: 'install_failed',
      message: `installing failed; the previous file is saved as ${historyId}`,
      historyId,
    };
  }
  const restarted = sys.restart();
  const problem = restarted ? await sys.healthy() : 'the daemon could not be restarted';
  if (problem === undefined)
    return {
      status: 'applied',
      code: 'ok',
      message: `${String(paths.length)} key(s) changed; the daemon restarted`,
      historyId,
      paths: shown,
      restarted: true,
      ...(loaded.value.deprecations.length > 0 ? { deprecations: loaded.value.deprecations } : {}),
    };

  // It did not come back on the new file: the saved one goes back.
  try {
    install(live);
  } catch {
    return {
      status: 'failed',
      code: 'install_failed',
      message: `${problem}; putting the previous file back failed too: it is saved as ${historyId}`,
      historyId,
      paths: shown,
    };
  }
  const again = sys.restart() ? await sys.healthy() : 'the daemon could not be restarted';
  return {
    status: 'failed',
    code: 'rolled_back',
    message: `${problem}; the previous config is back${again === undefined ? '' : ` (but ${again})`}`,
    historyId,
    paths: shown,
    restarted: true,
    rolledBack: true,
  };
}
