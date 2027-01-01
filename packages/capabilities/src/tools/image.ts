import { z } from 'zod';
import { err, ok, type ModelRole, type PersonId } from '@yuki/kernel';
import type { CallOrigin, LlmProvider } from '@yuki/llm';
import { defineTool, toolError, type AnyTool, type RunKind } from '@yuki/agent';
import type { WorkspaceMedia } from '../media.js';
import { ownerTurnOnly } from './owner-turn.js';

/** Picture shapes and the aspect ratio each asks for. */
export const IMAGE_SIZES = { square: '1:1', landscape: '16:9', portrait: '9:16' } as const;

const ORIGIN: Record<RunKind, CallOrigin> = { chat: 'chat', proactive: 'chat', slow: 'mind' };

/** Settings of `image_generate` (`tools.image`). */
export type ImageToolConfig = { model: string; role: ModelRole; maxBytes: number };

/**
 * `image_generate`: a picture from the configured image model, through the
 * guarded LLM client (budget guard, cost in `llm_calls`), saved in her
 * workspace media folder under the run's label.
 */
export function imageGenerateTool(deps: {
  llm: LlmProvider;
  config: ImageToolConfig;
  media: WorkspaceMedia;
  ownerId: PersonId;
}): AnyTool {
  return defineTool({
    name: 'image_generate',
    description:
      'Make a picture from a description (what is in it, the style, the mood). It is saved in your media folder; you get its path. A picture made in a private conversation stays private. It costs money per picture.',
    schema: z.strictObject({
      prompt: z.string().trim().min(3).max(2000),
      size: z.enum(['square', 'landscape', 'portrait']).optional(),
    }),
    timeoutMs: 180_000,
    resultCap: 600,
    async execute(args, ctx) {
      const allowed = ownerTurnOnly(ctx, deps.ownerId);
      if (!allowed.ok) return allowed;
      const room = deps.media.precheck('generated');
      if (!room.ok) return room;
      const r = await deps.llm.complete(
        {
          messages: [{ role: 'user', content: args.prompt }],
          modalities: ['image', 'text'],
          aspectRatio: IMAGE_SIZES[args.size ?? 'square'],
        },
        {
          role: deps.config.role,
          model: deps.config.model,
          purpose: 'image_generate',
          origin: ORIGIN[ctx.runKind],
          runId: ctx.runId,
          signal: ctx.signal,
        },
      );
      if (!r.ok) {
        if (r.error.code === 'budget_exceeded')
          return err(toolError('budget_exceeded', "today's budget does not allow a picture"));
        return err({
          ...toolError('image_failed', 'the picture could not be made'),
          internal: `${r.error.code}: ${r.error.message}`,
        });
      }
      const image = r.value.images?.find((i) => i.mime.startsWith('image/'));
      if (!image) return err(toolError('no_image', 'the model answered without a picture'));
      const bytes = Buffer.from(image.dataBase64, 'base64');
      if (bytes.length === 0 || bytes.length > deps.config.maxBytes)
        return err(toolError('too_large', 'the picture was empty or too large'));
      const saved = deps.media.save(
        {
          bytes,
          mime: image.mime,
          source: 'generated',
          origin: 'image_generate',
          description: args.prompt,
        },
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
          label: saved.value.visibility.kind,
        }),
      );
    },
  });
}
