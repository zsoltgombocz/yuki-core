import { describe, expect, it } from 'vitest';
import { normalizeReply, replySimilarity } from '../src/index.js';

describe('reply similarity', () => {
  it('normalizes case, width and whitespace', () => {
    expect(normalizeReply('  Szia   ＹＵＫＩ\n(◕‿◕)  ')).toBe('szia yuki (◕‿◕)');
    expect(replySimilarity('Hello  there', 'hello there')).toBe(1);
  });

  it('near-identical replies with the same kaomoji score above 0.8', () => {
    const a = 'Fridayyy! the album drops then, I am so ready (ﾉ◕ヮ◕)ﾉ*:･ﾟ✧';
    const b = 'fridayyy! The album drops then, im so ready (ﾉ◕ヮ◕)ﾉ*:･ﾟ✧';
    expect(replySimilarity(a, b)).toBeGreaterThan(0.8);
  });

  it('different answers score low', () => {
    expect(replySimilarity('it drops on friday!', 'no idea, want me to look it up?')).toBeLessThan(
      0.5,
    );
    expect(replySimilarity('', 'x')).toBe(0);
  });
});
