import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadPersona, normalizePersonaText } from '../src/index.js';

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
