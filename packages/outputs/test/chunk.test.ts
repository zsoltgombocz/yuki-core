import { describe, expect, it } from 'vitest';
import { splitMessage } from '../src/index.js';

const para = (n: number, word = 'word') => Array.from({ length: n }, () => word).join(' ') + '.';

describe('splitMessage', () => {
  it('keeps short messages whole', () => {
    expect(splitMessage('hi there')).toEqual(['hi there']);
  });

  it('splits on paragraph boundaries first', () => {
    const a = para(180); // 900 chars
    const b = para(180);
    const c = para(180);
    const chunks = splitMessage(`${a}\n\n${b}\n\n${c}`);
    expect(chunks).toEqual([`${a}\n\n${b}`, c]);
    for (const ch of chunks) expect(ch.length).toBeLessThanOrEqual(2000);
  });

  it('falls back to sentence boundaries inside a long paragraph', () => {
    const sentences = Array.from(
      { length: 60 },
      (_, i) => `This is sentence number ${String(i)} of a long paragraph.`,
    );
    const chunks = splitMessage(sentences.join(' '));
    expect(chunks.length).toBeGreaterThan(1);
    for (const ch of chunks) {
      expect(ch.length).toBeLessThanOrEqual(2000);
      expect(ch.endsWith('.')).toBe(true);
    }
    expect(chunks.join(' ')).toBe(sentences.join(' '));
  });

  it('hard-cuts text without any boundary', () => {
    const chunks = splitMessage('x'.repeat(4500));
    expect(chunks.map((c) => c.length)).toEqual([2000, 2000, 500]);
  });
});
