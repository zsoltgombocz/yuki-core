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
};

/** A validated config together with its resolved secrets. */
export type LoadedConfig = {
  config: Config;
  secrets: Secrets;
  /** Old keys that were accepted under their new names; rename them in the file. */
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

/**
 * Old config keys still accepted, renamed before validation (the activity
 * log was once called by another name) or dropped when no longer used. Each rename used is reported in
 * `LoadedConfig.deprecations` so the daemon and `yukictl doctor` can say so.
 */
function renameOldKeys(raw: unknown): { raw: unknown; deprecations: string[] } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    return { raw, deprecations: [] };
  const top: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  const deprecations: string[] = [];
  if ('naplo' in top && !('activity_log' in top)) {
    top.activity_log = top.naplo;
    delete top.naplo;
    deprecations.push('naplo: is now activity_log:');
  }
  const discord = top.discord;
  if (typeof discord === 'object' && discord !== null && !Array.isArray(discord)) {
    const d: Record<string, unknown> = { ...(discord as Record<string, unknown>) };
    if ('naplo_channel_id' in d && !('log_channel_id' in d)) {
      d.log_channel_id = d.naplo_channel_id;
      delete d.naplo_channel_id;
      deprecations.push('discord.naplo_channel_id is now discord.log_channel_id');
    }
    // Since 0.17.0 the DM policy is discord.dm: the old list is its allowlist.
    if ('allowed_users' in d) {
      const list = Array.isArray(d.allowed_users) ? (d.allowed_users as unknown[]) : [];
      if (!('dm' in d))
        d.dm = { allowed: list.length > 0 ? 'allowlist' : 'owner_only', allowlist: list };
      delete d.allowed_users;
      deprecations.push(
        'discord.allowed_users is now discord.dm.allowlist (with discord.dm.allowed: allowlist)',
      );
    }
    top.discord = d;
  }
  // Since 0.1.7 Yuki decides outreach in every heartbeat; the random initiative mark is gone.
  const slowloop = top.slowloop;
  if (typeof slowloop === 'object' && slowloop !== null && !Array.isArray(slowloop)) {
    const sl: Record<string, unknown> = { ...(slowloop as Record<string, unknown>) };
    const hb = sl.heartbeat;
    if (
      typeof hb === 'object' &&
      hb !== null &&
      !Array.isArray(hb) &&
      'initiative_probability' in hb
    ) {
      const h: Record<string, unknown> = { ...(hb as Record<string, unknown>) };
      delete h.initiative_probability;
      sl.heartbeat = h;
      deprecations.push(
        'slowloop.heartbeat.initiative_probability is no longer used (Yuki decides outreach in every heartbeat); remove it',
      );
    }
    top.slowloop = sl;
  }
  // Since 0.12.1 web-using runs share one slot per hour (mind.research.web_slots_per_day).
  const mind = top.mind;
  if (typeof mind === 'object' && mind !== null && !Array.isArray(mind)) {
    const m: Record<string, unknown> = { ...(mind as Record<string, unknown>) };
    const research = m.research;
    if (
      typeof research === 'object' &&
      research !== null &&
      !Array.isArray(research) &&
      'extra_per_day' in research
    ) {
      const r: Record<string, unknown> = { ...(research as Record<string, unknown>) };
      delete r.extra_per_day;
      m.research = r;
      deprecations.push(
        'mind.research.extra_per_day is no longer used (web-using runs share one slot per hour, at most mind.research.web_slots_per_day a day); remove it',
      );
    }
    top.mind = m;
  }
  return { raw: top, deprecations };
}

/** Validate an already-parsed config object. */
export function parseConfig(input: unknown, opts: LoadOptions): Result<LoadedConfig, ConfigError> {
  const { raw, deprecations } = renameOldKeys(input);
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
