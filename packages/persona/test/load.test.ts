import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  APPEARANCE_MAX_CHARS,
  loadPersona,
  normalizePersonaText,
  parseStyleExamples,
  personaName,
  situationTags,
  styleExampleProblems,
} from '../src/index.js';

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
    for (const f of ['rules.md', 'style-examples.md']) writeFileSync(join(dir, f), 'x');
    writeFileSync(join(dir, 'character.md'), '# Yuki\n\nx');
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

  it('the name is the title of character.md; without one Yuki is used and it is reported', () => {
    expect(personaName('# Hana\n\nA fox spirit.')).toBe('Hana');
    expect(personaName('<!-- draft -->\n# Hana — character\n')).toBe('Hana');
    expect(personaName('# Hana Mori #')).toBe('Hana Mori');
    expect(personaName('## Hana\n\nno title')).toBeUndefined();
    expect(personaName(`# ${'x'.repeat(41)}`)).toBeUndefined();
    const dir = mkdtempSync(join(tmpdir(), 'persona-'));
    for (const f of ['rules.md', 'style-examples.md']) writeFileSync(join(dir, f), 'x');
    writeFileSync(join(dir, 'character.md'), 'A fox spirit.');
    const r = loadPersona(dir);
    expect(r.ok && r.value.name).toBe('Yuki');
    expect(r.ok && r.value.skipped.map((x) => x.reason)).toEqual(['no_name']);
    writeFileSync(join(dir, 'character.md'), '# Hana\n\nA fox spirit.');
    const named = loadPersona(dir);
    expect(named.ok && named.value.name).toBe('Hana');
    expect(named.ok && named.value.skipped).toEqual([]);
    rmSync(dir, { recursive: true });
  });

  it('style examples: dialogue sections ("them:" / "me:") and the older pairs, each section whole', () => {
    const text = [
      '# Hana — style examples',
      '## Late night gaming',
      'them: still up, one more boss',
      'me: one more, says everyone at 3am',
      'them: ok fine two',
      'me: i want a screenshot of the loot',
      '## Someone asks what Hana did today',
      'NOT LIKE THIS: "I helped people!"\nLIKE THIS: "read about tide pools for two hours"',
    ].join('\n\n');
    const [dialogue, pair] = parseStyleExamples(text, 'Hana');
    expect(dialogue?.format).toBe('dialogue');
    expect(dialogue?.cue).toBe('still up, one more boss\nok fine two');
    expect(dialogue?.body).toContain('me: i want a screenshot of the loot');
    expect(dialogue?.tags).toContain('gaming');
    expect(pair?.format).toBe('pairs');
    // "{name}" in a situation rule is the persona's name.
    expect(pair?.tags).toEqual(['self_day']);
    expect(situationTags('what Hana did today', 'Hana')).toEqual(['self_day']);
    expect(styleExampleProblems(text)).toEqual([]);
  });

  it('persona check problems: no sections, empty ones, stray lines in a dialogue, no "me:" line', () => {
    expect(styleExampleProblems('# Examples\n\nnothing here')).toEqual([
      'style-examples.md: no examples (each example is a "## title" section)',
    ]);
    const problems = styleExampleProblems(
      [
        '## Empty',
        '## Stray line',
        'them: hi\nme: hey\n(she smiles)',
        '## Only them',
        'them: hello?',
        '## Prose',
        'Be warm and short.',
      ].join('\n\n'),
    );
    expect(problems).toEqual([
      'style-examples.md, "## Empty": empty section',
      'style-examples.md, "## Stray line": in a dialogue every line starts with "them:" or "me:" (not: (she smiles))',
      'style-examples.md, "## Only them": no "me:" line',
      'style-examples.md, "## Prose": neither a dialogue ("them:" / "me:" lines) nor NOT LIKE THIS / LIKE THIS pairs',
    ]);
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
