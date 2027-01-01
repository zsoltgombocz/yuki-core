import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { err, ok, type Result } from '@yuki/kernel';
import { toolError, type ToolContext, type ToolFailure } from '@yuki/agent';
import type { MediaRecord, MediaRepository } from './state-store.js';

/** File name endings for the media types she keeps. */
const EXT: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'audio/mpeg': 'mp3',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
};

/** How much the media folder takes: per-kind counts in any 24 hours and the folder's size. */
export type MediaLimits = {
  imagesPerDay: number;
  downloadsPerDay: number;
  maxFolderBytes: number;
};

/** Sane defaults (config `tools.media`). */
export const DEFAULT_MEDIA_LIMITS: MediaLimits = {
  imagesPerDay: 30,
  downloadsPerDay: 100,
  maxFolderBytes: 500 * 1_000_000,
};

/** {@link MediaLimits} from config `tools.media`. */
export function mediaLimitsOf(c: {
  images_per_day: number;
  downloads_per_day: number;
  max_folder_mb: number;
}): MediaLimits {
  return {
    imagesPerDay: c.images_per_day,
    downloadsPerDay: c.downloads_per_day,
    maxFolderBytes: c.max_folder_mb * 1_000_000,
  };
}

const DAY_MS = 86_400_000;

/** Her workspace media folder: files she made or downloaded, each with its label. */
export interface WorkspaceMedia {
  /**
   * Whether one more file of this kind may be made now (before any cost is
   * spent): `daily_limit` past the count for the last 24 hours, `media_full`
   * when the folder is at its size limit.
   */
  precheck(source: 'generated' | 'download'): Result<void, ToolFailure>;
  /**
   * Save a file under the run's taint: made in a private moment it stays
   * private; only a file saved in a public run is public.
   */
  save(
    input: {
      bytes: Buffer;
      mime: string;
      source: 'generated' | 'download';
      origin?: string;
      /** What it shows (a generated picture's prompt). */
      description?: string;
    },
    ctx: Pick<ToolContext, 'taint' | 'audience' | 'runId'>,
  ): Result<MediaRecord & { relativePath: string }, ToolFailure>;
}

/** Create {@link WorkspaceMedia} in `{workspace_dir}/media`. */
export function createWorkspaceMedia(deps: {
  /** The workspace directory (files go to its `media/` folder). */
  workspaceDir: string;
  repo: MediaRepository;
  clock: { now(): Date };
  /** Absent: {@link DEFAULT_MEDIA_LIMITS}. */
  limits?: MediaLimits;
}): WorkspaceMedia {
  const limits = deps.limits ?? DEFAULT_MEDIA_LIMITS;
  const usage = () => deps.repo.usage(new Date(deps.clock.now().getTime() - DAY_MS).toISOString());
  const full = (): Result<never, ToolFailure> =>
    err(toolError('media_full', 'your media folder is full'));
  return {
    precheck(source) {
      const u = usage();
      const [count, max] =
        source === 'generated'
          ? [u.generated, limits.imagesPerDay]
          : [u.downloads, limits.downloadsPerDay];
      if (count >= max)
        return err(toolError('daily_limit', 'the limit for today is reached; try again tomorrow'));
      if (u.bytes >= limits.maxFolderBytes) return full();
      return ok(undefined);
    },
    save(input, ctx) {
      const label = ctx.taint.current();
      if (!label.ok) return err(toolError('taint', 'this run has no label it can save under'));
      if (usage().bytes + input.bytes.length > limits.maxFolderBytes) return full();
      const ext = EXT[input.mime] ?? 'bin';
      const sha256 = createHash('sha256').update(input.bytes).digest('hex');
      const day = deps.clock.now().toISOString().slice(0, 10);
      const relativePath = `media/${day}-${sha256.slice(0, 12)}.${ext}`;
      const dir = join(deps.workspaceDir, 'media');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(deps.workspaceDir, relativePath), input.bytes, { mode: 0o600 });
      const rec = deps.repo.record({
        path: relativePath,
        mime: input.mime,
        bytes: input.bytes.length,
        sha256,
        source: input.source,
        origin: input.origin ?? null,
        ...(input.description !== undefined
          ? { description: input.description.replace(/\s+/g, ' ').trim().slice(0, 500) }
          : {}),
        visibility: label.value,
        runId: ctx.runId,
      });
      return ok({ ...rec, relativePath });
    },
  };
}

/** A workspace media path as the loop and messages name it: `media/<file>`, nothing else. */
export const MEDIA_PATH_RE = /^media\/[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;

/** Picture types that may go with a message, by file ending. */
const PICTURE_MIME: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

/** The largest picture sent with a message (Discord's limit for a bot without boosts). */
export const MAX_SENT_PICTURE_BYTES = 8 * 1024 * 1024;

/** Why a picture could not be read for sending. */
export type MediaReadError = {
  code: 'bad_path' | 'not_picture' | 'missing' | 'outside' | 'too_large';
  message: string;
};

/**
 * Read one picture of her workspace media folder to send it: only a plain
 * file directly in `{workspaceDir}/media` (no symlink, no path outside it
 * after resolving), a picture type, at most `maxBytes`.
 */
export function readWorkspacePicture(
  workspaceDir: string,
  relativePath: string,
  maxBytes: number = MAX_SENT_PICTURE_BYTES,
): Result<{ bytes: Buffer; name: string; mime: string }, MediaReadError> {
  if (!MEDIA_PATH_RE.test(relativePath) || relativePath.includes('..'))
    return err({ code: 'bad_path', message: 'not a path in the media folder' });
  const name = relativePath.slice('media/'.length);
  const mime = PICTURE_MIME[name.split('.').pop()?.toLowerCase() ?? ''];
  if (mime === undefined) return err({ code: 'not_picture', message: 'not a picture' });
  let dir: string;
  let file: string;
  try {
    dir = realpathSync(join(workspaceDir, 'media'));
    const full = join(dir, name);
    const st = lstatSync(full);
    if (!st.isFile()) return err({ code: 'outside', message: 'not a plain file' });
    if (st.size > maxBytes) return err({ code: 'too_large', message: 'the picture is too large' });
    file = realpathSync(full);
  } catch {
    return err({ code: 'missing', message: 'no such picture' });
  }
  if (!file.startsWith(dir + sep)) return err({ code: 'outside', message: 'outside the folder' });
  const bytes = readFileSync(file);
  if (bytes.length > maxBytes)
    return err({ code: 'too_large', message: 'the picture is too large' });
  return ok({ bytes, name, mime });
}
