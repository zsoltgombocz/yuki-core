import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
    input: { bytes: Buffer; mime: string; source: 'generated' | 'download'; origin?: string },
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
        visibility: label.value,
        runId: ctx.runId,
      });
      return ok({ ...rec, relativePath });
    },
  };
}
