import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { err, ok, type Result } from '@yuki/kernel';
import { z } from 'zod';

/** Root-only file holding a GitHub token for private release downloads. */
export const GITHUB_TOKEN_FILE = '/etc/yuki/github-token';

/** The yuki-web release this core is released with (`yukiWeb` in the root package.json). */
export type WebPin = { repo: string; version: string };

const pinSchema = z.object({
  yukiWeb: z.object({
    repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
  }),
});

/** Read the pin from a package.json; an error names what is wrong. */
export function readWebPin(packageJson: string): Result<WebPin, string> {
  try {
    const r = pinSchema.safeParse(JSON.parse(readFileSync(packageJson, 'utf8')));
    return r.success ? ok(r.data.yukiWeb) : err(`${packageJson} has no valid yukiWeb pin`);
  } catch {
    return err(`cannot read ${packageJson}`);
  }
}

/** The release asset names of a yuki-web version. */
export function webAssetName(version: string): string {
  return `yuki-web-v${version}-linux-x64.tar.gz`;
}

/** Where a GitHub token can come from (injected for tests). */
export type TokenSources = {
  /** Root-only token file, `/etc/yuki/github-token`. */
  tokenFile: string;
  /** The user who ran sudo (`SUDO_USER`), if any. */
  sudoUser: string | undefined;
  /** Run a command; the token is read from stdout and never printed. */
  run(cmd: string, args: readonly string[]): { code: number; stdout: string };
};

/** A token, where it came from (never the token itself in messages), or a refusal. */
export type TokenResult =
  | { token: string; source: 'file' | 'gh_root' | 'gh_sudo_user' }
  | { token?: undefined; source: 'none' }
  | { token?: undefined; source: 'unsafe_file'; message: string };

/**
 * Find a GitHub token for release downloads (private repositories), in order:
 * the root-only file (it must be a regular file owned by root, mode 0600 or
 * stricter, else it is refused), root's own `gh auth token`, then the sudo
 * user's `gh auth token`. The token is only returned, never logged or printed.
 */
export function findGithubToken(src: TokenSources): TokenResult {
  let st;
  try {
    st = lstatSync(src.tokenFile);
  } catch {
    st = undefined;
  }
  if (st) {
    if (!st.isFile() || st.uid !== 0 || (st.mode & 0o077) !== 0)
      return {
        source: 'unsafe_file',
        message: `${src.tokenFile} must be a regular file owned by root with mode 0600: sudo chown root:root ${src.tokenFile} && sudo chmod 600 ${src.tokenFile}`,
      };
    const token = readFileSync(src.tokenFile, 'utf8').trim();
    if (token !== '') return { token, source: 'file' };
  }
  const fromGh = (r: { code: number; stdout: string }): string | undefined => {
    const token = r.stdout.trim();
    return r.code === 0 && /^[A-Za-z0-9_]+$/.test(token) ? token : undefined;
  };
  // yukictl runs as root: root's own gh login first, then the user who ran sudo.
  const root = fromGh(src.run('gh', ['auth', 'token']));
  if (root !== undefined) return { token: root, source: 'gh_root' };
  if (
    src.sudoUser !== undefined &&
    src.sudoUser !== 'root' &&
    /^[a-z_][a-z0-9_-]*$/i.test(src.sudoUser)
  ) {
    const user = fromGh(src.run('runuser', ['-u', src.sudoUser, '--', 'gh', 'auth', 'token']));
    if (user !== undefined) return { token: user, source: 'gh_sudo_user' };
  }
  return { source: 'none' };
}

/** A failed release download, with the line to show (never containing the token). */
export type ReleaseError = { code: string; message: string };

const releaseSchema = z.object({
  assets: z.array(z.object({ id: z.number(), name: z.string(), url: z.string() })),
});

/**
 * Download a yuki-web release's tarball and `.sha256` into `dir` through the
 * GitHub API (which, unlike the browser download links, works for private
 * repositories with a token) and verify the checksum. Returns the tarball's
 * path. Errors say what to do; they never contain the token.
 */
export async function downloadWebRelease(input: {
  pin: WebPin;
  dir: string;
  token: string | undefined;
  fetchFn: typeof fetch;
  tokenHint: string;
}): Promise<Result<string, ReleaseError>> {
  const { pin, token, fetchFn } = input;
  const tag = `v${pin.version}`;
  const name = webAssetName(pin.version);
  const headers = (accept: string): Record<string, string> => ({
    accept,
    'user-agent': 'yukictl',
    'x-github-api-version': '2022-11-28',
    ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
  });
  let res: Response;
  try {
    res = await fetchFn(`https://api.github.com/repos/${pin.repo}/releases/tags/${tag}`, {
      headers: headers('application/vnd.github+json'),
    });
  } catch {
    return err({ code: 'network', message: `cannot reach api.github.com for ${pin.repo} ${tag}` });
  }
  if (res.status === 401)
    return err({
      code: 'bad_token',
      message: `GitHub refused the token for ${pin.repo}: renew it (${input.tokenHint})`,
    });
  if (res.status === 404)
    return err(
      token === undefined
        ? {
            code: 'private_or_missing',
            message: `${pin.repo} release ${tag} not found. If the repository is private, give yukictl a token: ${input.tokenHint}`,
          }
        : {
            code: 'missing',
            message: `${pin.repo} release ${tag} not found, or the token cannot read that repository`,
          },
    );
  if (!res.ok)
    return err({
      code: 'http',
      message: `GitHub answered ${String(res.status)} for ${pin.repo} ${tag}`,
    });
  const release = releaseSchema.safeParse(await res.json());
  if (!release.success)
    return err({ code: 'bad_release', message: `unexpected release data for ${pin.repo} ${tag}` });
  const asset = (n: string) => release.data.assets.find((a) => a.name === n);
  const tar = asset(name);
  const sum = asset(`${name}.sha256`);
  if (!tar || !sum)
    return err({ code: 'no_asset', message: `${pin.repo} ${tag} has no ${name} with its .sha256` });
  const get = async (url: string): Promise<Buffer | undefined> => {
    try {
      // The API redirects to a signed download URL; fetch drops the Authorization header there.
      const r = await fetchFn(url, { headers: headers('application/octet-stream') });
      return r.ok ? Buffer.from(await r.arrayBuffer()) : undefined;
    } catch {
      return undefined;
    }
  };
  const tarBytes = await get(tar.url);
  const sumBytes = await get(sum.url);
  if (!tarBytes || !sumBytes)
    return err({ code: 'download', message: `downloading ${name} from ${pin.repo} failed` });
  const want = sumBytes.toString('utf8').trim().split(/\s+/)[0] ?? '';
  const got = createHash('sha256').update(tarBytes).digest('hex');
  if (want !== got)
    return err({ code: 'checksum', message: `${name}: checksum does not match its .sha256` });
  const path = join(input.dir, name);
  writeFileSync(path, tarBytes, { mode: 0o600 });
  writeFileSync(`${path}.sha256`, sumBytes, { mode: 0o600 });
  return ok(path);
}
