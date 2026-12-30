import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  changedPaths,
  configDescriptions,
  configJsonSchema,
  envReferences,
  formatConfigPath,
  isReadOnlyPath,
  readOnlyChanges,
} from '../src/index.js';

const example = readFileSync(join(import.meta.dirname, '../../../config/example.yaml'), 'utf8');

describe('config edits from the web', () => {
  it('knows the keys the web may not change', () => {
    expect(isReadOnlyPath(['paths', 'data_dir'])).toBe(true);
    expect(isReadOnlyPath(['web', 'port'])).toBe(true);
    expect(isReadOnlyPath(['observability', 'api', 'port'])).toBe(true);
    expect(isReadOnlyPath(['owner', 'person_id'])).toBe(true);
    expect(isReadOnlyPath(['tools', 'web_search', 'api_key_env'])).toBe(true);
    expect(isReadOnlyPath(['slowloop', 'backup', 'targets', 0, 'password_env'])).toBe(true);
    expect(isReadOnlyPath(['observability', 'api', 'enabled'])).toBe(false);
    expect(isReadOnlyPath(['slowloop', 'weekly', 'cron'])).toBe(false);
    expect(isReadOnlyPath(['paths'])).toBe(false);
    // Hosts a secret is sent to.
    expect(isReadOnlyPath(['llm', 'base_url'])).toBe(true);
    expect(isReadOnlyPath(['embeddings', 'base_url'])).toBe(true);
    expect(isReadOnlyPath(['slowloop', 'backup', 'targets', 0, 'repository'])).toBe(true);
    expect(isReadOnlyPath(['slowloop', 'backup', 'targets', 0, 'name'])).toBe(false);
  });

  it('lists changed leaf paths, and an added element naming a variable as read-only', () => {
    const before = { a: { b: 1, c: [1, 2] }, t: [{ name: 'x', password_env: 'P' }] };
    const after = {
      a: { b: 2, c: [1, 2, 3] },
      t: [
        { name: 'x', password_env: 'P' },
        { name: 'y', password_env: 'Q' },
      ],
    };
    expect(changedPaths(before, after).map(formatConfigPath)).toEqual(['a.b', 'a.c[2]', 't[1]']);
    expect(readOnlyChanges(before, after).map(formatConfigPath)).toEqual(['t[1]']);
  });

  it('names the variables the config refers to, and every key in the example has its meaning', () => {
    expect(
      envReferences({
        tools: { web_search: { api_key_env: 'TAVILY_API_KEY' } },
        x: [{ k_env: 'K' }],
      }),
    ).toEqual([
      { key: 'tools.web_search.api_key_env', name: 'TAVILY_API_KEY' },
      { key: 'x[0].k_env', name: 'K' },
    ]);
    const d = configDescriptions(example);
    expect(d['mind.research.web_slots_per_day']).toContain('none in quiet hours');
    expect(d['mind.research.web_slots_per_hour']).toContain('per clock hour');
    expect(d['slowloop.shutdown_grace_seconds']).toBeDefined();
    const schema = configJsonSchema() as { properties: Record<string, unknown> };
    expect(Object.keys(schema.properties)).toContain('mind');
  });
});
