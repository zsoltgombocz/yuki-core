import { describe, expect, it } from 'vitest';
import { lengthLimit } from '../src/runner.js';

const cfg = { ratio: 3, minChars: 250, proactiveMaxChars: 600 };

describe('length limit of a turn', () => {
  it('a message: three times what they wrote, at least the minimum', () => {
    expect(lengthLimit({ kind: 'message', text: 'Yess yess ❤️' }, cfg)).toBe(250);
    expect(lengthLimit({ kind: 'message', text: 'x'.repeat(200) }, cfg)).toBe(600);
  });

  it('a message she starts herself: the proactive cap', () => {
    expect(lengthLimit({ kind: 'proactive', text: '' }, cfg)).toBe(600);
  });

  it('0 turns a check off; other turns and no config have none', () => {
    expect(lengthLimit({ kind: 'message', text: 'hi' }, { ...cfg, ratio: 0 })).toBeUndefined();
    expect(
      lengthLimit({ kind: 'proactive', text: '' }, { ...cfg, proactiveMaxChars: 0 }),
    ).toBeUndefined();
    expect(lengthLimit({ kind: 'enrichment', text: 'x' }, cfg)).toBeUndefined();
    expect(lengthLimit({ kind: 'message', text: 'hi' }, undefined)).toBeUndefined();
  });
});
