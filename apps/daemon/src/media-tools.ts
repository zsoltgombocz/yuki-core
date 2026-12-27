import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Clock, Config, IdGenerator, Logger } from '@yuki/kernel';
import type { Db } from '@yuki/memory';
import type { LlmProvider } from '@yuki/llm';
import { createWebDownloader, type WebDownloader } from '@yuki/agent';
import {
  createMediaRepository,
  createWorkspaceMedia,
  mediaLimitsOf,
  type BuiltinModuleDeps,
} from '@yuki/capabilities';

/** What {@link createMediaTools} needs from the daemon. */
export type MediaToolsDeps = {
  db: Db;
  clock: Clock;
  ids: IdGenerator;
  /** The guarded LLM client (budget guard, cost in `llm_calls`). */
  llm: LlmProvider;
  /** Whether the provider's API key is set (the fake provider needs none). */
  llmKeySet: boolean;
  /** Absent: the real downloader (the same address rules as `web_fetch`). */
  downloader?: WebDownloader;
  logger: Logger;
};

/** Whether `image_generate` can run in this deployment: switched on, and the provider reachable. */
export function imageConfigured(config: Config, llmKeySet: boolean): boolean {
  return config.tools.image.enabled && (config.llm.provider === 'fake' || llmKeySet);
}

/**
 * Her workspace media folder (`{workspace_dir}/media`, created here), the
 * `download` tool, and `image_generate` when it is configured
 * (`tools.image.enabled` and the provider's key). Pass the result to
 * `createBuiltinModules`: without `image` the drawing capability is installed
 * as missing, so her abilities say she cannot draw yet. Both tools keep the
 * owner-turn rule (in a conversation only on the owner's own turn) and the
 * media limits of `tools.media`.
 */
export function createMediaTools(
  config: Config,
  deps: MediaToolsDeps,
): Pick<BuiltinModuleDeps, 'media' | 'image' | 'download'> {
  mkdirSync(join(config.paths.workspace_dir, 'media'), { recursive: true, mode: 0o700 });
  const media = createWorkspaceMedia({
    workspaceDir: config.paths.workspace_dir,
    repo: createMediaRepository(deps.db, { clock: deps.clock, ids: deps.ids }),
    clock: deps.clock,
    limits: mediaLimitsOf(config.tools.media),
  });
  const img = config.tools.image;
  if (img.enabled && !imageConfigured(config, deps.llmKeySet))
    deps.logger.warn(
      { env: config.llm.api_key_env },
      'tools.image is on but the provider key is not set: image_generate stays missing',
    );
  return {
    media,
    download: {
      downloader: deps.downloader ?? createWebDownloader(),
      config: {
        maxBytes: config.tools.download.max_bytes,
        allowedMime: config.tools.download.allowed_mime,
      },
    },
    ...(imageConfigured(config, deps.llmKeySet)
      ? {
          image: {
            llm: deps.llm,
            config: { model: img.model, role: img.role, maxBytes: img.max_bytes },
          },
        }
      : {}),
  };
}
