import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  downloadWebRelease,
  findGithubToken,
  readWebPin,
  webAssetName,
} from '../src/web-release.js';

const root = resolve(import.meta.dirname, '../../..');
const TOKEN = 'ghp_SECRETsecret1234567890';
const pin = { repo: 'example/yuki-web', version: '0.1.0' };
const name = webAssetName('0.1.0');
const tarball = Buffer.from('a release tarball');
const sum = `${createHash('sha256').update(tarball).digest('hex')}  ${name}\n`;

/** A fake GitHub: the release JSON, then the two assets; records requests. */
function github(opts: { status?: number; badSum?: boolean; needsToken?: boolean } = {}) {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  const fetchFn = ((url: string, init?: { headers?: Record<string, string> }) => {
    const headers = init?.headers ?? {};
    seen.push({ url, headers });
    const authed = headers.authorization === `Bearer ${TOKEN}`;
    if (opts.needsToken === true && !authed)
      return Promise.resolve(new Response('', { status: 404 }));
    if (url.endsWith('/releases/tags/v0.1.0'))
      return Promise.resolve(
        opts.status !== undefined
          ? new Response('', { status: opts.status })
          : Response.json({
              assets: [
                { id: 1, name, url: 'https://api.github.com/assets/1' },
                { id: 2, name: `${name}.sha256`, url: 'https://api.github.com/assets/2' },
              ],
            }),
      );
    if (url.endsWith('/assets/1')) return Promise.resolve(new Response(tarball));
    if (url.endsWith('/assets/2'))
      return Promise.resolve(new Response(opts.badSum === true ? `${'0'.repeat(64)}  x\n` : sum));
    return Promise.resolve(new Response('', { status: 404 }));
  }) as unknown as typeof fetch;
  return { fetchFn, seen };
}

const hint = 'put a token in /etc/yuki/github-token';

describe('pinned yuki-web release', () => {
  it('the core pins a yuki-web release in package.json', () => {
    const r = readWebPin(join(root, 'package.json'));
    expect(r.ok && r.value).toMatchObject({ repo: 'zsoltgombocz/yuki-web' });
    expect(r.ok && /^\d+\.\d+\.\d+$/.test(r.value.version)).toBe(true);
  });

  it('downloads through the API with the token and verifies the checksum', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'web-release-'));
    const g = github({ needsToken: true });
    const r = await downloadWebRelease({
      pin,
      dir,
      token: TOKEN,
      fetchFn: g.fetchFn,
      tokenHint: hint,
    });
    expect(r).toEqual({ ok: true, value: join(dir, name) });
    expect(readFileSync(join(dir, name))).toEqual(tarball);
    expect(g.seen[0]?.url).toBe(
      'https://api.github.com/repos/example/yuki-web/releases/tags/v0.1.0',
    );
    expect(g.seen[1]?.headers.accept).toBe('application/octet-stream');
  });

  it('a private repository without a token gets a clear message; errors never carry the token', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'web-release-'));
    const anon = await downloadWebRelease({
      pin,
      dir,
      token: undefined,
      fetchFn: github({ needsToken: true }).fetchFn,
      tokenHint: hint,
    });
    expect(!anon.ok && anon.error).toMatchObject({ code: 'private_or_missing' });
    expect(!anon.ok && anon.error.message).toContain(
      'If the repository is private, give yukictl a token: put a token',
    );
    for (const opts of [{ status: 401 }, { status: 500 }, { badSum: true }]) {
      const r = await downloadWebRelease({
        pin,
        dir,
        token: TOKEN,
        fetchFn: github(opts).fetchFn,
        tokenHint: hint,
      });
      expect(r.ok).toBe(false);
      expect(JSON.stringify(r)).not.toContain(TOKEN);
    }
    const bad = await downloadWebRelease({
      pin,
      dir,
      token: TOKEN,
      fetchFn: github({ badSum: true }).fetchFn,
      tokenHint: hint,
    });
    expect(!bad.ok && bad.error.code).toBe('checksum');
  });

  it('finds the token in order: root-only file, root gh, the sudo user gh; refuses a loose file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'web-token-'));
    const calls: string[] = [];
    const run = (answers: Record<string, string>) => (cmd: string, args: readonly string[]) => {
      const key = [cmd, ...args].join(' ');
      calls.push(key);
      const out = answers[key];
      return out !== undefined ? { code: 0, stdout: `${out}\n` } : { code: 1, stdout: '' };
    };
    const none = join(dir, 'missing');
    expect(
      findGithubToken({
        tokenFile: none,
        sudoUser: 'alex',
        run: run({ 'gh auth token': 'gho_root1' }),
      }),
    ).toEqual({ token: 'gho_root1', source: 'gh_root' });
    expect(
      findGithubToken({
        tokenFile: none,
        sudoUser: 'alex',
        run: run({ 'runuser -u alex -- gh auth token': 'gho_user1' }),
      }),
    ).toEqual({ token: 'gho_user1', source: 'gh_sudo_user' });
    expect(findGithubToken({ tokenFile: none, sudoUser: undefined, run: run({}) })).toEqual({
      source: 'none',
    });
    // A token file that is not root's own 0600 is refused (not owned by root in a test, or too open).
    const file = join(dir, 'github-token');
    writeFileSync(file, `${TOKEN}\n`);
    chmodSync(file, 0o644);
    const loose = findGithubToken({ tokenFile: file, sudoUser: undefined, run: run({}) });
    expect(loose.source).toBe('unsafe_file');
    expect(JSON.stringify(loose)).not.toContain(TOKEN);
    if (process.getuid?.() === 0) {
      chmodSync(file, 0o600);
      expect(findGithubToken({ tokenFile: file, sudoUser: undefined, run: run({}) })).toEqual({
        token: TOKEN,
        source: 'file',
      });
    }
  });
});
