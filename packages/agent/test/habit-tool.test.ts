import { PUBLIC } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import type { HabitPort } from '../src/index.js';
import { MORGAN, setup } from './helpers.js';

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
  it('is a background tool: chat runs are never offered it', () => {
    const s = setup();
    expect(s.registry.definitions('chat').map((d) => d.name)).not.toContain('habit');
    expect(s.registry.definitions('slow').map((d) => d.name)).toContain('habit');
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
});
