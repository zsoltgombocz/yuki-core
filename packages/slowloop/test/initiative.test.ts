import { createEventFactory, validateEvent, type YukiEvent } from '@yuki/events';
import { createFakeClock, createIdGenerator, createLogger } from '@yuki/kernel';
import { PUBLIC, privateTo } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { INITIATIVE_REASON, createInitiative, type InitiativeNotice } from '../src/index.js';

const Z = 'discord:1000000000000000001';
const J = 'discord:222222222222222222';

function setup() {
  const clock = createFakeClock('2026-12-12T10:13:00Z');
  const ids = createIdGenerator({ clock });
  const events = createEventFactory({ clock, ids, timezone: 'Europe/Budapest' });
  const seen: YukiEvent[] = [];
  // Validates like the real bus does, and records what was published.
  const bus = {
    publish(input: unknown) {
      const v = validateEvent(input);
      if (v.ok) seen.push(v.value);
      return v;
    },
  };
  const notices: InitiativeNotice[] = [];
  const initiative = createInitiative({
    bus,
    events,
    logger: createLogger({ level: 'silent' }),
    notify: (n) => {
      notices.push(n);
    },
  });
  return { initiative, seen, notices };
}

describe('heartbeat initiative', () => {
  it('code submits the proactive_request itself: origin self, reason "initiative"', () => {
    const s = setup();
    const id = s.initiative.submit(Z, '2026-12-12T11');
    expect(id).toBeDefined();
    expect(s.seen).toHaveLength(1);
    expect(s.seen[0]).toMatchObject({
      id,
      kind: 'proactive_request',
      visibility: privateTo(Z),
      meta: { person: Z, reason: INITIATIVE_REASON, origin: 'self', initiative: true },
    });
    expect(s.seen[0]?.meta).not.toHaveProperty('draft');
    expect(s.notices).toEqual([
      { type: 'initiative_marked', person: Z, hour: '2026-12-12T11', eventId: id, hint: false },
    ]);
  });

  it('is idempotent per person and hour', () => {
    const s = setup();
    const a = s.initiative.submit(Z, '2026-12-12T11');
    expect(s.initiative.submit(Z, '2026-12-12T11')).toBe(a);
    expect(s.initiative.submit(Z, '2026-12-12T12')).not.toBe(a);
    expect(s.initiative.submit(J, '2026-12-12T11')).not.toBe(a);
    expect(s.seen).toHaveLength(3);
  });

  it('a topic hint is added, but only when the recipient may see what it was written from', () => {
    const s = setup();
    s.initiative.submit(Z, 'h1', { text: 'the JWST exomoon paper', visibility: PUBLIC });
    s.initiative.submit(Z, 'h2', { text: 'what Taylor told me', visibility: privateTo(J) });
    expect(s.seen[0]?.meta).toMatchObject({
      draft: 'the JWST exomoon paper',
      reason: INITIATIVE_REASON,
    });
    // The request still goes, without the hint: the background run cannot cancel it.
    expect(s.seen[1]?.meta).toMatchObject({ reason: INITIATIVE_REASON, initiative: true });
    expect(s.seen[1]?.meta).not.toHaveProperty('draft');
    expect(s.notices.map((n) => n.hint)).toEqual([true, false]);
  });
});
