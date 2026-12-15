import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  chooseExpression,
  loadExpressions,
  placeExpression,
  stripExpressions,
  type ExpressionPools,
} from '../src/index.js';

const POOLS: ExpressionPools = {
  happy: { probability: 1, expressions: ['(＾▽＾)', '😊', 'hmph-not-a-face'] },
  sad: { probability: 0, expressions: ['(╥﹏╥)'] },
};

function dirWith(text?: string): string {
  const d = mkdtempSync(join(tmpdir(), 'yuki-expr-'));
  if (text !== undefined) writeFileSync(join(d, 'expressions.yaml'), text);
  return d;
}

describe('loadExpressions', () => {
  it('is off without the file', () => {
    expect(loadExpressions(dirWith())).toEqual({ ok: true, value: undefined });
  });

  it('loads valid pools and rejects unknown moods, empty pools and bad probabilities', () => {
    const good = loadExpressions(
      dirWith('moods:\n  happy:\n    probability: 0.5\n    expressions: ["(＾▽＾)"]\n'),
    );
    expect(good.ok && good.value?.happy?.probability).toBe(0.5);
    for (const bad of [
      'moods:\n  grumpy:\n    probability: 0.5\n    expressions: ["x"]\n',
      'moods:\n  happy:\n    probability: 0.5\n    expressions: []\n',
      'moods:\n  happy:\n    probability: 1.5\n    expressions: ["x"]\n',
    ])
      expect(loadExpressions(dirWith(bad)).ok).toBe(false);
  });

  it('the seed file in persona/ is valid and covers every mood', () => {
    const r = loadExpressions(join(import.meta.dirname, '../../../persona'));
    expect(r.ok).toBe(true);
    expect(Object.keys(r.ok ? (r.value ?? {}) : {})).toHaveLength(14);
  });
});

describe('stripExpressions', () => {
  it('removes emoji, kaomoji with arms, pool entries and ASCII faces', () => {
    expect(stripExpressions('szia! 😊 mi újság? (＾▽＾)', POOLS)).toBe('szia! mi újság?');
    expect(stripExpressions('yay (ﾉ◕ヮ◕)ﾉ*:･ﾟ✧ megcsináltam')).toBe('yay megcsináltam');
    expect(stripExpressions('ok :) see you ^_^')).toBe('ok see you');
    expect(stripExpressions('👨‍👩‍👧 család 👍🏽')).toBe('család');
    expect(stripExpressions('uhh ¯\\_(ツ)_/¯')).toBe('uhh');
  });

  it('keeps words in brackets, numbers and plain punctuation', () => {
    const t = 'láttam (a filmet, tegnap) és (2) dolgot: 3:1 lett! a(z) végén.';
    expect(stripExpressions(t)).toBe(t);
  });

  it('keeps the text as written when nothing would be left', () => {
    expect(stripExpressions('😊')).toBe('😊');
  });
});

describe('chooseExpression', () => {
  it('adds one from the mood pool with its probability, skipping recent ones', () => {
    const r = chooseExpression({ pools: POOLS, mood: 'happy', recent: ['😊'], random: () => 0 });
    expect(r).toEqual({ value: '(＾▽＾)', skippedRecent: 1 });
    expect(chooseExpression({ pools: POOLS, mood: 'sad', recent: [], random: () => 0 })).toEqual({
      skippedRecent: 0,
    });
  });

  it('gives none without a mood, without a pool, or when the pool is used up', () => {
    const r = () => 0;
    expect(chooseExpression({ pools: POOLS, mood: undefined, recent: [], random: r }).value).toBe(
      undefined,
    );
    expect(chooseExpression({ pools: POOLS, mood: 'calm', recent: [], random: r }).value).toBe(
      undefined,
    );
    const all = POOLS.happy?.expressions ?? [];
    expect(chooseExpression({ pools: POOLS, mood: 'happy', recent: all, random: r })).toEqual({
      skippedRecent: 3,
    });
  });

  it('places at the end or the start', () => {
    expect(placeExpression('szia', '😊', 'end')).toBe('szia 😊');
    expect(placeExpression('szia', '😊', 'start')).toBe('😊 szia');
  });
});
