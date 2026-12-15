import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MOODS,
  moodFormatInstruction,
  parseMoodTag,
  stripMoodFragments,
  withoutMoodInstructions,
} from '../src/index.js';

describe('mood tag', () => {
  it('parses and strips a valid tag', () => {
    expect(parseMoodTag('[mood: teasing]\noh so the AI does the packing 😏')).toEqual({
      text: 'oh so the AI does the packing 😏',
      mood: 'teasing',
    });
  });

  it('is case- and space-tolerant', () => {
    expect(parseMoodTag('  [ Mood : Curious ]\nhm?')).toEqual({ text: 'hm?', mood: 'curious' });
  });

  it('ignores unknown moods but strips the tag', () => {
    expect(parseMoodTag('[mood: furious]\nwhat')).toEqual({ text: 'what' });
  });

  it('leaves text without a tag alone', () => {
    expect(parseMoodTag('just text')).toEqual({ text: 'just text' });
    expect(parseMoodTag('[1] a footnote, [x] a box')).toEqual({ text: '[1] a footnote, [x] a box' });
  });

  // Stray fragments never reach the reader, whatever the mood mode (2026-12-12; before,
  // a tag that was not on the first line was left in the text).
  it.each([
    ['a tag not on the first line', 'hello\n[mood: happy]', 'hello'],
    ['an unclosed tag', '[mood: happy\nhi', 'hi'],
    ['a repeated broken tag', '[mood: shy\n[mood: shy\n...wait—', '...wait—'],
    ['a bare mood word line', '[teasing\n\noh so you are outsourcing it', 'oh so you are outsourcing it'],
    ['a closed bare mood word line', 'ok\n[calm]\nsure', 'ok\nsure'],
    ['a tag mid-sentence', 'oh nice [mood: happy] really', 'oh nice  really'],
  ])('strips %s', (_n, input, text) => {
    expect(parseMoodTag(input)).toEqual({ text });
  });

  it('stripMoodFragments keeps ordinary brackets', () => {
    expect(stripMoodFragments('[sic] and [moody] stay')).toBe('[sic] and [moody] stay');
  });

  it('handles a tag-only reply', () => {
    expect(parseMoodTag('[mood: sleepy]')).toEqual({ text: '', mood: 'sleepy' });
  });

  it('withoutMoodInstructions drops the sections that teach the tag (post_classify)', () => {
    const rules = [
      '# Rules',
      '',
      '1. Be kind.',
      '',
      '## Output Format',
      '',
      'I may begin a reply with one mood tag:',
      '',
      '[mood: X]',
      '',
      '## Other',
      '',
      'Keep it short.',
      '',
    ].join('\n');
    const out = withoutMoodInstructions(rules);
    expect(out).not.toContain('[mood:');
    expect(out).not.toContain('Output Format');
    expect(out).toContain('1. Be kind.');
    expect(out).toContain('## Other\n\nKeep it short.');
  });
});

describe('angle-bracket mood tags (seen from Qwen)', () => {
  it('a leading <mood: x> is parsed like the bracketed tag', () => {
    expect(parseMoodTag('<mood: playful>\n\ngot it, 23:30 it is')).toEqual({
      text: 'got it, 23:30 it is',
      mood: 'playful',
    });
  });

  it('angle-bracket fragments elsewhere are stripped', () => {
    expect(stripMoodFragments('hey <mood: shy> you\n<mood: calm\n<sleepy>\nok')).toBe('hey  you\n\nok');
  });
});

describe('mood format instruction', () => {
  it('lists exactly the moods the code accepts, in order', () => {
    const line = moodFormatInstruction()
      .split('\n')
      .find((l) => l.startsWith('X is exactly one of: '));
    expect(line?.slice('X is exactly one of: '.length).replace(/\.$/, '').split(', ')).toEqual([
      ...MOODS,
    ]);
  });

  it('rules.md no longer carries the format (the code injects it for inline models)', () => {
    const rules = readFileSync(join(import.meta.dirname, '..', '..', '..', 'persona', 'rules.md'), 'utf8');
    expect(rules).not.toContain('[mood:');
  });
});
