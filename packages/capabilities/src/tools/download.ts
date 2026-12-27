import { z } from 'zod';
import { err, ok, type PersonId } from '@yuki/kernel';
import { defineTool, toolError, type AnyTool, type WebDownloader } from '@yuki/agent';
import type { WorkspaceMedia } from '../media.js';
import { errorText } from '../error-text.js';
import { ownerTurnOnly } from './owner-turn.js';

/** Settings of `download` (`tools.download`). */
export type DownloadToolConfig = { maxBytes: number; allowedMime: readonly string[] };

/**
 * `download`: a media file or document from the web into her workspace media
 * folder. The same address rules as `web_fetch` (public http(s) only, every
 * redirect checked), only the allowed types, and a size cap.
 */
export function downloadTool(deps: {
  downloader: WebDownloader;
  config: DownloadToolConfig;
  media: WorkspaceMedia;
  ownerId: PersonId;
}): AnyTool {
  return defineTool({
    name: 'download',
    description:
      'Save a file from the web (a picture, video, audio clip, PDF or text) into your media folder, e.g. as material for a post. You get its path. Only public web addresses; large files and other types are refused.',
    schema: z.strictObject({ url: z.url().max(2048) }),
    timeoutMs: 120_000,
    resultCap: 600,
    async execute(args, ctx) {
      const allowed = ownerTurnOnly(ctx, deps.ownerId);
      if (!allowed.ok) return allowed;
      const room = deps.media.precheck('download');
      if (!room.ok) return room;
      const r = await deps.downloader.download(args.url, {
        maxBytes: deps.config.maxBytes,
        allowedMime: deps.config.allowedMime,
        signal: ctx.signal,
      });
      // What the model reads is built from the code alone: the server's words
      // (a redirect target, an address, a content type) go to the logs only.
      if (!r.ok)
        return err({
          ...toolError(r.error.code, errorText('download', r.error.code)),
          internal: [r.error.message, r.error.detail]
            .filter((x) => x !== undefined)
            .join(' | ')
            .slice(0, 500),
        });
      const saved = deps.media.save(
        { bytes: r.value.body, mime: r.value.mime, source: 'download', origin: r.value.url },
        ctx,
      );
      if (!saved.ok) return saved;
      return ok(
        JSON.stringify({
          ok: true,
          media_id: saved.value.id,
          path: saved.value.relativePath,
          mime: saved.value.mime,
          bytes: saved.value.bytes,
        }),
      );
    },
  });
}
