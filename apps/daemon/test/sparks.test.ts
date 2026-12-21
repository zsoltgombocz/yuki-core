import { createFakeClock, createNullLogger, ok, unwrap } from '@yuki/kernel';
import type { EventHandler, YukiEvent } from '@yuki/events';
import type { LlmProvider } from '@yuki/llm';
import { PUBLIC, migrate, openDatabase, privateTo } from '@yuki/memory';
import type { MindLoop } from '@yuki/slowloop';
import { describe, expect, it } from 'vitest';
import { startSparkDetector } from '../src/sparks.js';

const DM = 'discord:dm-1';

function setup(reaction = 'upset') {
  const clock = createFakeClock('2026-12-21T10:00:00.000Z');
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  db.prepare(
    "INSERT INTO sessions (id, channel, day, started_at) VALUES ('S', ?, '2026-12-21', '2026-12-21T09:00:00.000Z')",
  ).run(DM);
  const msg = db.prepare(
    "INSERT INTO messages (id, session_id, ts, role, person_id, channel, text, visibility_json, run_id) VALUES (?, 'S', ?, ?, ?, ?, 'x', '{}', ?)",
  );
  const run = db.prepare(
    "INSERT INTO runs (id, kind, started_at, taint_json) VALUES (?, ?, '2026-12-21T09:00:00.000Z', '{}')",
  );
  let handler: EventHandler | undefined;
  const sparks: Parameters<MindLoop['spark']>[0][] = [];
  const asked: string[] = [];
  const llm: LlmProvider = {
    complete: (req) => {
      asked.push(JSON.stringify(req.messages));
      return Promise.resolve(
        ok({
          content: JSON.stringify({ reaction }),
          toolCalls: [],
          usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
          costUsd: 0,
          model: 'fake',
          latencyMs: 0,
          finishReason: 'stop' as const,
        }),
      );
    },
    stream: () => ({
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.resolve({ done: true as const, value: undefined }),
      }),
    }),
  };
  startSparkDetector({
    bus: {
      subscribe: (_name, h) => {
        handler = h;
        return () => undefined;
      },
    },
    db,
    llm,
    spark: (x) => {
      sparks.push(x);
      return 'SP';
    },
    nameOf: () => 'Taylor',
    logger: createNullLogger(),
  });
  const send = async (ts: string, person = 'discord:2', visibility = privateTo('discord:2')) => {
    const event = {
      id: '01MA0000000000000000000000',
      ts,
      kind: 'message',
      source: 'discord_dm',
      channel: DM,
      person: { id: person, platformId: person, displayName: 'Taylor' },
      text: 'oh! I did not expect that',
      addressed: true,
      visibility,
      attachments: [],
      meta: {},
    } as unknown as YukiEvent;
    await handler?.(event, { attempt: 1 } as never);
  };
  return { msg, run, sparks, asked, send };
}

describe('the spark detector', () => {
  it('a first message from someone is a spark with that message’s label', async () => {
    const s = setup();
    await s.send('2026-12-21T10:00:00.000Z');
    expect(s.sparks).toEqual([
      {
        kind: 'new_person',
        text: 'Taylor wrote for the first time',
        strength: 0.5,
        audience: privateTo('discord:2'),
        personId: 'discord:2',
      },
    ]);
    s.msg.run('M1', '2026-12-21T10:00:00.000Z', 'user', 'discord:2', DM, null);
    await s.send('2026-12-21T10:05:00.000Z');
    expect(s.sparks).toHaveLength(1);
  });

  it('only the first answer to a message she started on her own is classified', async () => {
    const s = setup('upset');
    s.msg.run('M0', '2026-12-21T08:00:00.000Z', 'user', 'discord:2', DM, null);
    s.run.run('RP', 'proactive');
    s.msg.run('M1', '2026-12-21T09:30:00.000Z', 'yuki', null, DM, 'RP');
    await s.send('2026-12-21T10:00:00.000Z');
    expect(s.sparks).toEqual([
      {
        kind: 'reaction',
        text: 'Taylor was upset by the message I wrote to them',
        strength: 0.75,
        audience: privateTo('discord:2'),
        personId: 'discord:2',
      },
    ]);
    s.msg.run('M2', '2026-12-21T10:00:00.000Z', 'user', 'discord:2', DM, null);
    await s.send('2026-12-21T10:02:00.000Z');
    expect(s.asked).toHaveLength(1);
  });

  it('an answer to an ordinary reply is never classified', async () => {
    const s = setup();
    s.msg.run('M0', '2026-12-21T08:00:00.000Z', 'user', 'discord:2', DM, null);
    s.run.run('RC', 'chat');
    s.msg.run('M1', '2026-12-21T09:30:00.000Z', 'yuki', null, DM, 'RC');
    await s.send('2026-12-21T10:00:00.000Z', 'discord:2', PUBLIC);
    expect(s.asked).toEqual([]);
    expect(s.sparks).toEqual([]);
  });
});
