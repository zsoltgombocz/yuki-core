import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fchownSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeSync,
  openSync,
  writeFileSync,
  chmodSync,
  chownSync,
  copyFileSync,
  mkdtempSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { isIP } from 'node:net';
import { err, ok, type Clock, type Config, type Result } from '@yuki/kernel';
import { CONTRACT_VERSION } from '@yuki/observability';
import { parseDocument } from 'yaml';
import { z } from 'zod';
import type { ReleaseError, WebPin } from './web-release.js';

/** Where the web platform lives on the host; tests point them at a temp dir. */
export type WebPaths = {
  /** `/var/lib/yuki-web`: the web uid's data dir (0700). */
  dataDir: string;
  /** `/opt/yuki-web`: installed releases and the `current` symlink. */
  optDir: string;
  /** `/etc/yuki/web.env`: root 0600, loaded by yuki-web.service. */
  webEnv: string;
  /** `/etc/yuki/env`: the daemon's secrets (the API token). */
  yukiEnv: string;
  /** `/etc/yuki/config.yaml`. */
  configFile: string;
  /** Root-owned admin request results and persona history (0755; yuki-web reads them). */
  adminDir: string;
  /** The unit files shipped with yuki-core, and where they are installed. */
  unitSrcDir: string;
  unitDstDir: string;
  /** The egress rules template shipped with yuki-core, and where they are installed. */
  nftSrc: string;
  nftDst: string;
};

/** The production paths. */
export const WEB_PATHS: WebPaths = {
  dataDir: '/var/lib/yuki-web',
  optDir: '/opt/yuki-web',
  webEnv: '/etc/yuki/web.env',
  yukiEnv: '/etc/yuki/env',
  configFile: '/etc/yuki/config.yaml',
  adminDir: '/var/lib/yuki-admin',
  unitSrcDir: '/opt/yuki-core/deploy/systemd',
  unitDstDir: '/etc/systemd/system',
  nftSrc: '/opt/yuki-core/deploy/nftables/yuki-egress.nft',
  nftDst: '/etc/nftables.d/yuki-egress.nft',
};

/** Unit files `web enable` installs: the web server and the root admin request processor. */
export const WEB_UNITS = [
  'yuki-web.service',
  'yuki-admin.service',
  'yuki-admin.path',
  'yuki-admin.timer',
] as const;

/** The web uid. */
export const WEB_USER = 'yuki-web';
/** How long a setup link works. */
const SETUP_TTL_MS = 30 * 60_000;

/** The host as yuki-web sees it (injected for tests). */
export type WebSystem = {
  /** uid and gid of a user, undefined when it does not exist. */
  idsOf(user: string): { uid: number; gid: number } | undefined;
  /** Run a command as root; returns its exit code and output. */
  run(cmd: string, args: readonly string[]): { code: number; stdout: string; stderr: string };
  /** chown (a no-op in tests). */
  chown(path: string, uid: number, gid: number): void;
};

/** Output of the web commands. */
export type WebOut = { out: (line: string) => void; err: (line: string) => void };

/** A web command failure, with the line to show. */
export type WebError = { code: string; message: string };

const pkgSchema = z.object({
  name: z.literal('yuki-web'),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  yukiContract: z.string().regex(/^\^\d+\.\d+\.\d+$/),
});

/**
 * Whether a caret range (`^2.3.0`) accepts a contract version: the same major
 * version and not lower.
 */
export function contractAccepts(range: string, version: string): boolean {
  const r = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(range);
  const v = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!r || !v) return false;
  const [rm, rn, rp] = [Number(r[1]), Number(r[2]), Number(r[3])];
  const [vm, vn, vp] = [Number(v[1]), Number(v[2]), Number(v[3])];
  if (vm !== rm) return false;
  return vn > rn || (vn === rn && vp >= rp);
}

/** `host` as it goes into a URL (IPv6 in brackets). */
const urlHost = (host: string): string => (isIP(host) === 6 ? `[${host}]` : host);

/**
 * Write a one-time setup token and return the link to print.
 * Root writes only a file in the web uid's data dir: the token's SHA-256,
 * its expiry and purpose, owned by the web uid, 0600. The file is created
 * under a fresh random name (`wx`, so a planted symlink fails) and renamed
 * into place. Root never opens yuki-web's databases.
 */
export function writeSetupToken(
  config: Config,
  purpose: 'setup' | 'reset',
  deps: { paths: WebPaths; sys: WebSystem; clock: Clock },
): Result<string, WebError> {
  const ids = deps.sys.idsOf(WEB_USER);
  if (!ids)
    return err({
      code: 'not_installed',
      message: 'yuki-web is not installed: sudo yukictl web enable',
    });
  const dir = deps.paths.dataDir;
  let st;
  try {
    st = lstatSync(dir);
  } catch {
    return err({ code: 'not_installed', message: `${dir} is missing: sudo yukictl web enable` });
  }
  if (!st.isDirectory() || st.isSymbolicLink() || (st.uid !== ids.uid && process.getuid?.() === 0))
    return err({ code: 'unsafe', message: `${dir} is not a directory owned by ${WEB_USER}` });
  const token = randomBytes(32).toString('base64url');
  const body = JSON.stringify({
    sha256: createHash('sha256').update(token, 'utf8').digest('hex'),
    expiresAt: new Date(deps.clock.nowMs() + SETUP_TTL_MS).toISOString(),
    purpose,
  });
  const temp = join(dir, `.setup-token.${randomBytes(8).toString('hex')}`);
  const fd = openSync(temp, 'wx', 0o600);
  try {
    writeSync(fd, body);
    if (process.getuid?.() === 0) fchownSync(fd, ids.uid, ids.gid);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, join(dir, 'setup-token'));
  return ok(`http://${urlHost(config.web.bind)}:${String(config.web.port)}/setup#${token}`);
}

/** Read `NAME=value` from an env file; undefined when absent or empty. */
function envValue(text: string, name: string): string | undefined {
  for (const line of text.split('\n')) {
    const m = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (m?.[1] === name) {
      const v = (m[2] ?? '').trim().replace(/^(['"])(.*)\1$/, '$2');
      return v === '' ? undefined : v;
    }
  }
  return undefined;
}

/** Write a root-owned file atomically with a mode. */
function writeRootFile(path: string, text: string, mode: number): void {
  const temp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(temp, text, { mode, flag: 'wx' });
  chmodSync(temp, mode);
  renameSync(temp, path);
}

/** Set `web.enabled` in the config file, keeping comments and the file's owner and mode. */
export function setWebEnabled(configFile: string, enabled: boolean): void {
  const doc = parseDocument(readFileSync(configFile, 'utf8'));
  doc.setIn(['web', 'enabled'], enabled);
  const st = lstatSync(configFile);
  const temp = `${configFile}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(temp, doc.toString(), { mode: st.mode & 0o777, flag: 'wx' });
  if (process.getuid?.() === 0) chownSync(temp, st.uid, st.gid);
  renameSync(temp, configFile);
}

/** The egress rules with the admin ports of this config. */
export function renderEgress(template: string, config: Config): string {
  const ports = `${String(config.observability.api.port)}, ${String(config.web.port)}`;
  return template.replace(/\{ [0-9, ]* \} # admin-ports/, `{ ${ports} } # admin-ports`);
}

/** Where `web enable` gets the release: a tarball given offline, or the pinned release. */
export type WebSource =
  | { from: string }
  | {
      pin: WebPin;
      /** Download the pinned release into a root-only dir; returns the tarball path. */
      download: (dir: string) => Promise<Result<string, ReleaseError>>;
    };

/**
 * `yukictl web enable [--from <tarball>]` (root): the web uid and
 * data dir, the release (the version pinned in this core's package.json,
 * downloaded and checksum-verified, unless it is installed already; or an
 * offline tarball, checked against a `.sha256` next to it), the contract
 * range checked against this core, the API token, `/etc/yuki/web.env`,
 * `web.enabled: true`, the egress rules with the admin ports, the admin dir,
 * the units (web server and admin request processor), and a restart of the
 * daemon so the API is on. Idempotent; `yukictl update` runs it to keep the
 * pair in step.
 */
export async function webEnable(
  config: Config,
  source: WebSource,
  deps: { paths: WebPaths; sys: WebSystem; clock: Clock } & WebOut,
): Promise<Result<{ version: string; installed: boolean }, WebError>> {
  const p = deps.paths;
  const sys = deps.sys;
  const must = (cmd: string, args: readonly string[]): Result<string, WebError> => {
    const r = sys.run(cmd, args);
    return r.code === 0
      ? ok(r.stdout)
      : err({
          code: 'command_failed',
          message: `${cmd} ${args.join(' ')}: ${r.stderr.trim().slice(0, 300)}`,
        });
  };

  // 1. The release: the pinned version (already installed, or downloaded), or --from.
  let from: string | undefined;
  let tempDir: string | undefined;
  let pinnedInstalled: string | undefined;
  if ('from' in source) {
    from = source.from;
    if (!from.endsWith('.tar.gz') || !existsSync(from))
      return err({
        code: 'usage',
        message:
          'usage: sudo yukictl web enable [--from <yuki-web-vX.Y.Z-linux-x64.tar.gz>] (without --from: the pinned release is downloaded)',
      });
    if (existsSync(`${from}.sha256`)) {
      const want = readFileSync(`${from}.sha256`, 'utf8').trim().split(/\s+/)[0] ?? '';
      const got = createHash('sha256').update(readFileSync(from)).digest('hex');
      if (want !== got)
        return err({ code: 'checksum', message: `${from}: checksum does not match` });
      deps.out(`checksum ok (${from}.sha256)`);
    } else deps.out(`no ${from}.sha256 next to it: checksum not verified`);
  } else {
    const v = source.pin.version;
    if (existsSync(join(p.optDir, v, 'server', 'dist', 'main.js'))) {
      pinnedInstalled = v;
      deps.out(`yuki-web ${v} (pinned) is installed`);
    } else {
      tempDir = mkdtempSync(join(tmpdir(), 'yuki-web-release-'));
      deps.out(`downloading yuki-web ${v} from ${source.pin.repo}`);
      const got = await source.download(tempDir);
      if (!got.ok) {
        rmSync(tempDir, { recursive: true, force: true });
        return err({ code: got.error.code, message: got.error.message });
      }
      from = got.value;
      deps.out(`checksum ok (${source.pin.repo} v${v})`);
    }
  }

  try {
    // 2. The web uid and its data dir.
    if (!sys.idsOf(WEB_USER)) {
      const r = must('useradd', [
        '--system',
        '--user-group',
        '--no-create-home',
        '--home-dir',
        p.dataDir,
        '--shell',
        '/usr/sbin/nologin',
        WEB_USER,
      ]);
      if (!r.ok) return r;
      deps.out(`created user ${WEB_USER}`);
    }
    const ids = sys.idsOf(WEB_USER);
    if (!ids) return err({ code: 'no_user', message: `${WEB_USER} could not be created` });
    mkdirSync(p.dataDir, { recursive: true, mode: 0o700 });
    chmodSync(p.dataDir, 0o700);
    sys.chown(p.dataDir, ids.uid, ids.gid);

    // 3. The release, extracted root-owned under /opt/yuki-web/<version>.
    let version: string;
    if (pinnedInstalled !== undefined) {
      const pkg = pkgSchema.safeParse(
        JSON.parse(readFileSync(join(p.optDir, pinnedInstalled, 'package.json'), 'utf8')),
      );
      if (!pkg.success || !contractAccepts(pkg.data.yukiContract, CONTRACT_VERSION))
        return err({
          code: 'contract',
          message: `the installed yuki-web ${pinnedInstalled} does not support contract ${CONTRACT_VERSION}`,
        });
      version = pinnedInstalled;
    } else {
      const installed = installRelease(from ?? '', p, must);
      if (!installed.ok) return installed;
      version = installed.value;
    }
    const link = join(p.optDir, 'current');
    const tempLink = `${link}.${randomBytes(6).toString('hex')}`;
    symlinkSync(version, tempLink);
    renameSync(tempLink, link);
    deps.out(`yuki-web ${version} is current (${join(p.optDir, version)})`);
    return finishEnable(config, version, pinnedInstalled === undefined, deps, must);
  } finally {
    if (tempDir !== undefined) rmSync(tempDir, { recursive: true, force: true });
  }
}

/** Extract a release tarball root-owned under `<optDir>/<version>` after its package and contract check. */
function installRelease(
  from: string,
  p: WebPaths,
  must: (cmd: string, args: readonly string[]) => Result<string, WebError>,
): Result<string, WebError> {
  mkdirSync(p.optDir, { recursive: true, mode: 0o755 });
  const staging = join(p.optDir, `.staging-${randomBytes(6).toString('hex')}`);
  mkdirSync(staging, { mode: 0o755 });
  const untar = must('tar', ['-xzf', from, '-C', staging, '--no-same-owner']);
  if (!untar.ok) {
    rmSync(staging, { recursive: true, force: true });
    return untar;
  }
  const tops = readdirSync(staging);
  const top = tops.length === 1 && tops[0] !== undefined ? join(staging, tops[0]) : undefined;
  const pkg = top
    ? pkgSchema.safeParse(JSON.parse(readFileSync(join(top, 'package.json'), 'utf8')))
    : undefined;
  if (!top || !pkg?.success || !existsSync(join(top, 'server', 'dist', 'main.js'))) {
    rmSync(staging, { recursive: true, force: true });
    return err({ code: 'bad_release', message: `${from} is not a yuki-web release` });
  }
  if (!contractAccepts(pkg.data.yukiContract, CONTRACT_VERSION)) {
    rmSync(staging, { recursive: true, force: true });
    return err({
      code: 'contract',
      message: `yuki-web ${pkg.data.version} supports contract ${pkg.data.yukiContract}, this yuki-core has ${CONTRACT_VERSION}: use a matching yuki-web release`,
    });
  }
  const version = pkg.data.version;
  const target = join(p.optDir, version);
  rmSync(target, { recursive: true, force: true });
  renameSync(top, target);
  rmSync(staging, { recursive: true, force: true });
  const owned = must('chown', ['-R', 'root:root', target]);
  if (!owned.ok) return owned;
  const modes = must('chmod', ['-R', 'u+rwX,go+rX,go-w', target]);
  if (!modes.ok) return modes;
  return ok(version);
}

/** Steps 4–6 of {@link webEnable}: token, env files, config, egress, admin dir, units. */
function finishEnable(
  config: Config,
  version: string,
  installed: boolean,
  deps: { paths: WebPaths; sys: WebSystem; clock: Clock } & WebOut,
  must: (cmd: string, args: readonly string[]) => Result<string, WebError>,
): Result<{ version: string; installed: boolean }, WebError> {
  const p = deps.paths;
  // 4. The API token (in /etc/yuki/env) and the web's own env file.
  const tokenEnv = config.observability.api.token_env;
  const yukiEnv = existsSync(p.yukiEnv) ? readFileSync(p.yukiEnv, 'utf8') : '';
  let token = envValue(yukiEnv, tokenEnv);
  if (token === undefined) {
    token = randomBytes(32).toString('hex');
    writeRootFile(p.yukiEnv, `${yukiEnv.replace(/\n?$/, '\n')}${tokenEnv}=${token}\n`, 0o600);
    deps.out(`added ${tokenEnv} to ${p.yukiEnv}`);
  }
  const api = config.observability.api;
  writeRootFile(
    p.webEnv,
    [
      '# Written by `yukictl web enable`; run it again after changing web.* or the API settings.',
      `YUKI_API_URL=http://${urlHost(api.host)}:${String(api.port)}`,
      `YUKI_API_TOKEN=${token}`,
      `YUKI_WEB_BIND=${config.web.bind}`,
      `YUKI_WEB_PORT=${String(config.web.port)}`,
      `YUKI_WEB_DATA=${p.dataDir}`,
      `YUKI_ADMIN_DIR=${p.adminDir}`,
      '',
    ].join('\n'),
    0o600,
  );

  // 5. web.enabled, the egress rules with the admin ports, the unit.
  setWebEnabled(p.configFile, true);
  if (existsSync(p.nftSrc)) {
    mkdirSync(dirname(p.nftDst), { recursive: true });
    writeRootFile(p.nftDst, renderEgress(readFileSync(p.nftSrc, 'utf8'), config), 0o644);
    const nft = must('nft', ['-f', p.nftDst]);
    if (!nft.ok) return nft;
  }
  // 6. The admin dir (results and persona history: root-owned, readable by yuki-web).
  for (const d of [p.adminDir, join(p.adminDir, 'results'), join(p.adminDir, 'persona-history')]) {
    mkdirSync(d, { recursive: true, mode: 0o755 });
    chmodSync(d, 0o755);
  }
  for (const unit of WEB_UNITS) {
    const dst = join(p.unitDstDir, unit);
    copyFileSync(join(p.unitSrcDir, unit), dst);
    chmodSync(dst, 0o644);
  }
  for (const [cmd, args] of [
    ['systemctl', ['daemon-reload']],
    ['systemctl', ['restart', 'yuki-core']],
    ['systemctl', ['enable', '--now', 'yuki-web']],
    ['systemctl', ['restart', 'yuki-web']],
    ['systemctl', ['enable', '--now', 'yuki-admin.path', 'yuki-admin.timer']],
  ] as const) {
    const r = must(cmd, args);
    if (!r.ok) return r;
  }
  deps.out(`yuki-web ${version} runs on ${urlHost(config.web.bind)}:${String(config.web.port)}`);
  deps.out(
    'Next (first time): sudo yukictl web setup (a one-time link for your password and TOTP).',
  );
  return ok({ version, installed });
}

/** `yukictl web disable` (root): stop and disable the unit, `web.enabled: false`; data kept. */
export function webDisable(
  deps: { paths: WebPaths; sys: WebSystem } & WebOut,
): Result<void, WebError> {
  const r = deps.sys.run('systemctl', [
    'disable',
    '--now',
    'yuki-web',
    'yuki-admin.path',
    'yuki-admin.timer',
  ]);
  if (r.code !== 0) deps.err(`systemctl disable yuki-web: ${r.stderr.trim().slice(0, 200)}`);
  setWebEnabled(deps.paths.configFile, false);
  const restart = deps.sys.run('systemctl', ['restart', 'yuki-core']);
  if (restart.code !== 0)
    return err({ code: 'command_failed', message: 'systemctl restart yuki-core failed' });
  deps.out(`yuki-web stopped; its data stays in ${deps.paths.dataDir}`);
  return ok();
}

/** The real host: `id`, `spawnSync`, `chown`. */
export function realWebSystem(
  spawn: (cmd: string, args: readonly string[]) => { code: number; stdout: string; stderr: string },
): WebSystem {
  return {
    idsOf(user) {
      const u = spawn('id', ['-u', user]);
      const g = spawn('id', ['-g', user]);
      if (u.code !== 0 || g.code !== 0) return undefined;
      return { uid: Number(u.stdout.trim()), gid: Number(g.stdout.trim()) };
    },
    run: spawn,
    chown: (path, uid, gid) => {
      chownSync(path, uid, gid);
    },
  };
}
