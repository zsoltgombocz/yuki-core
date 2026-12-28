import { describe, expect, it } from 'vitest';
import { lengthGuide, messageLength } from '../src/index.js';

describe('length guide', () => {
  it('a few words get one or two short sentences', () => {
    expect(lengthGuide('Yess yess ❤️')).toBe(
      'Their message is short: answer in one or two short sentences.',
    );
  });

  it('a short question gets a little more room', () => {
    expect(lengthGuide('what are you reading?')).toBe(
      'Their message is short: answer in two or three short sentences at most.',
    );
  });

  it('a medium message gets about as much back; a long one the room it needs', () => {
    expect(lengthGuide('x'.repeat(120))).toContain('about as many words as they wrote');
    expect(lengthGuide('word '.repeat(80))).toContain('one or two short paragraphs');
  });

  it('counts whitespace runs once', () => {
    expect(messageLength('  a   b\n\nc  ')).toBe(5);
  });

  it('never talks about the machinery', () => {
    for (const t of ['hi', 'what?', 'x'.repeat(150), 'x'.repeat(500)])
      expect(lengthGuide(t)).not.toMatch(/system|model|token|limit|prompt/i);
  });
});
