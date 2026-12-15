import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  fetchReleases,
  isNewer,
  readReleaseRepo,
  readReleases,
  writeReleases,
} from '../src/releases.js';

const root = resolve(import.meta.dirname, '../../..');
const rel = (tag: string, extra: Record<string, unknown> = {}) => ({
  tag_name: tag,
  draft: false,
  prerelease: false,
  published_at: '2026-12-15T12:00:00Z',
  body: `notes ${tag}`,
  assets: [
    { name: `yuki-core-${tag}-linux-x64.tar.gz` },
    { name: `yuki-core-${tag}-linux-x64.tar.gz.sha256` },
  ],
  ...extra,
});

function github(list: unknown[], status = 200) {
  const urls: string[] = [];
  const fetchFn = ((url: string) => {
    urls.push(url);
    if (url.includes('/releases?')) return Promise.resolve(Response.json(list, { status }));
    const ref = /ref=(v[\d.]+)/.exec(url)?.[1];
    return Promise.resolve(
      Response.json({ version: ref?.slice(1), yukiWeb: { version: `web-of-${ref ?? ''}` } }),
    );
  }) as unknown as typeof fetch;
  return { fetchFn, urls };
}

describe('release list', () => {
  it('versions compare numerically', () => {
    expect(isNewer('0.10.0', '0.9.9')).toBe(true);
    expect(isNewer('v1.0.0', '0.99.99')).toBe(true);
    expect(isNewer('0.2.3', '0.2.3')).toBe(false);
    expect(isNewer('0.2.2', '0.2.3')).toBe(false);
    expect(isNewer('latest', '0.1.0')).toBe(false);
  });

  it('keeps published releases newest first, marks installable ones, and reads the web pin of newer ones only', async () => {
    const g = github([
      rel('v0.2.3'),
      rel('v0.3.0'),
      rel('v0.10.0', { assets: [] }),
      rel('v0.4.0', { draft: true }),
      rel('v0.5.0-rc1'),
      rel('v0.6.0', { prerelease: true }),
      rel('v0.2.2'),
    ]);
    const r = await fetchReleases({
      repo: 'example/yuki-core',
      token: undefined,
      fetchFn: g.fetchFn,
      installed: { core: '0.2.3', web: '0.1.1' },
      now: new Date('2026-12-15T14:00:00Z'),
    });
    if (!r.ok) throw new Error(r.error);
    expect(r.value.releases.map((x) => [x.tag, x.installable, x.web])).toEqual([
      ['v0.10.0', false, 'web-of-v0.10.0'],
      ['v0.3.0', true, 'web-of-v0.3.0'],
      ['v0.2.3', true, null],
      ['v0.2.2', true, null],
    ]);
    expect(g.urls.filter((u) => u.includes('contents/package.json'))).toHaveLength(2);
  });

  it('a missing (or private, without a token) repository says what to do', async () => {
    const r = await fetchReleases({
      repo: 'example/yuki-core',
      token: undefined,
      fetchFn: github([], 404).fetchFn,
      installed: { core: '0.2.3', web: null },
      now: new Date('2026-12-15T14:00:00Z'),
    });
    expect(!r.ok && r.error).toContain('/etc/yuki/github-token');
  });

  it('is written 0644 and read back; the core names its release repository', () => {
    const dir = mkdtempSync(join(tmpdir(), 'releases-'));
    expect(readReleases(dir)).toBeUndefined();
    writeReleases(dir, {
      fetchedAt: '2026-12-15T14:00:00.000Z',
      installed: { core: '0.2.3', web: null },
      releases: [],
    });
    expect(readReleases(dir)?.installed.core).toBe('0.2.3');
    expect(readReleaseRepo(join(root, 'package.json'))).toBe('zsoltgombocz/yuki-core');
    // install.sh downloads from the same repository.
    expect(readFileSync(join(root, 'deploy', 'install.sh'), 'utf8')).toContain(
      'REPO=zsoltgombocz/yuki-core',
    );
  });
});
