import { describe, expect, it } from 'vitest';
import { OWNER, TAYLOR, STRANGER, PUBLIC_CH, dmLane, world } from './harness.js';

describe('aggregation', () => {
  it('three DMs within 4 s become one turn; a fourth after 5 s is a new turn', async () => {
    const w = world({ runMs: 1000 });
    const a = await w.dm(OWNER, 'szia');
    await w.advance(1500);
    const b = await w.dm(OWNER, 'képzeld');
    await w.advance(1500);
    const c = await w.dm(OWNER, 'mi történt ma');
    await w.advance(3999);
    expect(w.started).toHaveLength(0); // sliding window still open
    await w.advance(1);
    expect(w.started).toHaveLength(1);
    expect(w.started[0]?.turn).toMatchObject({
      text: 'szia\nképzeld\nmi történt ma',
      eventIds: [a.id, b.id, c.id],
      lane: dmLane(OWNER),
    });
    await w.advance(5000 - 4000);
    const d = await w.dm(OWNER, 'még valami');
    await w.advance(4000);
    expect(w.started).toHaveLength(2);
    expect(w.started[1]?.turn.eventIds).toEqual([d.id]);
    await w.advance(2000);
    expect([a, b, c, d].map((e) => w.status(e.id))).toEqual(['done', 'done', 'done', 'done']);
  });

  it('while the same person is typing, the window stays open (simulated TYPING_START)', async () => {
    const w = world({ runMs: 1000 });
    const a = await w.dm(OWNER, 'szóval');
    await w.advance(3000);
    w.orchestrator.typing(dmLane(OWNER), OWNER.id); // still typing: hold 10 s
    await w.advance(9000); // 12 s since the first message; the 4 s window alone would have closed
    expect(w.started).toHaveLength(0);
    const b = await w.dm(OWNER, 'az a helyzet, hogy');
    await w.advance(3999);
    expect(w.started).toHaveLength(0); // hold until 13 s, then the new message's 4 s window
    await w.advance(1);
    expect(w.started).toHaveLength(1);
    expect(w.started[0]?.turn.eventIds).toEqual([a.id, b.id]);
  });

  it('typing holds at most 20 s from the latest message', async () => {
    const w = world({ runMs: 1000 });
    const first = Date.parse('2026-12-11T09:00:00.000Z');
    await w.dm(OWNER, 'hmm');
    for (let t = 0; t < 30; t += 5) {
      w.orchestrator.typing(dmLane(OWNER), OWNER.id);
      await w.advance(5000);
      if (t + 5 < 20) expect(w.started).toHaveLength(0);
    }
    expect(w.started).toHaveLength(1);
    expect(Date.parse(w.started[0]?.startedAt ?? '')).toBe(first + 20_000);
  });

  it('typing by someone else, in another lane, or without an open aggregation changes nothing', async () => {
    const w = world({ runMs: 1000 });
    w.orchestrator.typing(dmLane(OWNER), OWNER.id); // nothing open yet
    await w.dm(OWNER, 'szia');
    w.orchestrator.typing(dmLane(OWNER), TAYLOR.id);
    w.orchestrator.typing(PUBLIC_CH, OWNER.id);
    await w.advance(4000);
    expect(w.started).toHaveLength(1);
  });

  it('does not merge different people or channels', async () => {
    const w = world();
    await w.dm(OWNER, 'a');
    await w.dm(TAYLOR, 'b');
    await w.say(OWNER, 'c', true);
    await w.say(TAYLOR, 'd', true);
    await w.advance(4000);
    expect(w.started.map((r) => r.turn.text).sort()).toEqual(['a', 'b', 'c']);
    await w.finishAll();
    expect(w.started.map((r) => r.turn.text)).toContain('d');
  });

  it('after a turn started delivering, later messages form the next turn; nothing is interrupted', async () => {
    const w = world();
    await w.dm(OWNER, 'első');
    await w.advance(4000);
    expect(w.started).toHaveLength(1);
    const first = w.started[0];
    if (first) first.turn.delivering = true; // the runner is sending the reply
    await w.dm(OWNER, 'második');
    await w.advance(10_000);
    await w.dm(OWNER, 'harmadik');
    await w.advance(10_000);
    expect(w.started).toHaveLength(1);
    expect(w.started[0]?.signal.aborted).toBe(false);
    w.started[0]?.finish();
    await w.advance(0);
    expect(w.started).toHaveLength(2);
    expect(w.started[1]?.turn.text).toBe('második\nharmadik');
  });

  it('three quick DMs 5–20 s apart get one reply (owner report 2026-12-13, no typing signals)', async () => {
    const w = world(); // manual runner: a model call takes longer than the gaps
    const a = await w.dm(OWNER, 'figyelj');
    await w.advance(5000); // turn 1 started at 4 s
    expect(w.started).toHaveLength(1);
    const b = await w.dm(OWNER, 'van egy ötletem');
    expect(w.started[0]?.signal.aborted).toBe(true); // superseded: nothing was sent yet
    await w.advance(20_000);
    const c = await w.dm(OWNER, 'csináljunk egy közös playlistet');
    await w.advance(3999);
    // Still one more turn after the burst, never one per message.
    await w.advance(1);
    const live = w.started.filter((r) => !r.signal.aborted);
    expect(live).toHaveLength(1);
    expect(live[0]?.turn.text).toBe('figyelj\nvan egy ötletem\ncsináljunk egy közös playlistet');
    expect(live[0]?.turn.eventIds).toEqual([a.id, b.id, c.id]);
    live[0]?.finish();
    await w.advance(0);
    expect([a, b, c].map((e) => w.status(e.id))).toEqual(['done', 'done', 'done']);
  });

  it('three DMs 5–20 s apart with typing signals stay one aggregation (cap from the latest message)', async () => {
    const w = world({ runMs: 1000 });
    const lane = dmLane(OWNER);
    await w.dm(OWNER, 'egy');
    await w.advance(2000);
    w.orchestrator.typing(lane, OWNER.id);
    await w.advance(8000);
    await w.dm(OWNER, 'kettő'); // 10 s
    await w.advance(2000);
    w.orchestrator.typing(lane, OWNER.id);
    await w.advance(9000);
    w.orchestrator.typing(lane, OWNER.id);
    await w.advance(8000);
    await w.dm(OWNER, 'három'); // 29 s: past 20 s from the first message
    await w.advance(4000);
    expect(w.started).toHaveLength(1);
    expect(w.started[0]?.turn.text).toBe('egy\nkettő\nhárom');
    expect(w.started[0]?.signal.aborted).toBe(false);
  });

  it('a burst older than burst_max_ms is not superseded', async () => {
    const w = world();
    await w.dm(OWNER, 'régi');
    await w.advance(61_000);
    await w.dm(OWNER, 'új');
    expect(w.started[0]?.signal.aborted).toBe(false);
  });

  it('another person or a proactive turn is never superseded', async () => {
    const w = world();
    await w.dm(OWNER, 'a');
    await w.advance(4000);
    await w.dm(TAYLOR, 'b');
    expect(w.started[0]?.signal.aborted).toBe(false);
  });
});

describe('access check', () => {
  it('ignores DMs from people who are not allowed', async () => {
    const w = world();
    const e = await w.dm(STRANGER, 'hello');
    await w.advance(5000);
    expect(w.status(e.id)).toBe('ignored_not_allowed');
    expect(w.started).toHaveLength(0);
    expect(w.notices).toContainEqual({
      type: 'ignored_not_allowed',
      eventId: e.id,
      person: STRANGER.id,
    });
  });

  it('public messages of anyone are accepted; unaddressed ones are context only', async () => {
    const w = world();
    await w.say(STRANGER, 'random chatter', false);
    await w.advance(4000);
    expect(w.started[0]?.turn).toMatchObject({ respond: false, addressed: false });
  });
});

describe('priority queue and expiry', () => {
  it('drops expired public turns and counts them; DMs never expire', async () => {
    const w = world({ maxLanes: 1 });
    await w.dm(TAYLOR, 'blocker');
    await w.advance(4000);
    const pub = await w.say(OWNER, 'hey yuki', true, PUBLIC_CH);
    const casual = await w.say(TAYLOR, 'lol', false, 'discord:ch:777');
    const dmWait = await w.dm(OWNER, 'várok');
    await w.advance(2 * 3600_000); // Taylor's lane runs for two hours
    expect(w.status(pub.id)).toBe('expired');
    expect(w.status(casual.id)).toBe('expired');
    expect(w.status(dmWait.id)).toBe('dispatched'); // still waiting, not terminal
    expect(w.orchestrator.status().expiredToday).toBe(2);
    expect(w.notices.filter((n) => n.type === 'expired')).toHaveLength(2);
    await w.finishAll();
    expect(w.started.at(-1)?.turn.text).toBe('várok');
  });

  it('prefers DMs over addressed public over unaddressed public', async () => {
    const w = world({ maxLanes: 1 });
    await w.dm(TAYLOR, 'blocker');
    await w.advance(4000);
    await w.say(TAYLOR, 'unaddressed', false, 'discord:ch:1');
    await w.say(TAYLOR, 'addressed', true, 'discord:ch:2');
    await w.dm(OWNER, 'dm');
    await w.advance(4000);
    for (let i = 0; i < 3; i++) await w.finishAll();
    expect(w.started.map((r) => r.turn.text)).toEqual([
      'blocker',
      'dm',
      'addressed',
      'unaddressed',
    ]);
  });
});

describe('lanes and concurrency', () => {
  it('serializes a lane and runs different lanes concurrently up to the limit', async () => {
    const w = world({ maxLanes: 2 });
    await w.dm(OWNER, 'o1');
    await w.dm(TAYLOR, 'j1');
    await w.say(TAYLOR, 'p1', true);
    await w.advance(4000);
    expect(w.started.map((r) => r.turn.text).sort()).toEqual(['j1', 'o1']);
    expect(w.orchestrator.status()).toMatchObject({ running: 2, queued: 1 });
    // o1 is already being sent, so o2 waits for the next turn instead of superseding it.
    const o1 = w.started.find((r) => r.turn.text === 'o1');
    if (o1) o1.turn.delivering = true;
    await w.dm(OWNER, 'o2');
    await w.advance(4000);
    w.started.find((r) => r.turn.text === 'j1')?.finish();
    await w.advance(0);
    // the freed slot goes to the waiting public lane, not to the owner's busy lane
    expect(w.started.map((r) => r.turn.text)).toEqual(['o1', 'j1', 'p1']);
    w.started[0]?.finish();
    await w.advance(0);
    expect(w.started.map((r) => r.turn.text)).toEqual(['o1', 'j1', 'p1', 'o2']);
  });

  it('replies to incoming messages are not affected by quiet hours', async () => {
    const w = world({ start: '2026-12-11T01:00:00.000Z' }); // 02:00 local
    await w.dm(OWNER, 'nem tudok aludni');
    await w.advance(4000);
    expect(w.started[0]?.turn).toMatchObject({ respond: true, text: 'nem tudok aludni' });
  });
});

describe('modes and owner commands', () => {
  it('owner commands change mode and status without reaching the model', async () => {
    const w = world();
    const e = await w.dm(OWNER, '!mode quiet');
    await w.advance(5000);
    expect(w.orchestrator.mode()).toBe('quiet');
    expect(w.started).toHaveLength(0);
    expect(w.status(e.id)).toBe('done');
    expect(w.replies).toEqual([{ channel: dmLane(OWNER), text: 'mode: quiet' }]);
    await w.dm(OWNER, '!status');
    expect(w.replies[1]?.text).toMatch(
      /^mode: quiet · lanes: .* · slow loop: running\ntoday: \$0\.42/,
    );
    await w.dm(OWNER, '!pause slow');
    expect(w.replies[2]?.text).toBe('slow loop paused');
    await w.dm(OWNER, '!budget');
    expect(w.replies[3]?.text).toContain('$0.42');
    await w.dm(OWNER, '!nonsense');
    expect(w.replies[4]?.text).toMatch(/^unknown command !nonsense/);
    await w.advance(5000);
    expect(w.started).toHaveLength(0);
    expect(w.notices).toContainEqual({
      type: 'mode_changed',
      from: 'private',
      to: 'quiet',
      via: 'discord',
    });
  });

  it('the mode survives a restart', async () => {
    const w = world();
    await w.dm(OWNER, '!mode quiet');
    const again = world({ db: w.db });
    expect(again.orchestrator.mode()).toBe('quiet');
  });

  it('non-owners cannot use commands', async () => {
    const w = world();
    await w.dm(TAYLOR, '!mode quiet');
    await w.advance(4000);
    expect(w.orchestrator.mode()).toBe('private');
    expect(w.replies).toEqual([]);
    expect(w.started[0]?.turn.text).toBe('!mode quiet'); // just a message, answered by the model as data
    const ev = await w.publish({
      kind: 'owner_command',
      source: 'discord_dm',
      channel: dmLane(TAYLOR),
      person: TAYLOR,
      addressed: true,
      visibility: { kind: 'private', audience: [TAYLOR.id] },
      meta: { name: 'mode', args: ['quiet'], via: 'discord' },
    });
    expect(w.status(ev.id)).toBe('ignored_not_allowed');
    expect(w.orchestrator.mode()).toBe('private');
  });

  it('yukictl commands work through the same path', async () => {
    const w = world();
    expect(w.orchestrator.command({ name: 'mode', mode: 'quiet' }, 'cli')).toBe('mode: quiet');
    await w.publish({
      kind: 'owner_command',
      source: 'internal',
      channel: 'cli:local',
      addressed: true,
      visibility: { kind: 'private', audience: [OWNER.id] },
      meta: { name: 'mode', args: ['private'], via: 'cli' },
    });
    expect(w.orchestrator.mode()).toBe('private');
  });

  it('!forget purges a memory for good', async () => {
    const w = world();
    const { createTaint, PUBLIC } = await import('@yuki/memory');
    const m = w.memories.write({ kind: 'note', content: 'forget me' }, createTaint(PUBLIC));
    if (!m.ok) throw new Error('write');
    await w.dm(OWNER, `!forget ${m.value.id}`);
    expect(w.replies[0]?.text).toBe(`forgot ${m.value.id} for good`);
    expect(w.memories.get(m.value.id, PUBLIC)).toBeUndefined();
    expect(w.notices).toContainEqual({ type: 'forgotten', via: 'discord', ids: [m.value.id] });
    const row = w.db
      .prepare<[string], { content: string }>('SELECT content FROM memories WHERE id = ?')
      .get(m.value.id);
    expect(row?.content).not.toContain('forget me');
  });

  it('quiet mode: only owner DMs are answered; everything else waits', async () => {
    const w = world({ mode: 'quiet' });
    await w.dm(TAYLOR, 'hali');
    await w.say(OWNER, 'public hi', true);
    await w.dm(OWNER, 'owner dm');
    await w.advance(4000);
    expect(w.started.map((r) => r.turn.text)).toEqual(['owner dm']);
    w.orchestrator.command({ name: 'mode', mode: 'private' }, 'cli');
    await w.advance(0);
    expect(w.started.map((r) => r.turn.text).sort()).toEqual(['hali', 'owner dm', 'public hi']);
  });

  it('budget stop: no replies, one apology per lane per day', async () => {
    const w = world({ repliesStopped: true, runMs: 10 });
    await w.dm(OWNER, 'a');
    await w.advance(5000);
    await w.dm(OWNER, 'b');
    await w.advance(5000);
    expect(w.started.map((r) => [r.turn.respond, r.turn.budgetApology])).toEqual([
      [false, true],
      [false, undefined],
    ]);
  });
});
