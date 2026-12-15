import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BUILTIN_TOOL_NAMES, unknownToolMentions } from '../src/index.js';
import { setup } from './helpers.js';

const personaDir = resolve(import.meta.dirname, '../../../persona');

describe('persona tool names', () => {
  it('BUILTIN_TOOL_NAMES is exactly what the registry can register', () => {
    const shell = { run: () => Promise.reject(new Error('unused')) };
    const userTools = {
      list: () => [],
      get: () => undefined,
      reload: () => ({ tools: [], changes: [], rejected: [] }),
    };
    const s = setup({ shell, userTools });
    const registered = new Set(
      (['chat', 'proactive', 'slow'] as const).flatMap((k) =>
        s.registry.definitions(k).map((d) => d.name),
      ),
    );
    expect([...registered].sort()).toEqual([...BUILTIN_TOOL_NAMES].sort());
  });

  it('the repository persona names only tools that exist', () => {
    const files = Object.fromEntries(
      readdirSync(personaDir)
        .filter((f) => f.endsWith('.md'))
        .map((f) => [f, readFileSync(join(personaDir, f), 'utf8')]),
    );
    expect(unknownToolMentions(files)).toEqual([]);
  });

  it('flags backticked or called snake_case names that are not tools', () => {
    expect(
      unknownToolMentions({
        'rules.md': 'I record it using `promise_add`.\nI call set_reminder(…) for that.\n',
        'character.md': 'I keep `how_i_changed` notes and use `remember`, `web_search(query)`.',
      }),
    ).toEqual([
      { file: 'rules.md', name: 'set_reminder', line: 2 },
      { file: 'character.md', name: 'how_i_changed', line: 1 },
    ]);
  });
});
