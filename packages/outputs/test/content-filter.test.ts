import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createBlocklist, foldForMatch, loadBlocklist, parseBlocklist } from '../src/index.js';

const LIST = `# test list
[slur]
grobnak
[profanity]
blorf*
two words
`;

describe('content filter layer 1 (blocklist)', () => {
  const b = createBlocklist(parseBlocklist(LIST));

  it('matches whole words after folding case, diacritics, substitutions and repeated letters', () => {
    expect(b.match('what a GROBNAK thing')).toEqual({ category: 'slur' });
    expect(b.match('gr0bn4k')).toEqual({ category: 'slur' });
    expect(b.match('gróbnák!')).toEqual({ category: 'slur' });
    expect(b.match('grrroooobnaaak')).toEqual({ category: 'slur' });
    expect(b.match('grobnakery is fine')).toBeUndefined();
    expect(foldForMatch('Ünnep 4 $')).toBe('unnep a s');
  });

  it('a trailing star matches word endings; multi-word terms match in a row', () => {
    expect(b.match('blorfing around')).toEqual({ category: 'profanity' });
    expect(b.match('two   words')).toEqual({ category: 'profanity' });
    expect(b.match('two other words')).toBeUndefined();
  });

  it('a shorter word never matches a longer term by collapsing repeats', () => {
    const short = createBlocklist(parseBlocklist('[x]\nbaab\n'));
    expect(short.match('bab')).toBeUndefined();
    expect(short.match('baaab')).toEqual({ category: 'x' });
  });

  it('a star term keeps its doubled letters: an ordinary word with one of them is not a hit', () => {
    const star = createBlocklist(parseBlocklist('[x]\nxagg*\nzim*\n'));
    expect(star.match('xaggle')).toEqual({ category: 'x' });
    expect(star.match('xaaaggle')).toEqual({ category: 'x' });
    expect(star.match('x4ggers')).toEqual({ category: 'x' });
    expect(star.match('xagly night')).toBeUndefined();
    expect(star.match('zimmy')).toEqual({ category: 'x' });
    expect(star.match('zi')).toBeUndefined();
  });

  it('a missing file blocks nothing and says so', () => {
    const missing = loadBlocklist('/nonexistent/blocklist.txt');
    expect(missing.missing).toBe(true);
    expect(missing.blocklist.match('anything')).toBeUndefined();
    const dir = mkdtempSync(join(tmpdir(), 'blocklist-'));
    writeFileSync(join(dir, 'list.txt'), LIST);
    const loaded = loadBlocklist(join(dir, 'list.txt'));
    expect(loaded.missing).toBe(false);
    expect(loaded.blocklist.size()).toBe(3);
  });
});
