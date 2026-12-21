import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { describeFormats, loadBlocklistFile, loadFormats } from '../src/index.js';

const dirWith = (text?: string): string => {
  const dir = mkdtempSync(join(tmpdir(), 'formats-'));
  if (text !== undefined) writeFileSync(join(dir, 'formats.yaml'), text);
  return dir;
};

describe('persona/formats.yaml', () => {
  it('the example in the repository loads', () => {
    const r = loadFormats(join(import.meta.dirname, '../../../persona'));
    expect(r.ok && r.value?.formats.length).toBeGreaterThan(0);
    if (r.ok && r.value) expect(describeFormats(r.value)).toContain('structure:');
  });

  it('missing is undefined; duplicates and an unknown mix name are refused', () => {
    const none = loadFormats(dirWith());
    expect(none.ok && none.value).toBeUndefined();
    const dup = loadFormats(
      dirWith('formats:\n  - {name: A, description: x}\n  - {name: A, description: y}\n'),
    );
    expect(!dup.ok && dup.error.message).toContain('listed twice');
    const mix = loadFormats(
      dirWith('formats:\n  - {name: A, description: x}\ntarget_mix:\n  B: 0.5\n'),
    );
    expect(!mix.ok && mix.error.message).toContain('not a format');
  });
});

describe('persona/blocklist.yaml', () => {
  it('reads categories of terms; missing is undefined; a bad category is refused', () => {
    const dir = mkdtempSync(join(tmpdir(), 'blocklist-'));
    expect(loadBlocklistFile(dir)).toEqual({ ok: true, value: undefined });
    writeFileSync(join(dir, 'blocklist.yaml'), 'slur:\n  - grobnak\nprofanity: [blorf*]\n');
    expect(loadBlocklistFile(dir)).toEqual({
      ok: true,
      value: [
        { category: 'slur', terms: ['grobnak'] },
        { category: 'profanity', terms: ['blorf*'] },
      ],
    });
    writeFileSync(join(dir, 'blocklist.yaml'), 'Bad Category:\n  - x\n');
    expect(loadBlocklistFile(dir).ok).toBe(false);
  });
});
