import { createFakeClock, createIdGenerator, unwrap } from '@yuki/kernel';
import { describe, expect, it } from 'vitest';
import {
  createRunAttachmentRepository,
  migrate,
  openDatabase,
  privateTo,
  PUBLIC,
} from '../src/index.js';

describe('run attachments (web_fetch screenshots)', () => {
  it('carry the run taint; a public reader never sees a private screenshot; expired ones are pruned', () => {
    const clock = createFakeClock('2026-12-12T10:00:00Z');
    const db = openDatabase(':memory:');
    unwrap(migrate(db, { clock }));
    const repo = createRunAttachmentRepository(db, { clock, ids: createIdGenerator({ clock }) });
    const owner = 'discord:1';
    const priv = repo.record({
      runId: 'R1',
      kind: 'screenshot',
      mime: 'image/png',
      bytes: 10,
      sha256: 'a',
      storagePath: '/x/a.png',
      visibility: privateTo(owner),
      retentionDays: 1,
    });
    repo.setCaption(priv.id, 'a chart', 'fake/vision');
    expect(repo.forRun('R1', PUBLIC)).toEqual([]);
    expect(repo.forRun('R1', privateTo(owner))).toMatchObject([
      { caption: 'a chart', visibility: privateTo(owner) },
    ]);
    clock.advance(2 * 86_400_000);
    expect(repo.pruneExpired()).toEqual(['/x/a.png']);
    expect(repo.forRun('R1', privateTo(owner))).toEqual([]);
  });
});
