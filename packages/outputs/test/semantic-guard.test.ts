import { createFakeClock, err, ok } from '@yuki/kernel';
import { PUBLIC } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import {
  combineGuards,
  createGuardedSink,
  createNgramGuard,
  createSemanticGuard,
  semanticPieces,
  type PrivateHit,
  type TextSink,
} from '../src/index.js';

/**
 * A fake embedder: a text "means" the private fact when it mentions Lisbon
 * (vector [1, 0]); everything else points elsewhere ([0, 1]).
 */
const embed = (texts: readonly string[]) =>
  Promise.resolve(
    ok(
      texts.map((t) => (/lisbon/i.test(t) ? Float32Array.from([1, 0]) : Float32Array.from([0, 1]))),
    ),
  );
const searchPrivate = (v: Float32Array, min: number): PrivateHit[] =>
  (v[0] ?? 0) >= min ? [{ id: 'fact1', similarity: v[0] ?? 0 }] : [];

describe('the meaning check of the output guard', () => {
  it('splits an output into sentences worth comparing, plus the whole', () => {
    expect(semanticPieces('ok')).toEqual([]);
    expect(semanticPieces('Taylor is moving abroad soon.')).toEqual([
      'Taylor is moving abroad soon.',
    ]);
    expect(
      semanticPieces('Hi all! Taylor is moving abroad soon. Big news for the server.'),
    ).toEqual([
      'Hi all! Taylor is moving abroad soon. Big news for the server.',
      'Taylor is moving abroad soon.',
      'Big news for the server.',
    ]);
  });

  it('holds a public output that retells a private memory in other words', async () => {
    const guard = createSemanticGuard({ embed, searchPrivate, threshold: 0.82 });
    expect(
      await guard.check('Good morning everyone! Did you know Taylor packs for Lisbon?'),
    ).toEqual({
      ok: false,
      matchedIds: ['fact1'],
      layer: 'semantic',
    });
    expect(await guard.check('Good morning everyone, what are you all playing today?')).toEqual({
      ok: true,
    });
  });

  it('lets the output pass when the embeddings endpoint fails, and says so', async () => {
    const errors: string[] = [];
    const guard = createSemanticGuard({
      embed: () => Promise.resolve(err({ message: 'budget exceeded' })),
      searchPrivate,
      threshold: 0.82,
      onError: (m) => errors.push(m),
    });
    expect(await guard.check('Taylor is moving to Lisbon next month.')).toEqual({ ok: true });
    expect(errors).toEqual(['budget exceeded']);
  });

  it('runs after the word check in the guarded sink and names its layer, never the text', async () => {
    const sent: string[] = [];
    const sink: TextSink = {
      kind: 'text',
      typing: () => () => undefined,
      deliver: (o) => {
        sent.push(o.text);
        return Promise.resolve(ok({ platformMessageIds: ['1'] }));
      },
    };
    const calls: string[] = [];
    const ngram = createNgramGuard({
      source: { privateTexts: () => [] },
      clock: createFakeClock('2026-12-21T22:00:00Z'),
    });
    const semantic = createSemanticGuard({
      embed: (t) => {
        calls.push('embed');
        return embed(t);
      },
      searchPrivate,
      threshold: 0.82,
    });
    const notices: unknown[] = [];
    const guarded = createGuardedSink(sink, {
      guard: combineGuards(ngram, semantic),
      notify: (n) => notices.push(n),
    });
    const r = await guarded.deliver({
      runId: 'r1',
      channel: 'discord:ch:1',
      audience: PUBLIC,
      text: 'Fun fact: someone here is about to relocate to Lisbon.',
    });
    expect(r.ok).toBe(false);
    expect(notices).toEqual([
      {
        type: 'output_held',
        runId: 'r1',
        channel: 'discord:ch:1',
        matchedIds: ['fact1'],
        layer: 'semantic',
      },
    ]);
    expect(JSON.stringify(notices)).not.toContain('Lisbon');
    await guarded.deliver({
      runId: 'r2',
      channel: 'discord:ch:1',
      audience: PUBLIC,
      text: 'Anyone up for a round of something tonight?',
    });
    expect(sent).toEqual(['Anyone up for a round of something tonight?']);
    expect(calls).toEqual(['embed', 'embed']);
  });
});
