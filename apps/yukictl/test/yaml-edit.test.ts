import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { editYaml } from '../src/yaml-edit.js';

const FILE = `# Top comment
timezone: Europe/Budapest
mind:
  # How often
  tick_minutes: 20
  research:
    # Threshold
    itch_threshold: 0.6
    channels: [a, b]
  name: 'quoted'
roles:
  chat: {model: x, temperature: 0.8,
    top_p: null}
`;

describe('YAML edits that keep the file as it was', () => {
  it('replaces scalars in place (keeping the quote style) and flow values on their own', () => {
    const out = editYaml(FILE, [
      { path: ['mind', 'tick_minutes'], value: 30 },
      { path: ['mind', 'name'], value: 'still quoted' },
      { path: ['mind', 'research', 'channels'], value: ['a', 'b', 'c'] },
    ]);
    expect(out).toBe(
      FILE.replace('tick_minutes: 20', 'tick_minutes: 30')
        .replace("name: 'quoted'", "name: 'still quoted'")
        .replace('channels: [a, b]', 'channels: [a, b, c]'),
    );
  });

  it('adds a key at the end of its map and removes a key with its lines', () => {
    const added = editYaml(FILE, [{ path: ['mind', 'research', 'web_slots_per_day'], value: 6 }]);
    expect(added).toContain('    channels: [a, b]\n    web_slots_per_day: 6\n  name:');
    const removed = editYaml(FILE, [{ path: ['mind', 'tick_minutes'], remove: true }]);
    expect(removed).not.toContain('tick_minutes');
    expect(removed).not.toContain('# How often');
    expect(parse(removed)).toMatchObject({ mind: { research: { itch_threshold: 0.6 } } });
    // Everything else is untouched, the multi-line flow map included.
    expect(removed).toContain('  chat: {model: x, temperature: 0.8,\n    top_p: null}');
  });

  it('falls back to the document for a key under a section that does not exist yet', () => {
    const out = editYaml(FILE, [{ path: ['debug', 'traces'], value: true }]);
    expect(parse(out)).toMatchObject({ debug: { traces: true }, mind: { tick_minutes: 20 } });
    expect(out).toContain('# Top comment');
  });
});
