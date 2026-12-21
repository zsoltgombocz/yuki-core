import { describe, expect, it } from 'vitest';
import {
  blocklistFromCategories,
  createContentFilter,
  type FilterSettings,
  type TopicVerdict,
} from '../src/index.js';

function setup(answer: TopicVerdict | 'fail' = { ok: true }) {
  const verdict = answer === 'fail' ? undefined : answer;
  const calls: { profile: string; topics: readonly string[]; rules: readonly string[] }[] = [];
  const settings: FilterSettings = {
    avoid_topics: [{ topic: 'party politics', keywords: [] }],
    deflections: ['Not that one.', 'Something else?'],
    profiles: {
      discord_dm: { topics: false, platform_rules: [], on_hit: 'rewrite' },
      discord_channel: { topics: true, platform_rules: [], on_hit: 'hold' },
      video: { topics: true, platform_rules: ['minors'], on_hit: 'rewrite' },
    },
  };
  const filter = createContentFilter({
    blocklist: () => blocklistFromCategories([{ category: 'slur', terms: ['grobnak', 'blorf*'] }]),
    settings: () => settings,
    topicCheck: (input) => {
      calls.push({ profile: input.profile, topics: input.topics, rules: input.rules });
      return Promise.resolve(verdict);
    },
  });
  return { filter, calls };
}

describe('the output content filter', () => {
  it('the blocklist applies to every profile with no model call; topics only where a profile asks', async () => {
    const s = setup();
    expect(await s.filter.check('what a GR0BNAK', 'discord_dm')).toEqual({
      ok: false,
      hits: [{ layer: 'blocklist', category: 'slur' }],
      action: 'rewrite',
      unchecked: false,
    });
    expect(await s.filter.check('blorfing nice', 'twitch_chat')).toMatchObject({
      ok: false,
      action: 'rewrite',
    });
    expect(s.calls).toEqual([]);
    expect(await s.filter.check('hello there', 'discord_channel')).toEqual({
      ok: true,
      unchecked: false,
    });
    expect(await s.filter.check('a video line', 'video')).toEqual({ ok: true, unchecked: false });
    expect(s.calls).toEqual([
      { profile: 'discord_channel', topics: ['party politics'], rules: [] },
      { profile: 'video', topics: ['party politics'], rules: ['minors'] },
    ]);
  });

  it('a topic hit takes the profile action; a failed check is unchecked, not a hit', async () => {
    const hit = setup({ ok: false, category: 'avoid_topic:0' });
    expect(await hit.filter.check('who should win the election', 'discord_channel')).toEqual({
      ok: false,
      hits: [{ layer: 'topic', category: 'avoid_topic:0' }],
      action: 'hold',
      unchecked: false,
    });
    const failed = setup('fail');
    expect(await failed.filter.check('anything', 'discord_channel')).toEqual({
      ok: true,
      unchecked: true,
    });
  });

  it('deflections are the owner lines', () => {
    const s = setup();
    expect(s.filter.deflection(() => 0)).toBe('Not that one.');
    expect(s.filter.deflection(() => 0.99)).toBe('Something else?');
  });
});
