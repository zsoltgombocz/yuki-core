import { describe, expect, it } from 'vitest';
import {
  CURIOSITY_REPEATS_ALLOWED,
  curiosityRepeat,
  questionOverlap,
} from '../src/curiosity-repeats.js';

const NOW = Date.parse('2027-01-01T12:00:00.000Z');
const at = (daysAgo: number) => new Date(NOW - daysAgo * 86_400_000).toISOString();

// The kind of questions one dropped curiosity kept coming back as, reworded each time.
const REWORDINGS = [
  'Has anyone tested a friendly error page against a raw 500 page on user ratings or return visits?',
  'Is there any controlled test comparing raw 500 pages with friendly ones on user return or trust?',
  'Does a friendly 500 page help users who are already stuck, measured with a real A/B test on a webshop?',
  'Do users rate a site higher after a clear error page with a next step than after a raw 500 error, in a controlled test?',
];

describe('curiosity repeats', () => {
  it('lets the first asking and two rewordings through, and refuses the next with a plain reason', () => {
    const recent: { text: string; createdAt: string }[] = [];
    const decisions = REWORDINGS.map((q) => {
      const d = curiosityRepeat(q, recent, NOW);
      recent.push({ text: q, createdAt: at(0.5) });
      return d;
    });
    expect(decisions.map((d) => d.refused)).toEqual([false, false, false, true]);
    expect(decisions[3]?.tries).toBe(CURIOSITY_REPEATS_ALLOWED + 1);
    expect(decisions[3]?.reason).toContain('pick another angle or let it rest');
  });

  it('lets a genuinely different question through, even on a nearby subject', () => {
    const recent = REWORDINGS.map((q) => ({ text: q, createdAt: at(1) }));
    expect(curiosityRepeat('Why is ice slippery?', recent, NOW).refused).toBe(false);
    expect(
      curiosityRepeat(
        'Is there research on open loops in conversation, such as cliffhangers, and how they affect return visits?',
        recent,
        NOW,
      ).refused,
    ).toBe(false);
  });

  it('counts only the last seven days', () => {
    const recent = REWORDINGS.slice(0, 3).map((q) => ({ text: q, createdAt: at(8) }));
    expect(curiosityRepeat(REWORDINGS[3] ?? '', recent, NOW)).toEqual({ tries: 0, refused: false });
  });

  it('matches word forms (page and pages) but not a question of two words', () => {
    expect(questionOverlap('raw error pages', 'a raw error page')).toBe(1);
    expect(questionOverlap('why ice?', 'why ice slippery?')).toBe(0);
  });
});
