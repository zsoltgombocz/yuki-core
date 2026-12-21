import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isPair, isScalar, isSeq, parseDocument, visit, type Pair } from 'yaml';
import { parse as parseYaml } from 'yaml';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  configSchema,
  loadConfig,
  parseConfig,
  parseConfigYaml,
  type ConfigIssue,
} from '../src/index.js';

const root = join(import.meta.dirname, '..', '..', '..');
const examplePath = join(root, 'config', 'example.yaml');
const devPath = join(root, 'config', 'dev.yaml');

function example(): Record<string, unknown> {
  return parseYaml(readFileSync(examplePath, 'utf8')) as Record<string, unknown>;
}

function issuesOf(raw: unknown): ConfigIssue[] {
  const r = parseConfig(raw, { env: {} });
  if (r.ok) throw new Error('expected invalid config');
  return r.error.issues;
}

describe('config/example.yaml', () => {
  it('validates', () => {
    const r = loadConfig(examplePath, { env: {} });
    expect(r.ok ? 'ok' : r.error.message).toBe('ok');
  });

  it('comments every key of every block mapping', () => {
    const doc = parseDocument(readFileSync(examplePath, 'utf8'));
    const uncommented: string[] = [];
    visit(doc, {
      Map(_key, map, path) {
        if (map.flow === true) return;
        map.items.forEach((pair: Pair, i) => {
          const keyNode = pair.key;
          const keyText = isScalar(keyNode) ? String(keyNode.value) : '?';
          const candidates = [
            isScalar(keyNode) ? keyNode.commentBefore : undefined,
            i === 0 ? map.commentBefore : undefined,
            i === 0 ? parentCommentBefore(path) : undefined,
            isScalar(pair.value) ? pair.value.comment : undefined,
          ];
          if (!candidates.some((c) => typeof c === 'string' && c.trim() !== '')) {
            uncommented.push(keyText);
          }
        });
      },
    });
    expect(uncommented).toEqual([]);
  });

  it('contains every key of the schema', () => {
    const schemaKeys = collectSchemaKeys(configSchema, '');
    const exampleKeys = collectValueKeys(example(), '');
    const missing = schemaKeys.filter((k) => !exampleKeys.has(k));
    expect(missing).toEqual([]);
  });
});

describe('config/dev.yaml', () => {
  it('validates with the fake provider and resolves relative paths', () => {
    const r = loadConfig(devPath, { env: {}, requireSecrets: true });
    expect(r.ok ? 'ok' : r.error.message).toBe('ok');
    if (!r.ok) return;
    expect(r.value.config.llm.provider).toBe('fake');
    expect(r.value.config.paths.data_dir).toBe(join(root, '.data'));
    expect(r.value.config.orchestrator.aggregation_window_ms).toBe(4000);
    expect(r.value.config.orchestrator.ttl_seconds.discord_dm).toBeNull();
  });
});

describe('invalid configs fail with precise paths', () => {
  it('missing required key', () => {
    const raw = example();
    delete raw.timezone;
    expect(issuesOf(raw)).toContainEqual(expect.objectContaining({ path: 'timezone' }));
  });

  it('missing nested required key', () => {
    const raw = example();
    const llm = raw.llm as { budget: Record<string, unknown> };
    delete llm.budget.daily_usd;
    expect(issuesOf(raw).map((i) => i.path)).toContain('llm.budget.daily_usd');
  });

  it('bad cron', () => {
    const raw = example();
    (raw.slowloop as { nightly: { cron: string } }).nightly.cron = '61 3 * * *';
    expect(issuesOf(raw)).toEqual([
      { path: 'slowloop.nightly.cron', message: 'invalid 5-field cron expression' },
    ]);
  });

  it('cron with six fields is rejected', () => {
    const raw = example();
    (raw.slowloop as { weekly: { cron: string } }).weekly.cron = '0 50 23 * * 0';
    expect(issuesOf(raw).map((i) => i.path)).toEqual(['slowloop.weekly.cron']);
  });

  it('bad timezone', () => {
    const raw = { ...example(), timezone: 'Europe/Atlantis' };
    expect(issuesOf(raw)).toEqual([{ path: 'timezone', message: 'unknown IANA time zone' }]);
  });

  it('unknown model role', () => {
    const raw = example();
    (raw.llm as { roles: Record<string, unknown> }).roles.poet = { model: 'x/y' };
    expect(issuesOf(raw)).toEqual([{ path: 'llm.roles.poet', message: 'unknown key' }]);
  });

  it('unknown reasoning role', () => {
    const raw = example();
    (raw.llm as { reasoning: Record<string, unknown> }).reasoning.poet = 'low';
    expect(issuesOf(raw)).toEqual([{ path: 'llm.reasoning.poet', message: 'unknown key' }]);
  });

  it('Anthropic models cannot be allowlisted for training-data export', () => {
    const raw = example();
    raw.finetune = { export_models: ['qwen/qwen3.8-27b', 'anthropic/claude-sonnet-5.5'] };
    expect(issuesOf(raw)).toEqual([
      {
        path: 'finetune.export_models.1',
        message: 'Anthropic model outputs are never exported as training data',
      },
    ]);
  });

  it('per-model sampling, mood mode and provider routing are validated', () => {
    const raw = example();
    const caps = (raw.llm as { capabilities: Record<string, Record<string, unknown>> })
      .capabilities;
    caps['qwen/qwen3.8-27b'] = {
      sampling: { temperature: 3 },
      mood_mode: 'sometimes',
      provider: { quantizations: ['fp3'] },
    };
    expect(issuesOf(raw).map((i) => i.path)).toEqual([
      'llm.capabilities.qwen/qwen3.8-27b.sampling.temperature',
      'llm.capabilities.qwen/qwen3.8-27b.mood_mode',
      'llm.capabilities.qwen/qwen3.8-27b.provider.quantizations.0',
    ]);
  });

  it('bad quiet hours and mode', () => {
    const raw = example();
    const o = raw.orchestrator as Record<string, unknown>;
    o.quiet_hours = { start: '24:00', end: '06:00' };
    o.default_mode = 'party';
    expect(
      issuesOf(raw)
        .map((i) => i.path)
        .sort(),
    ).toEqual(['orchestrator.default_mode', 'orchestrator.quiet_hours.start']);
  });

  it('private channel without audience', () => {
    const raw = example();
    (raw.discord as { channels: unknown[] }).channels = [{ id: '123456', visibility: 'private' }];
    expect(issuesOf(raw).map((i) => i.path)).toEqual(['discord.channels.0.audience']);
  });

  it('public channel without the n-gram guard', () => {
    const raw = example();
    (raw.discord as { channels: unknown[] }).channels = [
      { id: '123456', visibility: 'private', audience: ['discord:1000000000000000001'] },
      { id: '234567', visibility: 'public' },
    ];
    (raw.output_guard as Record<string, unknown>).ngram = false;
    expect(issuesOf(raw).map((i) => i.path)).toEqual(['discord.channels.1.visibility']);
    (raw.discord as { channels: unknown[] }).channels = [];
    expect(parseConfig(raw, { env: {} }).ok).toBe(true);
  });

  it('a layer budget larger than its total', () => {
    const raw = example();
    (
      raw.context as { budgets_tokens: { chat: Record<string, number> } }
    ).budgets_tokens.chat.total = 1000;
    expect(issuesOf(raw).map((i) => i.path)).toEqual(['context.budgets_tokens.chat']);
  });

  it('secret values are not accepted as env names', () => {
    const raw = example();
    (raw.llm as Record<string, unknown>).api_key_env = 'sk-or-v1-abc';
    expect(issuesOf(raw).map((i) => i.path)).toEqual(['llm.api_key_env']);
  });
});

describe('secrets', () => {
  it('are resolved from the environment and never stored in the config', () => {
    const r = parseConfig(example(), {
      env: { DISCORD_BOT_TOKEN: 'tok', OPENROUTER_API_KEY: 'key', WEB_SEARCH_API_KEY: 'ws' },
      requireSecrets: true,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.secrets).toEqual({
      discordToken: 'tok',
      llmApiKey: 'key',
      webSearchApiKey: 'ws',
    });
    expect(JSON.stringify(r.value.config)).not.toContain('"tok"');
  });

  it('missing required secrets fail with the config path', () => {
    const r = parseConfig(example(), { env: { DISCORD_BOT_TOKEN: 'tok' }, requireSecrets: true });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe('secret_missing');
    expect(r.error.issues.map((i) => i.path)).toEqual(['llm.api_key_env']);
  });

  it('a missing web search key does not stop the start (web_search is then unavailable)', () => {
    const r = parseConfig(example(), {
      env: { DISCORD_BOT_TOKEN: 'tok', OPENROUTER_API_KEY: 'key', WEB_SEARCH_API_KEY: '' },
      requireSecrets: true,
    });
    expect(r.ok).toBe(true);
  });
});

describe('loader errors', () => {
  it('reports unreadable files', () => {
    const r = loadConfig(join(root, 'config', 'nope.yaml'), { env: {} });
    expect(r.ok ? '' : r.error.code).toBe('config_read');
  });
});

// --- helpers ---------------------------------------------------------------

function parentCommentBefore(path: readonly unknown[]): string | undefined {
  const parent = path[path.length - 1];
  if (isPair(parent) && isScalar(parent.key)) return parent.key.commentBefore ?? undefined;
  // first key of a mapping inside a block sequence: the comment sits on the sequence
  if (isSeq(parent)) return parent.commentBefore ?? undefined;
  return undefined;
}

type Def = {
  type: string;
  innerType?: z.ZodType;
  shape?: Record<string, z.ZodType>;
  element?: z.ZodType;
};

function defOf(s: z.ZodType): Def {
  return (s as unknown as { _zod: { def: Def } })._zod.def;
}

function collectSchemaKeys(schema: z.ZodType, prefix: string): string[] {
  const def = defOf(schema);
  if (['default', 'prefault', 'optional', 'nullable'].includes(def.type) && def.innerType) {
    return collectSchemaKeys(def.innerType, prefix);
  }
  if (def.type === 'object' && def.shape) {
    return Object.entries(def.shape).flatMap(([k, v]) => {
      const p = prefix ? `${prefix}.${k}` : k;
      return [p, ...collectSchemaKeys(v, p)];
    });
  }
  if (def.type === 'array' && def.element) return collectSchemaKeys(def.element, `${prefix}[]`);
  return [];
}

function collectValueKeys(value: unknown, prefix: string, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const v of value) collectValueKeys(v, `${prefix}[]`, out);
  } else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      const p = prefix ? `${prefix}.${k}` : k;
      out.add(p);
      // records (capabilities, prices) are keyed by model id: stop there
      if (k !== 'capabilities' && k !== 'prices') collectValueKeys(v, p, out);
    }
  }
  return out;
}

describe('old config keys (activity log rename, 2026-12-13)', () => {
  it('accepts naplo: and discord.naplo_channel_id under their new names and reports them', () => {
    const text = readFileSync(examplePath, 'utf8')
      .replace(/^activity_log:/m, 'naplo:')
      .replace('log_channel_id:', 'naplo_channel_id:');
    const r = parseConfigYaml(text, { env: {} });
    if (!r.ok) throw new Error(r.error.message);
    expect(r.value.config.discord.log_channel_id).toBe('1000000000000000020');
    expect(r.value.config.activity_log.flush_interval_seconds).toBe(300);
    expect(r.value.deprecations).toEqual([
      'naplo: is now activity_log:',
      'discord.naplo_channel_id is now discord.log_channel_id',
    ]);
    const current = parseConfigYaml(readFileSync(examplePath, 'utf8'), { env: {} });
    expect(current.ok && current.value.deprecations).toEqual([]);
  });
  it('drops mind.research.extra_per_day (web runs share an hourly slot now) and says so', () => {
    const text = readFileSync(examplePath, 'utf8').replace(
      '    web_slots_per_day: 10',
      '    web_slots_per_day: 10\n    extra_per_day: 3',
    );
    const r = parseConfigYaml(text, { env: {} });
    if (!r.ok) throw new Error(r.error.message);
    expect(r.value.config.mind.research.web_slots_per_day).toBe(10);
    expect(r.value.deprecations).toEqual([
      'mind.research.extra_per_day is no longer used (web-using runs share one slot per hour, at most mind.research.web_slots_per_day a day); remove it',
    ]);
  });
  it('drops slowloop.heartbeat.initiative_probability (0.1.7: she decides outreach) and says so', () => {
    const text = readFileSync(examplePath, 'utf8').replace(
      '    initiative_min_hours: 2',
      '    initiative_probability: 0.35\n    initiative_min_hours: 2',
    );
    const r = parseConfigYaml(text, { env: {} });
    if (!r.ok) throw new Error(r.error.message);
    expect(r.value.config.slowloop.heartbeat.initiative_min_hours).toBe(2);
    expect(r.value.config.slowloop.outreach.checkin_after_hours).toBe(6);
    expect(r.value.deprecations).toEqual([
      'slowloop.heartbeat.initiative_probability is no longer used (Yuki decides outreach in every heartbeat); remove it',
    ]);
  });
});
