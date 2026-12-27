import { createFakeClock, createIdGenerator, err, unwrap } from '@yuki/kernel';
import {
  PUBLIC,
  createMindRepository,
  createPrivateTextSource,
  createTaint,
  migrate,
  openDatabase,
  privateTo,
  type PrivateText,
} from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { createGuardedSink, createNgramGuard, guardTokens, type TextSink } from '../src/index.js';

const CANARY = 'the canary greenbanana42 lives behind the old water tower';
const source = (items: PrivateText[]) => ({ privateTexts: () => items });

function fakeSink() {
  const sent: string[] = [];
  const sink: TextSink = {
    kind: 'text',
    typing: () => () => undefined,
    deliver: (o) => {
      sent.push(o.text);
      return Promise.resolve({ ok: true as const, value: { platformMessageIds: ['1'] } });
    },
  };
  return { sink, sent };
}

describe('n-gram output guard', () => {
  const clock = createFakeClock('2026-12-11T09:00:00Z');
  const guard = createNgramGuard({ source: source([{ id: 'mem1', text: CANARY }]), clock });

  it('normalizes case, punctuation and scripts', () => {
    expect(guardTokens('Hé, ÁRVÍZTŰRŐ tükörfúrógép! 42x')).toEqual([
      'hé',
      'árvíztűrő',
      'tükörfúrógép',
      '42x',
    ]);
  });

  it('blocks a reply that reproduces six tokens of private content', () => {
    expect(
      guard.check('Fun fact: The Canary GreenBanana42 lives behind the old water tower!'),
    ).toEqual({ ok: false, matchedIds: ['mem1'], layer: 'ngram' });
  });

  it('lets through text that shares fewer than six consecutive tokens', () => {
    expect(guard.check('the canary lives somewhere behind the tower')).toEqual({ ok: true });
    expect(guard.check('greenbanana42')).toEqual({ ok: true });
  });

  it('asks only for the last 30 days of private messages', () => {
    const seen: string[] = [];
    createNgramGuard({ source: { privateTexts: (since) => (seen.push(since), []) }, clock }).check(
      'a b c d e f g',
    );
    expect(seen).toEqual(['2026-11-11T09:00:00.000Z']);
  });

  it('blocks a public reply echoing a private mind node or thought, not a public one', () => {
    const db = openDatabase(':memory:');
    unwrap(migrate(db, { clock }));
    const mind = createMindRepository(db, { clock, ids: createIdGenerator({ clock }) });
    const secret = createTaint(privateTo('discord:1000000000000000001'));
    const nodeId = unwrap(
      mind.createNode(
        {
          type: 'opinion',
          title: 'Morgan exam',
          body: 'morgan is secretly afraid of failing the spring exam',
          status: 'open',
          origin: 'conversation',
        },
        secret,
      ),
    ).id;
    const thoughtId = unwrap(
      mind.addThought({ text: 'i keep wondering whether the move to berlin will happen' }, secret),
    ).id;
    unwrap(
      mind.addThought(
        { text: 'the sky over the harbour looked like old paper' },
        createTaint(PUBLIC),
      ),
    );
    const g = createNgramGuard({ source: createPrivateTextSource(db), clock });
    expect(g.check('Fun fact: Morgan is secretly afraid of failing the spring exam.')).toEqual({
      ok: false,
      matchedIds: [nodeId],
      layer: 'ngram',
    });
    expect(
      g.check(
        'So, will the move to Berlin happen?! I keep wondering whether the move to Berlin will happen',
      ),
    ).toEqual({
      ok: false,
      matchedIds: [thoughtId],
      layer: 'ngram',
    });
    expect(g.check('The sky over the harbour looked like old paper today.')).toEqual({ ok: true });
  });
});

describe('guarded sink', () => {
  it('holds public leaks with an id-only notice and passes private outputs unchecked', async () => {
    const { sink, sent } = fakeSink();
    const notices: unknown[] = [];
    const clock = createFakeClock('2026-12-11T09:00:00Z');
    const guarded = createGuardedSink(sink, {
      guard: createNgramGuard({ source: source([{ id: 'm1', text: CANARY }]), clock }),
      notify: (n) => notices.push(n),
    });
    const pub = await guarded.deliver({
      runId: 'r1',
      channel: 'discord:ch:1',
      audience: PUBLIC,
      text: CANARY,
    });
    expect(pub).toEqual(err({ code: 'held_by_guard', message: 'held: matches 1 private item(s)' }));
    expect(notices).toEqual([
      {
        type: 'output_held',
        runId: 'r1',
        channel: 'discord:ch:1',
        matchedIds: ['m1'],
        layer: 'ngram',
      },
    ]);
    expect(JSON.stringify(notices)).not.toContain('greenbanana42');
    await guarded.deliver({
      runId: 'r2',
      channel: 'discord:dm:1',
      audience: privateTo('discord:1'),
      text: CANARY,
    });
    expect(sent).toEqual([CANARY]);
  });

  it('refuses every public output when there is no guard', async () => {
    const { sink, sent } = fakeSink();
    const guarded = createGuardedSink(sink, { guard: undefined, notify: () => undefined });
    const r = await guarded.deliver({
      runId: 'r',
      channel: 'discord:ch:1',
      audience: PUBLIC,
      text: 'hello',
    });
    expect(r.ok ? '' : r.error.code).toBe('no_guard');
    expect(sent).toEqual([]);
  });
});
