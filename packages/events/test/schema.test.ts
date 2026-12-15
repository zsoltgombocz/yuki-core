import { describe, expect, it } from 'vitest';
import { EVENT_KINDS, eventSchemas, validateEvent } from '../src/index.js';
import { TAYLOR, OWNER, makeFactory, validDrafts } from './fixtures.js';

describe('event schemas', () => {
  const { make, ids } = makeFactory();
  const drafts = validDrafts(ids());

  it('has a schema for every kind', () => {
    expect(Object.keys(eventSchemas).sort()).toEqual([...EVENT_KINDS].sort());
  });

  it.each(EVENT_KINDS)('accepts a valid %s event', (kind) => {
    const r = validateEvent(make(drafts[kind]));
    expect(r.ok ? r.value.kind : r.error.message).toBe(kind);
  });

  it('fills attachments and timestamps with offsets', () => {
    const r = validateEvent(make(drafts.message));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.attachments).toEqual([]);
    expect(r.value.ts).toBe('2026-12-11T10:00:00.000+01:00');
  });

  const reject = (input: unknown, reason: RegExp): void => {
    const r = validateEvent(input);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toMatch(reason);
  };

  it('rejects an unknown kind', () => {
    reject({ ...make(drafts.system), kind: 'telepathy' }, /kind/);
  });

  it('rejects a message without a person', () => {
    const { person: _p, ...rest } = make(drafts.message) as Record<string, unknown>;
    reject(rest, /person/);
  });

  it('rejects an empty message', () => {
    reject({ ...make(drafts.message), text: '  ' }, /text: a message needs text or attachments/);
  });

  it('accepts an image-only message', () => {
    const attachment = {
      id: ids(),
      kind: 'image',
      mime: 'image/png',
      bytes: 10,
      sha256: 'a'.repeat(64),
      storagePath: '/var/lib/yuki/attachments/aaa',
    };
    const r = validateEvent({
      ...make(drafts.message),
      text: undefined,
      attachments: [attachment],
    });
    expect(r.ok).toBe(true);
  });

  it('rejects a private visibility with an empty audience', () => {
    reject({ ...make(drafts.message), visibility: { kind: 'private', audience: [] } }, /audience/);
  });

  it('rejects a timestamp without offset', () => {
    reject({ ...make(drafts.message), ts: '2026-12-11T10:00:00' }, /ts/);
  });

  it('rejects a requested reminder without requested_by', () => {
    const e = make(drafts.proactive_request);
    reject({ ...e, meta: { person: OWNER.id, reason: 'x', origin: 'requested' } }, /requested_by/);
  });

  it('rejects proactive requests from external sources', () => {
    reject({ ...make(drafts.proactive_request), source: 'discord_dm' }, /source/);
  });

  it('rejects enrichment without causation', () => {
    const { causation: _c, ...rest } = make(drafts.enrichment_ready) as Record<string, unknown>;
    reject(rest, /causation/);
  });

  it('rejects unknown owner commands', () => {
    reject(
      { ...make(drafts.owner_command), meta: { name: 'selfdestruct', via: 'discord' } },
      /meta\.name/,
    );
  });

  it('rejects malformed person ids', () => {
    reject({ ...make(drafts.message), person: { ...TAYLOR, id: 'taylor' } }, /person\.id/);
  });

  it('rejects unknown top-level fields', () => {
    reject({ ...make(drafts.message), visibilityOverride: 'public' }, /visibilityOverride/);
  });
});
