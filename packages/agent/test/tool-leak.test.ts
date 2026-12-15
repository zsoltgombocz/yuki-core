import { describe, expect, it } from 'vitest';
import { detectToolLeak } from '../src/index.js';

const TOOLS = ['promise_add', 'remember', 'web_search', 'schedule_once'];

describe('detectToolLeak', () => {
  it.each([
    ['a known tool name with (', 'ok promise_add(remind me) bye', 'promise_add(remind me) bye'],
    ['a backticked known call', 'on it `remember(fact="cats")`', 'remember(fact="cats")`'],
    ['a backticked unknown snake_case call', 'sure `set_reminder(23:30)`', '`set_reminder(23:30)`'],
    ['only the first line of a hit', 'web_search(cats)\nand more', 'web_search(cats)'],
  ])('flags %s', (_, text, snippet) => {
    expect(detectToolLeak(text, TOOLS)).toBe(snippet);
  });

  it.each([
    ['prose with a space before (', 'i remember (vaguely) that'],
    ['a plain word', 'web search is down, promise'],
    ['a backticked name without a call', 'the `promise_add` tool'],
    ['emoticons and kaomoji', 'hehe (｡•ᴗ•｡) :)'],
  ])('passes %s', (_, text) => {
    expect(detectToolLeak(text, TOOLS)).toBeUndefined();
  });
});
