import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { APPEARANCE_MAX_CHARS, loadPersona, normalizePersonaText } from '../src/index.js';

describe('persona loading', () => {
  it('loads the repository persona, including the lore', () => {
    const r = loadPersona(join(import.meta.dirname, '..', '..', '..', 'persona'));
    expect(r.ok && r.value.character).toContain('Yuki');
    expect(r.ok && r.value.lore).toContain('small server');
  });

  it('the lore is optional', () => {
    const dir = mkdtempSync(join(tmpdir(), 'persona-'));
    for (const f of ['character.md', 'rules.md', 'style-examples.md'])
      writeFileSync(join(dir, f), 'x');
    const r = loadPersona(dir);
    expect(r.ok && r.value.lore).toBe('');
    rmSync(dir, { recursive: true });
  });

  it('optional files (appearance.md, voice.md) degrade when too long or not UTF-8; required ones fail', () => {
    const dir = mkdtempSync(join(tmpdir(), 'persona-'));
    for (const f of ['character.md', 'rules.md', 'style-examples.md'])
      writeFileSync(join(dir, f), 'x');
    const absent = loadPersona(dir);
    expect(absent.ok && absent.value.appearance).toBe('');
    writeFileSync(join(dir, 'appearance.md'), '# Appearance\r\n\nSilver hair.  \n');
    const present = loadPersona(dir);
    expect(present.ok && present.value.appearance).toBe('# Appearance\n\nSilver hair.');
    writeFileSync(join(dir, 'appearance.md'), 'a'.repeat(APPEARANCE_MAX_CHARS + 1));
    const long = loadPersona(dir);
    // Optional files degrade: left out and listed, never an error.
    expect(long.ok && long.value.appearance).toBe('');
    expect(long.ok && long.value.skipped).toEqual([
      expect.objectContaining({ file: 'appearance.md', reason: 'too_long' }),
    ]);
    writeFileSync(join(dir, 'appearance.md'), Buffer.from([0x48, 0xff, 0xfe, 0x69]));
    writeFileSync(join(dir, 'voice.md'), Buffer.from([0xc3, 0x28]));
    const binary = loadPersona(dir);
    expect(binary.ok && binary.value.skipped.map((x) => [x.file, x.reason])).toEqual([
      ['voice.md', 'not_utf8'],
      ['appearance.md', 'not_utf8'],
    ]);
    // Required files still fail hard.
    writeFileSync(join(dir, 'rules.md'), '  \n');
    const empty = loadPersona(dir);
    expect(empty.ok ? '' : empty.error.code).toBe('persona_empty');
    rmSync(dir, { recursive: true });
  });

  it('reports a missing file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'persona-'));
    writeFileSync(join(dir, 'character.md'), 'x');
    const r = loadPersona(dir);
    expect(r.ok ? '' : r.error.code).toBe('persona_missing');
    rmSync(dir, { recursive: true });
  });

  it('normalizes for byte-stable prompts', () => {
    expect(normalizePersonaText('<!-- note -->\r\n# A  \r\nb\t\n\n')).toBe('# A\nb');
  });
});
