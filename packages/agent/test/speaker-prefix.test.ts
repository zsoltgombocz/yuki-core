import { describe, expect, it } from 'vitest';
import { stripSpeakerPrefix } from '../src/index.js';

describe('stripSpeakerPrefix', () => {
  it.each([
    ['[21:06] Yuki: haha no way', 'haha no way'],
    ['21:06 Yuki: haha no way', 'haha no way'],
    ['[21:06:12] yuki:haha no way', 'haha no way'],
    ['Yuki: haha no way', 'haha no way'],
    ['**Yuki:** haha no way', 'haha no way'],
    ['  [9:05] Yuki:  morning', 'morning'],
    ['first\n[21:07] Yuki: second message', 'first\nsecond message'],
  ])('removes the label in %j', (input, out) => {
    expect(stripSpeakerPrefix(input)).toBe(out);
  });

  it.each([
    ['haha no way'],
    ['the plan:\nYuki: is a name that means snow'],
    ['[21:06] Taylor: said that, not me'],
    ['Yukimura: is that a game?'],
  ])('leaves %j alone', (input) => {
    expect(stripSpeakerPrefix(input)).toBe(input);
  });
});
