import { createFakeClock, createLogTee, createLogger } from '@yuki/kernel';
import { describe, expect, it } from 'vitest';
import { createLogStore, createNaploRepository, migrate, openDatabase } from '../src/index.js';

function setup() {
  const clock = createFakeClock('2026-12-12T10:00:00Z');
  const store = createLogStore(openDatabase(':memory:'), { clock });
  const tee = createLogTee({ write: () => undefined });
  tee.attach((l) => {
    store.appendLine(l);
  });
  const logger = createLogger({ level: 'debug', destination: tee });
  return { clock, store, logger };
}

describe('log store', () => {
  it('stores structured fields with indexes for module, lane, run and event', () => {
    const s = setup();
    s.logger
      .child({ module: 'runner' })
      .info({ run_id: 'R1', lane: 'discord:ch:1', event_id: 'E1', chars: 5 }, 'reply delivered');
    const [e] = s.store.query({}, 10);
    expect(e).toMatchObject({
      level: 'info',
      module: 'runner',
      runId: 'R1',
      lane: 'discord:ch:1',
      eventId: 'E1',
      msg: 'reply delivered',
      fields: { chars: 5 },
    });
    expect(
      s.store.query({ module: 'runner', runId: 'R1', level: 'info', q: 'REPLY' }, 10),
    ).toHaveLength(1);
    expect(s.store.query({ level: 'warn' }, 10)).toHaveLength(0);
  });

  it('keeps secrets redacted', () => {
    const s = setup();
    s.logger.info(
      {
        api_key: 'sk-or-v1-abcdefghijklmnopqrstuvwxyz',
        note: 'token sk-ant-abcdefghijklmnopqrstu',
      },
      'with secrets',
    );
    const raw = JSON.stringify(s.store.query({}, 10));
    expect(raw).not.toContain('sk-or-v1-abc');
    expect(raw).not.toContain('sk-ant-abc');
    expect(raw).toContain('[REDACTED]');
  });

  it('tails after an id and prunes by retention', () => {
    const s = setup();
    s.store.appendLine('{"level":"info","time":"2026-11-20T10:00:00.000Z","msg":"old"}');
    s.store.appendLine('{"level":30,"time":1797069600000,"msg":"new"}');
    const first = s.store.query({}, 10).at(-1)?.id ?? 0;
    expect(s.store.tail({ afterId: first }, 10).map((e) => e.msg)).toEqual(['new']);
    expect(s.store.prune(14)).toBe(1);
    expect(s.store.query({}, 10).map((e) => [e.msg, e.level])).toEqual([['new', 'info']]);
  });

  it('ignores lines that are not log events', () => {
    const s = setup();
    s.store.appendLine('not json');
    s.store.appendLine('{"no":"level"}');
    expect(s.store.lastId()).toBe(0);
  });
});

describe('activity log entries', () => {
  it('stores redacted lines and prunes them', () => {
    const clock = createFakeClock('2026-12-12T10:00:00Z');
    const db = openDatabase(':memory:');
    migrate(db, { clock });
    const activityLog = createNaploRepository(db, { clock });
    activityLog.append({
      category: 'alert',
      type: 'x',
      lane: null,
      runId: 'R1',
      text: 'key sk-or-v1-abcdefghijklmnopqrstuvwxyz',
      link: null,
    });
    expect(activityLog.query({ runId: 'R1' }, 5)[0]?.text).toBe('key [REDACTED]');
    clock.advance(15 * 86_400_000);
    expect(activityLog.prune(14)).toBe(1);
  });
});
