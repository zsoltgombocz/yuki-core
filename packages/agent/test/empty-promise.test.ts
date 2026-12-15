import { describe, expect, it } from 'vitest';
import { detectEmptyPromise } from '../src/index.js';

const OFFERED = ['web_search', 'remember', 'schedule_once', 'promise_add'];

describe('detectEmptyPromise', () => {
  it.each([
    ['let me check', 'oh you missed it? let me check who won', 'look_up', 'let me check'],
    ['lemme look it up', 'lemme look it up real quick', 'look_up', 'lemme look it up'],
    ["i'll look into", "hmm i'll look into it", 'look_up', "i'll look into"],
    ['ill remember', 'ok ill remember that 🥺', 'remember', 'ill remember'],
    ["i'll remind you", "got it, i'll remind you at 23:30", 'remind', "i'll remind you"],
    ["i'm gonna ping you", "i'm gonna ping you in an hour", 'remind', "i'm gonna ping you"],
  ])('flags %s without a call', (_, text, kind, phrase) => {
    expect(detectEmptyPromise(text, [], OFFERED)).toMatchObject({ kind, phrase });
  });

  it('passes when a matching tool was called in the run', () => {
    expect(detectEmptyPromise('let me check… found it!', ['web_search'], OFFERED)).toBeUndefined();
    expect(detectEmptyPromise("i'll remind you at 23:30", ['schedule_once'], OFFERED)).toBe(
      undefined,
    );
  });

  it('a call of another kind does not count', () => {
    expect(detectEmptyPromise("i'll remind you at 23:30", ['web_search'], OFFERED)).toMatchObject({
      kind: 'remind',
      expected: ['schedule_once'],
    });
  });

  it('ignores actions whose tools are not offered in the run', () => {
    expect(detectEmptyPromise('let me check', [], ['remember'])).toBeUndefined();
  });

  it.each([
    ['a question', 'want me to look it up?'],
    ['a past action', 'i checked earlier, it was fine'],
    ['someone else', 'you should remind me tomorrow'],
    ['plain chat', 'that check-in sounds nice, remember the last one?'],
  ])('passes %s', (_, text) => {
    expect(detectEmptyPromise(text, [], OFFERED)).toBeUndefined();
  });
});
