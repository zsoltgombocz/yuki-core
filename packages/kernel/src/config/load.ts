import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { z } from 'zod';
import { err, ok, type Result } from '../result.js';
import { configSchema, type Config } from './schema.js';

/** One validation problem, with a dotted path such as `llm.roles.chat.model`. */
export type ConfigIssue = { path: string; message: string };

/** Why a configuration could not be loaded. */
export type ConfigError = {
  code: 'config_read' | 'config_yaml' | 'config_invalid' | 'secret_missing';
  message: string;
  issues: ConfigIssue[];
};

/**
 * Secret values resolved from the environment variables named in the config.
 * Never logged, never written anywhere.
 */
export type Secrets = {
  readonly discordToken: string | undefined;
  readonly llmApiKey: string | undefined;
  readonly webSearchApiKey: string | undefined;
  /** Key of the embeddings endpoint (semantic recall); absent: recall uses words only. */
  readonly embeddingsApiKey?: string | undefined;
  /** Bearer token of the observability API. */
  readonly apiToken: string | undefined;
  /** Bearer token of the talk app: good only for the API's talk routes. */
  readonly talkToken?: string | undefined;
  /** Key of the streaming speech vendor (`voice.tts.provider: dashscope`); absent: OpenRouter speaks. */
  readonly dashscopeApiKey?: string | undefined;
  /** Key of the streaming listening vendor (`voice.stt.provider: deepgram`); absent: OpenRouter listens. */
  readonly deepgramApiKey?: string | undefined;
  /** The X app's bearer token (read-only X access); absent: the X ability stays missing. */
  readonly xBearerToken?: string | undefined;
  /** Last.fm API key (music); absent: the music capability is missing. */
  readonly lastfmApiKey?: string | undefined;
};

/** A validated config together with its resolved secrets. */
export type LoadedConfig = {
  config: Config;
  secrets: Secrets;
  /** Keys no longer used that were dropped while loading; remove them from the file. */
  deprecations: string[];
};

/** Options for {@link loadConfig} and {@link parseConfig}. */
export type LoadOptions = {
  /** Environment to resolve `*_env` references from. */
  env: Readonly<Record<string, string | undefined>>;
  /** Fail when a secret needed by an enabled feature is missing (production). */
  requireSecrets?: boolean;
  /** Base directory for relative paths in `paths` (default: the config file's directory). */
  baseDir?: string;
};

/** Format a zod error into precise dotted-path issues. */
export function formatZodIssues(error: z.ZodError): ConfigIssue[] {
  return error.issues.flatMap((issue): ConfigIssue[] => {
    const base = issue.path.map(String);
    if (issue.code === 'unrecognized_keys') {
      return issue.keys.map((k) => ({
        path: [...base, k].join('.'),
        message: 'unknown key',
      }));
    }
    return [{ path: base.length > 0 ? base.join('.') : '(root)', message: issue.message }];
  });
}

/** Keys of `slowloop.heartbeat` that only the retired hourly loop read. */
const RETIRED_HEARTBEAT_KEYS = [
  'cron',
  'roam_probability',
  'roam_min_gap_hours',
  'enforce_roam_gap',
  'inner_probability',
] as const;

/**
 * Keys that are no longer used, dropped before validation so a config written
 * for an earlier release still loads. Each one dropped is reported in
 * `LoadedConfig.deprecations` so the daemon and `yukictl doctor` can say so.
 * The hourly heartbeat loop is gone: the thought tick starts her own work and
 * the outreach and promise checks are scheduled jobs, so the switch between the
 * two and the hourly loop's own settings do nothing.
 */
function dropRetiredKeys(raw: unknown): { raw: unknown; deprecations: string[] } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    return { raw, deprecations: [] };
  const top: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  const deprecations: string[] = [];
  const slowloop = top.slowloop;
  if (typeof slowloop === 'object' && slowloop !== null && !Array.isArray(slowloop)) {
    const sl: Record<string, unknown> = { ...(slowloop as Record<string, unknown>) };
    if ('scheduler' in sl) {
      delete sl.scheduler;
      deprecations.push(
        'slowloop.scheduler is no longer used (the hourly heartbeat loop was removed); remove it',
      );
    }
    const hb = sl.heartbeat;
    if (typeof hb === 'object' && hb !== null && !Array.isArray(hb)) {
      const h: Record<string, unknown> = { ...(hb as Record<string, unknown>) };
      const gone = RETIRED_HEARTBEAT_KEYS.filter((k) => k in h);
      for (const k of gone) Reflect.deleteProperty(h, k);
      if (gone.length > 0)
        deprecations.push(
          `slowloop.heartbeat ${gone.join(', ')} ${gone.length === 1 ? 'is' : 'are'} no longer used (the hourly heartbeat loop was removed); remove ${gone.length === 1 ? 'it' : 'them'}`,
        );
      sl.heartbeat = h;
    }
    top.slowloop = sl;
  }
  return { raw: top, deprecations };
}

/** Validate an already-parsed config object. */
export function parseConfig(input: unknown, opts: LoadOptions): Result<LoadedConfig, ConfigError> {
  const { raw, deprecations } = dropRetiredKeys(input);
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = formatZodIssues(parsed.error);
    return err({
      code: 'config_invalid',
      message: `invalid config:\n${issues.map((i) => `  ${i.path}: ${i.message}`).join('\n')}`,
      issues,
    });
  }
  const config = parsed.data;
  if (opts.baseDir !== undefined) {
    const base = opts.baseDir;
    const abs = (p: string): string => (isAbsolute(p) ? p : resolve(base, p));
    config.paths = {
      data_dir: abs(config.paths.data_dir),
      workspace_dir: abs(config.paths.workspace_dir),
      persona_dir: abs(config.paths.persona_dir),
      sessions_dir: abs(config.paths.sessions_dir),
    };
    config.web = {
      ...config.web,
      data_dir: abs(config.web.data_dir),
      admin_dir: abs(config.web.admin_dir),
    };
  }

  const secrets: Secrets = {
    discordToken: opts.env[config.discord.token_env],
    llmApiKey: opts.env[config.llm.api_key_env],
    webSearchApiKey: opts.env[config.tools.web_search.api_key_env],
    embeddingsApiKey: opts.env[config.embeddings.api_key_env],
    apiToken: opts.env[config.observability.api.token_env],
    talkToken: opts.env[config.talk.token_env],
    dashscopeApiKey: opts.env[config.voice.tts.dashscope.api_key_env],
    deepgramApiKey: opts.env[config.voice.stt.deepgram.api_key_env],
    xBearerToken: opts.env[config.x.bearer_token_env],
    lastfmApiKey: opts.env[config.music.api_key_env],
  };

  if (opts.requireSecrets === true) {
    const missing: ConfigIssue[] = [];
    const need = (path: string, name: string, value: string | undefined): void => {
      if (value === undefined || value === '') {
        missing.push({ path, message: `environment variable ${name} is not set` });
      }
    };
    if (config.discord.enabled)
      need('discord.token_env', config.discord.token_env, secrets.discordToken);
    if (config.llm.provider === 'openrouter')
      need('llm.api_key_env', config.llm.api_key_env, secrets.llmApiKey);
    // The web search key is optional: without it the daemon starts and web_search reports
    // itself unavailable (a warning at startup), instead of refusing to run.
    if (config.observability.api.enabled) {
      need('observability.api.token_env', config.observability.api.token_env, secrets.apiToken);
      if ((secrets.apiToken?.length ?? 0) > 0 && (secrets.apiToken?.length ?? 0) < 32)
        missing.push({
          path: 'observability.api.token_env',
          message: `environment variable ${config.observability.api.token_env} must hold at least 32 characters`,
        });
    }
    if (config.talk.enabled) {
      need('talk.token_env', config.talk.token_env, secrets.talkToken);
      const n = secrets.talkToken?.length ?? 0;
      if (n > 0 && n < 32)
        missing.push({
          path: 'talk.token_env',
          message: `environment variable ${config.talk.token_env} must hold at least 32 characters`,
        });
      if (n > 0 && secrets.talkToken === secrets.apiToken)
        missing.push({
          path: 'talk.token_env',
          message: 'the talk token must differ from the API token',
        });
    }
    if (missing.length > 0) {
      return err({
        code: 'secret_missing',
        message: `missing secrets:\n${missing.map((i) => `  ${i.path}: ${i.message}`).join('\n')}`,
        issues: missing,
      });
    }
  }
  return ok({ config, secrets, deprecations });
}

/** Parse YAML text and validate it. */
export function parseConfigYaml(
  text: string,
  opts: LoadOptions,
): Result<LoadedConfig, ConfigError> {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return err({
      code: 'config_yaml',
      message: `config is not valid YAML: ${message}`,
      issues: [],
    });
  }
  return parseConfig(raw, opts);
}

/** Read, parse and validate a YAML config file. Relative paths resolve against its directory. */
export function loadConfig(file: string, opts: LoadOptions): Result<LoadedConfig, ConfigError> {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return err({
      code: 'config_read',
      message: `cannot read config ${file}: ${message}`,
      issues: [],
    });
  }
  return parseConfigYaml(text, { ...opts, baseDir: opts.baseDir ?? dirname(resolve(file)) });
}
