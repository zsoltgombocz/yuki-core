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

/** Her workspace media folder: files she made or downloaded, each with its label. */
export interface WorkspaceMedia {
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
}): WorkspaceMedia {
  return {
    save(input, ctx) {
      const label = ctx.taint.current();
      if (!label.ok) return err(toolError('taint', 'this run has no label it can save under'));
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
