import { randomBytes } from 'node:crypto';
import { chmodSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { err, ok, type Result } from '@yuki/kernel';
import { RELEASE_TAG, releasesSchema, type Releases } from '@yuki/observability';
import { z } from 'zod';

/** The release list file in the admin dir. */
export const RELEASES_FILE = 'releases.json';
/** The list is refreshed when older than this. */
export const RELEASES_MAX_AGE_MS = 60 * 60_000;
/** Releases kept in the list. */
const KEEP = 20;
/** Release notes are cut to this many characters. */
const MAX_NOTES = 20_000;

const apiReleaseSchema = z.object({
  tag_name: z.string(),
  draft: z.boolean(),
  prerelease: z.boolean(),
  published_at: z.string().nullable(),
  body: z.string().nullable(),
  assets: z.array(z.object({ name: z.string() })),
});

/** `1.2.3` → [1, 2, 3]; anything else → undefined. */
export function parseVersion(v: string): [number, number, number] | undefined {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

/** Whether version `a` is newer than `b` (both `x.y.z`, a leading v allowed). */
export function isNewer(a: string, b: string): boolean {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}

/**
 * Fetch the core's releases through the GitHub API: the newest
 * {@link KEEP} published ones, with notes, whether the release tarball and its
 * checksum are attached, and the yuki-web version each newer release pins (read
 * from its package.json; older ones are not looked up, to spare the rate limit).
 * Root does this itself; nothing comes from the web.
 */
export async function fetchReleases(input: {
  repo: string;
  token: string | undefined;
  fetchFn: typeof fetch;
  installed: { core: string; web: string | null };
  now: Date;
}): Promise<Result<Releases, string>> {
  const headers = (accept: string): Record<string, string> => ({
    accept,
    'user-agent': 'yukictl',
    'x-github-api-version': '2022-11-28',
    ...(input.token !== undefined ? { authorization: `Bearer ${input.token}` } : {}),
  });
  let res: Response;
  try {
    res = await input.fetchFn(
      `https://api.github.com/repos/${input.repo}/releases?per_page=${String(KEEP)}`,
      { headers: headers('application/vnd.github+json') },
    );
  } catch {
    return err(`cannot reach api.github.com for ${input.repo}`);
  }
  if (res.status === 404)
    return err(
      `${input.repo} not found: if it is private, put a token in /etc/yuki/github-token (root:root 0600) or run sudo gh auth login`,
    );
  if (!res.ok) return err(`GitHub answered ${String(res.status)} for ${input.repo} releases`);
  const list = z.array(apiReleaseSchema).safeParse(await res.json());
  if (!list.success) return err(`unexpected release data from ${input.repo}`);
  const releases: Releases['releases'] = [];
  for (const r of list.data) {
    if (r.draft || r.prerelease || !RELEASE_TAG.test(r.tag_name) || r.published_at === null)
      continue;
    const version = r.tag_name.slice(1);
    const tarball = `yuki-core-${r.tag_name}-linux-x64.tar.gz`;
    const names = new Set(r.assets.map((a) => a.name));
    let web: string | null = null;
    if (isNewer(version, input.installed.core)) {
      try {
        const pkg = await input.fetchFn(
          `https://api.github.com/repos/${input.repo}/contents/package.json?ref=${encodeURIComponent(r.tag_name)}`,
          { headers: headers('application/vnd.github.raw+json') },
        );
        if (pkg.ok) {
          const pin = z
            .object({ yukiWeb: z.object({ version: z.string() }).optional() })
            .safeParse(await pkg.json());
          web = pin.success ? (pin.data.yukiWeb?.version ?? null) : null;
        }
      } catch {
        web = null;
      }
    }
    releases.push({
      tag: r.tag_name,
      version,
      publishedAt: new Date(r.published_at).toISOString(),
      notes: (r.body ?? '').slice(0, MAX_NOTES),
      web,
      installable: names.has(tarball) && names.has(`${tarball}.sha256`),
    });
    if (releases.length >= KEEP) break;
  }
  releases.sort((a, b) =>
    isNewer(a.version, b.version) ? -1 : isNewer(b.version, a.version) ? 1 : 0,
  );
  return ok(
    releasesSchema.parse({
      fetchedAt: input.now.toISOString(),
      installed: input.installed,
      releases,
    }),
  );
}

/** The core version in a package.json, or undefined. */
export function readCoreVersion(packageJson: string): string | undefined {
  try {
    const v = (JSON.parse(readFileSync(packageJson, 'utf8')) as { version?: unknown }).version;
    return typeof v === 'string' ? v : undefined;
  } catch {
    return undefined;
  }
}

/** The repository the core's releases come from (`releaseRepo` in package.json). */
export function readReleaseRepo(packageJson: string): string | undefined {
  try {
    const r = (JSON.parse(readFileSync(packageJson, 'utf8')) as { releaseRepo?: unknown })
      .releaseRepo;
    return typeof r === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r) ? r : undefined;
  } catch {
    return undefined;
  }
}

/** Root's own release list, or undefined when missing or invalid. */
export function readReleases(adminDir: string): Releases | undefined {
  try {
    const r = releasesSchema.safeParse(
      JSON.parse(readFileSync(join(adminDir, RELEASES_FILE), 'utf8')),
    );
    return r.success ? r.data : undefined;
  } catch {
    return undefined;
  }
}

/** Write the release list atomically, 0644 (yuki-web reads it). */
export function writeReleases(adminDir: string, data: Releases): void {
  const file = join(adminDir, RELEASES_FILE);
  const temp = join(adminDir, `.${randomBytes(6).toString('hex')}.tmp`);
  writeFileSync(temp, `${JSON.stringify(releasesSchema.parse(data), null, 2)}\n`, {
    mode: 0o644,
    flag: 'wx',
  });
  chmodSync(temp, 0o644);
  renameSync(temp, file);
}
