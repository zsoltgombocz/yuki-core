import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createFakeClock, loadConfig, unwrap, type Config } from '@yuki/kernel';
import { describe, expect, it } from 'vitest';
import {
  contractAccepts,
  renderEgress,
  setWebEnabled,
  webEnable,
  writeSetupToken,
  type WebPaths,
  type WebSystem,
} from '../src/web.js';

const root = resolve(import.meta.dirname, '../../..');
const config: Config = unwrap(loadConfig(join(root, 'config/dev.yaml'), { env: {} })).config;

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'yukictl-web-'));
  const paths: WebPaths = {
    dataDir: join(dir, 'var-lib-yuki-web'),
    optDir: join(dir, 'opt-yuki-web'),
    webEnv: join(dir, 'etc', 'web.env'),
    yukiEnv: join(dir, 'etc', 'env'),
    configFile: join(dir, 'etc', 'config.yaml'),
    adminDir: join(dir, 'var-lib-yuki-admin'),
    unitSrcDir: join(root, 'deploy', 'systemd'),
    unitDstDir: join(dir, 'systemd'),
    nftSrc: join(root, 'deploy', 'nftables', 'yuki-egress.nft'),
    nftDst: join(dir, 'nft', 'yuki-egress.nft'),
  };
  mkdirSync(join(dir, 'etc'));
  mkdirSync(paths.unitDstDir);
  writeFileSync(paths.configFile, '# my config\ntimezone: UTC # keep this comment\n');
  writeFileSync(paths.yukiEnv, 'DISCORD_BOT_TOKEN=x\n', { mode: 0o600 });
  const commands: string[] = [];
  let userExists = false;
  const ids = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };
  const sys: WebSystem = {
    idsOf: (user) => (user === 'yuki-web' && userExists ? ids : undefined),
    run(cmd, args) {
      commands.push([cmd, ...args].join(' '));
      if (cmd === 'useradd') userExists = true;
      // tar really extracts; root-only and service commands are recorded only.
      if (cmd === 'tar') {
        const r = spawnSync(
          'tar',
          args.filter((a) => a !== '--no-same-owner'),
          { encoding: 'utf8' },
        );
        return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
    chown: () => undefined,
  };
  return { dir, paths, sys, commands, clock: createFakeClock('2026-12-15T10:00:00Z') };
}

/** A minimal yuki-web release tarball. */
function release(dir: string, version: string, range: string): string {
  const src = join(dir, `src-${version}`);
  const top = join(src, `yuki-web-v${version}`);
  mkdirSync(join(top, 'server', 'dist'), { recursive: true });
  writeFileSync(
    join(top, 'package.json'),
    JSON.stringify({ name: 'yuki-web', version, yukiContract: range }),
  );
  writeFileSync(join(top, 'server', 'dist', 'main.js'), '// server\n');
  const file = join(dir, `yuki-web-v${version}-linux-x64.tar.gz`);
  expect(spawnSync('tar', ['-czf', file, '-C', src, `yuki-web-v${version}`]).status).toBe(0);
  writeFileSync(
    `${file}.sha256`,
    `${createHash('sha256').update(readFileSync(file)).digest('hex')}  x\n`,
  );
  return file;
}

const io = { out: () => undefined, err: () => undefined };

describe('yukictl web', () => {
  it('a caret contract range: same major, not lower', () => {
    expect(contractAccepts('^2.3.0', '2.3.0')).toBe(true);
    expect(contractAccepts('^2.3.0', '2.10.1')).toBe(true);
    expect(contractAccepts('^2.3.0', '2.2.9')).toBe(false);
    expect(contractAccepts('^2.3.0', '3.0.0')).toBe(false);
    expect(contractAccepts('2.3.0', '2.3.0')).toBe(false);
  });

  it('enable installs the release, the env files, web.enabled, the egress ports and the unit', async () => {
    const w = world();
    const r = await webEnable(config, { from: release(w.dir, '0.1.0', '^2.3.0') }, { ...w, ...io });
    expect(r).toEqual({ ok: true, value: { version: '0.1.0', installed: true } });
    expect(readlinkSync(join(w.paths.optDir, 'current'))).toBe('0.1.0');
    expect(existsSync(join(w.paths.optDir, '0.1.0', 'server', 'dist', 'main.js'))).toBe(true);
    expect(readdirSync(w.paths.optDir).filter((f) => f.startsWith('.'))).toEqual([]);
    // The API token: created once in /etc/yuki/env, the same in web.env (root 0600).
    const token = /YUKI_API_TOKEN=([0-9a-f]{64})/.exec(readFileSync(w.paths.yukiEnv, 'utf8'))?.[1];
    expect(token).toBeDefined();
    const webEnv = readFileSync(w.paths.webEnv, 'utf8');
    expect(webEnv).toContain(`YUKI_API_TOKEN=${token ?? ''}`);
    expect(webEnv).toContain('YUKI_API_URL=http://127.0.0.1:8787');
    expect(webEnv).toContain('YUKI_WEB_BIND=127.0.0.1');
    expect(statSync(w.paths.webEnv).mode & 0o777).toBe(0o600);
    expect(statSync(w.paths.dataDir).mode & 0o777).toBe(0o700);
    expect(webEnv).toContain(`YUKI_ADMIN_DIR=${w.paths.adminDir}`);
    // The web reads the persona through the API: it gets no persona path.
    expect(webEnv).not.toContain('YUKI_PERSONA_DIR');
    // The admin dir (results, persona history) is root's and readable by yuki-web.
    for (const d of ['', 'results', 'persona-history'])
      expect(statSync(join(w.paths.adminDir, d)).mode & 0o777).toBe(0o755);
    expect(readdirSync(w.paths.unitDstDir).sort()).toEqual([
      'yuki-admin.path',
      'yuki-admin.service',
      'yuki-admin.timer',
      'yuki-web.service',
    ]);
    const cfg = readFileSync(w.paths.configFile, 'utf8');
    expect(cfg).toContain('# keep this comment');
    expect(cfg).toMatch(/web:\n {2}enabled: true/);
    expect(readFileSync(w.paths.nftDst, 'utf8')).toContain(
      'elements = { 8787, 8790 } # admin-ports',
    );
    expect(w.commands).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^useradd --system --user-group .* yuki-web$/),
        expect.stringMatching(/^chown -R root:root .*0\.1\.0$/),
        expect.stringMatching(/^nft -f /),
        'systemctl daemon-reload',
        'systemctl restart yuki-core',
        'systemctl enable --now yuki-web',
        'systemctl enable --now yuki-admin.path yuki-admin.timer',
      ]),
    );
    // Idempotent: a second run keeps the token and creates no second user.
    expect(
      (await webEnable(config, { from: release(w.dir, '0.1.0', '^2.3.0') }, { ...w, ...io })).ok,
    ).toBe(true);
    expect(readFileSync(w.paths.yukiEnv, 'utf8').match(/YUKI_API_TOKEN=/g)).toHaveLength(1);
    expect(w.commands.filter((c) => c.startsWith('useradd'))).toHaveLength(1);
  });

  it('enable refuses a contract mismatch, a bad checksum and anything but a release', async () => {
    const w = world();
    const old = await webEnable(
      config,
      { from: release(w.dir, '0.0.9', '^3.0.0') },
      { ...w, ...io },
    );
    expect(!old.ok && old.error.message).toContain('supports contract ^3.0.0');
    expect(existsSync(join(w.paths.optDir, 'current'))).toBe(false);
    const file = release(w.dir, '0.1.1', '^2.3.0');
    writeFileSync(`${file}.sha256`, `${'0'.repeat(64)}  x\n`);
    const sum = await webEnable(config, { from: file }, { ...w, ...io });
    expect(!sum.ok && sum.error.code).toBe('checksum');
    const none = await webEnable(config, { from: '' }, { ...w, ...io });
    expect(!none.ok && none.error.code).toBe('usage');
  });

  it('without --from: the pinned release is downloaded once, then reused; a failed download installs nothing', async () => {
    const w = world();
    const tarball = release(w.dir, '0.1.0', '^2.3.0');
    const pin = { repo: 'example/yuki-web', version: '0.1.0' };
    let downloads = 0;
    const source = {
      pin,
      download: (dir: string) => {
        downloads++;
        const to = join(dir, 'yuki-web-v0.1.0-linux-x64.tar.gz');
        writeFileSync(to, readFileSync(tarball));
        return Promise.resolve({ ok: true as const, value: to });
      },
    };
    const first = await webEnable(config, source, { ...w, ...io });
    expect(first).toEqual({ ok: true, value: { version: '0.1.0', installed: true } });
    expect(readlinkSync(join(w.paths.optDir, 'current'))).toBe('0.1.0');
    // Installed already (what `yukictl update` sees when the pin did not change): no download.
    const again = await webEnable(config, source, { ...w, ...io });
    expect(again).toEqual({ ok: true, value: { version: '0.1.0', installed: false } });
    expect(downloads).toBe(1);
    const v = webEnable(
      config,
      {
        pin: { ...pin, version: '0.2.0' },
        download: () =>
          Promise.resolve({
            ok: false as const,
            error: {
              code: 'private_or_missing',
              message: 'example/yuki-web release v0.2.0 not found',
            },
          }),
      },
      { ...w, ...io },
    );
    const failed = await v;
    expect(!failed.ok && failed.error.code).toBe('private_or_missing');
    expect(readlinkSync(join(w.paths.optDir, 'current'))).toBe('0.1.0');
  });

  it('setup writes a hashed one-time token (0600, 30 minutes) and prints the link with the token in the fragment', async () => {
    const w = world();
    expect(writeSetupToken(config, 'setup', w).ok).toBe(false); // not installed yet
    expect(
      (await webEnable(config, { from: release(w.dir, '0.1.0', '^2.3.0') }, { ...w, ...io })).ok,
    ).toBe(true);
    const r = writeSetupToken(config, 'setup', w);
    if (!r.ok) throw new Error(r.error.message);
    const m = /^http:\/\/127\.0\.0\.1:8790\/setup#([A-Za-z0-9_-]{43})$/.exec(r.value);
    expect(m).not.toBeNull();
    const file = join(w.paths.dataDir, 'setup-token');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const saved = JSON.parse(readFileSync(file, 'utf8')) as {
      sha256: string;
      expiresAt: string;
      purpose: string;
    };
    expect(saved).toEqual({
      sha256: createHash('sha256')
        .update(m?.[1] ?? '', 'utf8')
        .digest('hex'),
      expiresAt: '2026-12-15T10:30:00.000Z',
      purpose: 'setup',
    });
    expect(readFileSync(file, 'utf8')).not.toContain(m?.[1] ?? '');
    expect(readdirSync(w.paths.dataDir).filter((f) => f.startsWith('.'))).toEqual([]);
    const reset = writeSetupToken(config, 'reset', w);
    expect(reset.ok && JSON.parse(readFileSync(file, 'utf8')).purpose).toBe('reset');
  });

  it('setup refuses a data dir that is a symlink', async () => {
    const w = world();
    expect(
      (await webEnable(config, { from: release(w.dir, '0.1.0', '^2.3.0') }, { ...w, ...io })).ok,
    ).toBe(true);
    const elsewhere = join(w.dir, 'elsewhere');
    mkdirSync(elsewhere);
    const linked = { ...w, paths: { ...w.paths, dataDir: join(w.dir, 'linked') } };
    symlinkSync(elsewhere, linked.paths.dataDir);
    expect(lstatSync(linked.paths.dataDir).isSymbolicLink()).toBe(true);
    const r = writeSetupToken(config, 'setup', linked);
    expect(!r.ok && r.error.code).toBe('unsafe');
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it('renders the admin ports and toggles web.enabled keeping comments', () => {
    const tpl = readFileSync(join(root, 'deploy', 'nftables', 'yuki-egress.nft'), 'utf8');
    const custom = { ...config, web: { ...config.web, port: 9443 } };
    expect(renderEgress(tpl, custom)).toContain('elements = { 8787, 9443 } # admin-ports');
    const w = world();
    setWebEnabled(w.paths.configFile, true);
    setWebEnabled(w.paths.configFile, false);
    expect(readFileSync(w.paths.configFile, 'utf8')).toBe(
      '# my config\ntimezone: UTC # keep this comment\nweb:\n  enabled: false\n',
    );
  });
});
