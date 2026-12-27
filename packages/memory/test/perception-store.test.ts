import { describe, expect, it } from 'vitest';
import { createEventFactory, createEventBus } from '@yuki/events';
import { createNullLogger, unwrap } from '@yuki/kernel';
import {
  PUBLIC,
  createAttachmentRepository,
  createMindRepository,
  createFeedbackRepository,
  createPrivateTextSource,
  createSqliteEventStore,
  createTaint,
  privateTo,
} from '../src/index.js';
import { TAYLOR, TZ, MORGAN, setupDb } from './helpers.js';

const SHA = 'a'.repeat(64);

function withEvent(visibility = privateTo(MORGAN)) {
  const s = setupDb();
  const bus = createEventBus({ store: createSqliteEventStore(s.db), logger: createNullLogger() });
  const events = createEventFactory({ clock: s.clock, ids: s.ids, timezone: TZ });
  const e = unwrap(
    bus.publish(
      events.make({
        kind: 'message',
        source: 'discord_dm',
        channel: 'discord:dm:1',
        person: { id: MORGAN, name: 'Morgan' },
        addressed: true,
        visibility,
        attachments: [
          {
            id: s.ids(),
            kind: 'image',
            mime: 'image/png',
            bytes: 10,
            sha256: SHA,
            storagePath: `/x/${SHA}`,
          },
        ],
      }),
    ),
  );
  return { ...s, e, attachments: createAttachmentRepository(s.db, { clock: s.clock }) };
}

describe('attachments', () => {
  it('stores attachments with the event visibility and scopes reads', () => {
    const { e, attachments } = withEvent();
    attachments.recordForEvent(e, { retentionDays: 30 });
    attachments.recordForEvent(e, { retentionDays: 30 }); // idempotent
    expect(attachments.forEvent(e.id, privateTo(MORGAN))).toMatchObject([
      { sha256: SHA, visibility: privateTo(MORGAN), expiresAt: '2027-01-10T09:00:00.000Z' },
    ]);
    expect(attachments.forEvent(e.id, PUBLIC)).toEqual([]);
    expect(attachments.forEvent(e.id, privateTo(TAYLOR))).toEqual([]);
  });

  it('caches captions by hash, audience-scoped', () => {
    const { e, attachments } = withEvent();
    attachments.recordForEvent(e, { retentionDays: 30 });
    attachments.setCaption(SHA, 'a cat on a keyboard', 'vision/model');
    expect(attachments.captionFor(SHA, privateTo(MORGAN))).toEqual({
      caption: 'a cat on a keyboard',
      model: 'vision/model',
    });
    expect(attachments.captionFor(SHA, PUBLIC)).toBeUndefined();
  });
});

describe('feedback', () => {
  it('labels, removes and stores corrections only on bad labels', () => {
    const s = setupDb();
    const fb = createFeedbackRepository(s.db, { clock: s.clock, ids: s.ids });
    const session = s.sessions.current('discord:dm:1');
    const { id } = s.messages.append({
      sessionId: session.id,
      role: 'yuki',
      channel: 'discord:dm:1',
      text: 'hi',
      visibility: privateTo(MORGAN),
    });
    fb.add(id, MORGAN, 'good');
    fb.add(id, MORGAN, 'good');
    expect(fb.setCorrection(id, MORGAN, 'hey!')).toBe(false);
    fb.add(id, MORGAN, 'bad');
    expect(fb.setCorrection(id, MORGAN, 'hey!')).toBe(true);
    fb.remove(id, MORGAN, 'good');
    expect(fb.list()).toMatchObject([{ messageId: id, label: 'bad', note: 'hey!' }]);
    s.messages.setPlatformMessageId(id, '42');
    expect(s.messages.refByPlatformId('42')).toEqual({ id, role: 'yuki' });
  });
});

describe('private texts for the output guard', () => {
  it('returns live private memories and recent private messages only', () => {
    const s = setupDb();
    s.memories.write({ kind: 'note', content: 'public note' }, createTaint(PUBLIC));
    const p = unwrap(
      s.memories.write({ kind: 'note', content: 'private note' }, createTaint(privateTo(MORGAN))),
    );
    const gone = unwrap(
      s.memories.write({ kind: 'note', content: 'deleted note' }, createTaint(privateTo(MORGAN))),
    );
    s.memories.softDelete(gone.id);
    const session = s.sessions.current('discord:dm:1');
    s.messages.append({
      sessionId: session.id,
      role: 'user',
      channel: 'discord:dm:1',
      text: 'old dm',
      visibility: privateTo(MORGAN),
    });
    s.clock.advance(31 * 86_400_000);
    const session2 = s.sessions.current('discord:dm:1');
    s.messages.append({
      sessionId: session2.id,
      role: 'user',
      channel: 'discord:dm:1',
      text: 'new dm',
      visibility: privateTo(MORGAN),
    });
    const since = new Date(s.clock.nowMs() - 30 * 86_400_000).toISOString();
    expect(
      createPrivateTextSource(s.db)
        .privateTexts(since)
        .map((t) => t.text)
        .sort(),
    ).toEqual(['new dm', 'private note']);
    expect(p.id).toBeTruthy();
  });

  it('guards her private mind nodes and private thoughts, not public or archived ones', () => {
    const s = setupDb();
    const mind = createMindRepository(s.db, { clock: s.clock, ids: s.ids });
    const node = (title: string, body: string, taint = createTaint(privateTo(MORGAN))) =>
      unwrap(
        mind.createNode(
          { type: 'opinion', title, body, status: 'open', origin: 'conversation' },
          taint,
        ),
      ).id;
    node('private title', 'private body');
    node('public title', 'public body', createTaint(PUBLIC));
    const archived = node('archived title', 'archived body');
    unwrap(
      mind.updateNode(
        archived,
        { status: 'archived' },
        privateTo(MORGAN),
        createTaint(privateTo(MORGAN)),
      ),
    );
    unwrap(mind.addThought({ text: 'private thought' }, createTaint(privateTo(MORGAN))));
    unwrap(mind.addThought({ text: 'public thought' }, createTaint(PUBLIC)));
    const since = new Date(s.clock.nowMs() - 30 * 86_400_000).toISOString();
    expect(
      createPrivateTextSource(s.db)
        .privateTexts(since)
        .map((t) => t.text)
        .sort(),
    ).toEqual(['private thought', 'private title\nprivate body']);
  });
});
