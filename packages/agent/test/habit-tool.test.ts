import { PUBLIC, createTaint, privateTo } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { windowOf, type HabitPort, type HabitSummary } from '../src/index.js';
import { MORGAN, TAYLOR, setup } from './helpers.js';

function port() {
  const calls: string[] = [];
  const habits: HabitPort = {
    create: (input) => {
      calls.push(`create:${input.title}`);
      return input.tools?.includes('send_message') === true
        ? { ok: false, code: 'messages_people' }
        : { ok: true, id: 'H1' };
    },
    change: (id) => {
      calls.push(`change:${id}`);
      return { ok: true };
    },
    setStatus: (id, status) => {
      calls.push(`${status}:${id}`);
      return id === 'BUILTIN' && status === 'dropped'
        ? { ok: false, code: 'builtin' }
        : { ok: true };
    },
  };
  return { habits, calls };
}

describe('habit', () => {
  it('is offered in background runs and in chat', () => {
    const s = setup();
    expect(s.registry.definitions('chat').map((d) => d.name)).toContain('habit');
    expect(s.registry.definitions('slow').map((d) => d.name)).toContain('habit');
  });

  it('the owner asking in their DM keeps a public habit; anyone else, or a run that read someone else, is refused', async () => {
    const p = port();
    const created: string[] = [];
    const habits: HabitPort = {
      ...p.habits,
      create: (input, taint) => {
        const label = taint.current();
        created.push(label.ok ? label.value.kind : 'bad');
        return p.habits.create(input, taint, undefined);
      },
    };
    const s = setup({ habits });
    const ask = {
      action: 'create',
      title: 'Post ideas',
      task: 'Look through my projects and curiosities and propose post ideas.',
      every_hours: 24,
      why: 'the owner asked for ideas every day',
    };
    const owner = await s.call('habit', ask, s.dmCtx(MORGAN));
    expect(JSON.parse(owner.content)).toEqual({ ok: true, action: 'create', id: 'H1' });
    expect(created).toEqual(['public']);
    const other = await s.call('habit', ask, s.dmCtx(TAYLOR));
    expect(JSON.parse(other.content).error.code).toBe('not_allowed');
    // The owner's turn, but the run already read Taylor's private side: nothing leaves it.
    const mixed = s.dmCtx(MORGAN, { taint: createTaint(privateTo(MORGAN.id, TAYLOR.id)) });
    expect(JSON.parse((await s.call('habit', ask, mixed)).content).error.code).toBe('not_allowed');
    const room = s.ctx(privateTo(MORGAN.id, TAYLOR.id), { turnAuthor: MORGAN });
    expect(JSON.parse((await s.call('habit', ask, room)).content).error.code).toBe('not_allowed');
    expect(p.calls).toEqual(['create:Post ideas']);
  });

  it('creates, pauses and drops with a reason in a public run; refusals come back as plain errors', async () => {
    const p = port();
    const s = setup({ habits: p.habits });
    const pub = s.ctx(PUBLIC, { runKind: 'slow' });
    const made = await s.call(
      'habit',
      {
        action: 'create',
        title: 'Sky watching',
        task: 'Look up the sky.',
        every_hours: 24,
        why: 'I like stars',
      },
      pub,
    );
    expect(JSON.parse(made.content)).toEqual({ ok: true, action: 'create', id: 'H1' });
    expect((await s.call('habit', { action: 'pause', id: 'H1', why: 'busy week' }, pub)).ok).toBe(
      true,
    );
    const builtin = await s.call('habit', { action: 'drop', id: 'BUILTIN', why: 'bored' }, pub);
    expect(JSON.parse(builtin.content).error.code).toBe('builtin');
    const msg = await s.call(
      'habit',
      {
        action: 'create',
        title: 'Ping',
        task: 'Say hi.',
        tools: ['send_message'],
        why: 'to say hi',
      },
      pub,
    );
    expect(JSON.parse(msg.content).error.message).toContain('never messages people');
    expect(p.calls).toEqual(['create:Sky watching', 'paused:H1', 'dropped:BUILTIN', 'create:Ping']);
  });

  it('a private run cannot touch habits', async () => {
    const p = port();
    const s = setup({ habits: p.habits });
    const r = await s.call(
      'habit',
      { action: 'create', title: 'Secret', task: 'Think of Morgan.', why: 'just because' },
      s.dmCtx(MORGAN, { runKind: 'slow' }),
    );
    expect(JSON.parse(r.content).error.code).toBe('private_run');
    expect(p.calls).toEqual([]);
  });

  it('a private run says to ask the owner in chat, never "a public moment"', async () => {
    const p = port();
    const s = setup({ habits: p.habits });
    const r = await s.call(
      'habit',
      { action: 'create', title: 'Secret', task: 'Think of Morgan.', why: 'just because' },
      s.dmCtx(MORGAN, { runKind: 'slow' }),
    );
    const message = JSON.parse(r.content).error.message as string;
    expect(message).toContain('ask them to confirm in chat');
    expect(message).not.toMatch(/keep them in a public moment/);
  });

  it('takes the run window and rhythm in the shapes a model writes them', async () => {
    const windows: unknown[] = [];
    const p = port();
    const habits: HabitPort = {
      ...p.habits,
      create: (input, taint) => {
        windows.push([input.window, input.every_hours]);
        return p.habits.create(input, taint, undefined);
      },
    };
    const s = setup({ habits });
    const pub = s.ctx(PUBLIC, { runKind: 'slow' });
    const base = { action: 'create', title: 'Sky watching', task: 'Look up.', why: 'stars' };
    for (const window of [
      [9, 21],
      ['9', '21'],
      ['09:00', '21:00'],
      '9-21',
      '09:00-21:00',
      { from: 9, to: 21 },
    ]) {
      const r = await s.call('habit', { ...base, window, every_hours: '24' }, pub);
      expect(r.ok).toBe(true);
    }
    expect(windows).toEqual(Array.from({ length: 6 }, () => [[9, 21], 24]));
    expect(windowOf('00:00-24:00')).toEqual([0, 24]);
    const bad = await s.call('habit', { ...base, window: 'evenings' }, pub);
    const error = JSON.parse(bad.content).error;
    expect(error.code).toBe('invalid_arguments');
    expect(error.message).toContain('[9, 21]');
  });

  it('a habit she keeps already is not made again: she is told which one she has', async () => {
    const p = port();
    const kept: HabitSummary[] = [
      {
        id: 'H7',
        title: 'Daily content picks',
        task: 'Collect fresh post, thread and reply ideas plus follow candidates into the content hub every day.',
        rhythm: 'every 24 h',
        status: 'active',
        builtin: false,
      },
    ];
    const s = setup({ habits: { ...p.habits, kept: () => kept } });
    const r = await s.call(
      'habit',
      {
        action: 'create',
        title: 'Daily post ideas and follow picks',
        task: 'Every day put 2-3 post ideas and accounts to follow in the content hub.',
        every_hours: 24,
        why: 'the owner wants it daily',
      },
      s.dmCtx(MORGAN),
    );
    const answer = JSON.parse(r.content);
    expect(r.ok).toBe(true);
    expect(answer).toMatchObject({
      created: false,
      already_kept: { id: 'H7', title: 'Daily content picks' },
    });
    expect(answer.note).toContain('you already have this habit');
    expect(p.calls).toEqual([]);
    // Even from a private promise step she learns it exists, instead of a refusal.
    const fromStep = await s.call(
      'habit',
      {
        action: 'create',
        title: 'Daily content picks',
        task: 'post ideas in the hub',
        why: 'promised',
      },
      s.dmCtx(MORGAN, { runKind: 'slow' }),
    );
    expect(JSON.parse(fromStep.content).already_kept?.id).toBe('H7');
    // Something else entirely is still made.
    const other = await s.call(
      'habit',
      {
        action: 'create',
        title: 'Sky watching',
        task: 'Look at the stars at night.',
        why: 'stars',
      },
      s.ctx(PUBLIC, { runKind: 'slow' }),
    );
    expect(JSON.parse(other.content)).toEqual({ ok: true, action: 'create', id: 'H1' });
  });
});
