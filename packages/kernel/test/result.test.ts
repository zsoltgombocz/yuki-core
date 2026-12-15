import { describe, expect, it } from 'vitest';
import { err, mapErr, mapResult, ok, unwrap } from '../src/index.js';

describe('Result', () => {
  it('maps values and errors', () => {
    expect(mapResult(ok(2), (n) => n * 2)).toEqual(ok(4));
    expect(mapResult(err('x'), (n: number) => n * 2)).toEqual(err('x'));
    expect(mapErr(err('x'), (e) => `${e}!`)).toEqual(err('x!'));
  });

  it('unwrap throws on errors', () => {
    expect(unwrap(ok(1))).toBe(1);
    expect(() => unwrap(err({ code: 'nope' }))).toThrow('nope');
  });
});
