import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createFakeClock,
  createIdGenerator,
  createNullLogger,
  flushMicrotasks,
  unwrap,
} from '@yuki/kernel';
import { createEventBus, createEventFactory, type YukiEvent } from '@yuki/events';
import {
  PUBLIC,
  createAttachmentRepository,
  createPersonRepository,
  createSqliteEventStore,
  migrate,
  openDatabase,
  privateTo,
} from '@yuki/memory';
import type { OutputGuard } from '@yuki/outputs';
import { describe, expect, it } from 'vitest';
import {
  AdapterConfigError,
  RateLimitedError,
  createDiscordAdapter,
  createPresenceStore,
  type DiscordNotice,
} from '../src/index.js';
import { BOT_ID, createFakeGateway } from './fake-gateway.js';

const OWNER_ID = '1000000000000000001';
const TAYLOR_ID = '222222222222222222';
const STRANGER_ID = '999999999999999999';
const PUBLIC_CH = '300000000000000001';
const PRIVATE_CH = '300000000000000002';
const passGuard: OutputGuard = { check: () => ({ ok: true }) };

function setup(
  opts: {
    guard?: OutputGuard | undefined;
    publicChannel?: boolean;
    voiceCommand?: (userId: string, text: string) => Promise<string | null | undefined>;
  } = {},
) {
  const presence = createPresenceStore();
  const clock = createFakeClock('2026-12-11T09:00:00Z');
  const ids = createIdGenerator({ clock });
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  const logger = createNullLogger();
  const bus = createEventBus({ store: createSqliteEventStore(db), logger });
  const published: YukiEvent[] = [];
  bus.subscribe('probe', (e) => {
    published.push(e);
    return undefined;
  });
  const fake = createFakeGateway();
  const notices: DiscordNotice[] = [];
  const dataDir = mkdtempSync(join(tmpdir(), 'yuki-data-'));
  const persons = createPersonRepository(db, { clock });
  const attachments = createAttachmentRepository(db, { clock });
  const typing: [string, string][] = [];
  const redirected = new Set<string>();
  const adapter = createDiscordAdapter({
    config: {
      timezone: 'Europe/Budapest',
      owner: { person_id: `discord:${OWNER_ID}`, display_name: 'Morgan' },
      perception: {
        max_image_bytes: 1000,
        allowed_mime: ['image/png', 'image/jpeg'],
        max_images_per_turn: 2,
        retention_days: 30,
      },
      discord: {
        dm: {
          allowed: 'allowlist',
          allowlist: [TAYLOR_ID],
          redirect_lines: ['Come say hi in {channel}.'],
          redirect_channel_id: PUBLIC_CH,
        },
        channels: [
          ...(opts.publicChannel === false
            ? []
            : [
                {
                  id: PUBLIC_CH,
                  visibility: 'public' as const,
                  require_mention: true,
                  conversation: {
                    mode: 'addressed' as const,
                    aliases: [],
                    active_window_minutes: 15,
                    min_gap_seconds: 45,
                    max_turns_per_10min: 4,
                    lull_after_seconds: 120,
                    fairness_last_turns: 3,
                  },
                  proactive: {
                    enabled: false,
                    after_silence_minutes: 120,
                    min_gap_minutes: 180,
                    max_per_day: 3,
                    probability: 0.3,
                    continuation_after_minutes: 45,
                  },
                },
              ]),
          {
            id: PRIVATE_CH,
            visibility: 'private' as const,
            audience: [`discord:${OWNER_ID}`, `discord:${TAYLOR_ID}`],
            require_mention: false,
            conversation: {
              mode: 'addressed' as const,
              aliases: [],
              active_window_minutes: 15,
              min_gap_seconds: 45,
              max_turns_per_10min: 4,
              lull_after_seconds: 120,
              fairness_last_turns: 3,
            },
            proactive: {
              enabled: false,
              after_silence_minutes: 120,
              min_gap_minutes: 180,
              max_per_day: 3,
              probability: 0.3,
              continuation_after_minutes: 45,
            },
          },
        ],
      },
      paths: { data_dir: dataDir },
    },
    gateway: fake.gateway,
    persons,
    attachments,
    events: createEventFactory({ clock, ids, timezone: 'Europe/Budapest' }),
    clock,
    ids,
    logger,
    guard: 'guard' in opts ? opts.guard : passGuard,
    notify: (n) => notices.push(n),
    onTyping: (lane, person) => typing.push([lane, person]),
    ...(opts.voiceCommand ? { voiceCommand: opts.voiceCommand } : {}),
    // Her media folder, faked: one picture exists.
    readPicture: (path: string) =>
      path === 'media/2027-01-01-aaaaaaaaaaaa.png'
        ? { ok: true as const, value: { bytes: Buffer.from([1, 2, 3]), name: 'lamp.png' } }
        : { ok: false as const, error: { message: 'no such picture' } },
    // Once a day per person, as the daemon's table keeps it.
    presence,
    redirectDue: (id) => {
      if (redirected.has(id)) return false;
      redirected.add(id);
      return true;
    },
  });
  const settle = async () => {
    await flushMicrotasks();
    await bus.drain();
  };
  return {
    clock,
    db,
    bus,
    adapter,
    fake,
    published,
    notices,
    settle,
    dataDir,
    typing,
    presence,
    persons,
  };
}

describe('Discord adapter: !voice', () => {
  it('a voice command is answered and never published; someone not allowed gets no answer', async () => {
    const asked: [string, string][] = [];
    const s = setup({
      voiceCommand: (userId, text) => {
        asked.push([userId, text]);
        return Promise.resolve(userId === OWNER_ID ? 'Joined the voice channel lounge.' : null);
      },
    });
    await s.adapter.start(s.bus);
    s.fake.emit(s.fake.message({ authorId: OWNER_ID, name: 'Morgan', content: '!voice join' }));
    s.fake.emit(
      s.fake.message({
        authorId: STRANGER_ID,
        isDm: false,
        channelId: PUBLIC_CH,
        content: '!voice join',
      }),
    );
    await s.settle();
    expect(asked).toEqual([
      [OWNER_ID, '!voice join'],
      [STRANGER_ID, '!voice join'],
    ]);
    expect(s.published).toHaveLength(0);
    expect(s.fake.sent.map((m) => m.content)).toEqual(['Joined the voice channel lounge.']);
  });
});

describe('Discord adapter: incoming', () => {
  it('a DM becomes a private, addressed event of the right person', async () => {
    const s = setup();
    await s.adapter.start(s.bus);
    s.fake.emit(s.fake.message({ authorId: OWNER_ID, name: 'Morgan', content: 'szia yuki' }));
    await s.settle();
    expect(s.published).toMatchObject([
      {
        kind: 'message',
        source: 'discord_dm',
        channel: `discord:dm:${OWNER_ID}`,
        person: { id: `discord:${OWNER_ID}`, name: 'Morgan' },
        text: 'szia yuki',
        addressed: true,
        visibility: privateTo(`discord:${OWNER_ID}`),
      },
    ]);
  });

  it('a mention in a public channel is an addressed public event; other messages are unaddressed', async () => {
    const s = setup();
    await s.adapter.start(s.bus);
    s.fake.emit(
      s.fake.message({
        authorId: TAYLOR_ID,
        isDm: false,
        channelId: PUBLIC_CH,
        content: `<@${BOT_ID}> hello`,
        mentionsBot: true,
      }),
    );
    s.fake.emit(
      s.fake.message({
        authorId: TAYLOR_ID,
        isDm: false,
        channelId: PUBLIC_CH,
        content: 'just chatting',
      }),
    );
    s.fake.emit(
      s.fake.message({
        authorId: TAYLOR_ID,
        isDm: false,
        channelId: PUBLIC_CH,
        content: 'reply',
        replyToBot: true,
        replyToMessageId: '1',
      }),
    );
    await s.settle();
    expect(s.published.map((e) => [e.channel, e.text, e.addressed, e.visibility])).toEqual([
      [`discord:ch:${PUBLIC_CH}`, '@Yuki hello', true, PUBLIC],
      [`discord:ch:${PUBLIC_CH}`, 'just chatting', false, PUBLIC],
      [`discord:ch:${PUBLIC_CH}`, 'reply', true, PUBLIC],
    ]);
  });

  it('private channels carry their audience; require_mention: false addresses every message', async () => {
    const s = setup();
    await s.adapter.start(s.bus);
    s.fake.emit(
      s.fake.message({ authorId: TAYLOR_ID, isDm: false, channelId: PRIVATE_CH, content: 'hi' }),
    );
    await s.settle();
    expect(s.published[0]).toMatchObject({
      addressed: true,
      visibility: privateTo(`discord:${OWNER_ID}`, `discord:${TAYLOR_ID}`),
    });
  });

  it('ignores unconfigured channels, bots and empty messages', async () => {
    const s = setup();
    await s.adapter.start(s.bus);
    s.fake.emit(
      s.fake.message({
        authorId: TAYLOR_ID,
        isDm: false,
        channelId: '300000000000000099',
        content: 'elsewhere',
      }),
    );
    s.fake.emit({
      ...s.fake.message({ authorId: '123456789', content: 'beep' }),
      author: { id: '123456789', displayName: 'Bot', bot: true },
    });
    s.fake.emit(s.fake.message({ authorId: OWNER_ID, content: '   ' }));
    await s.settle();
    expect(s.published).toEqual([]);
  });

  it('a DM from someone not allowed never reaches the bus or memory: one redirect line a day, nothing stored', async () => {
    const s = setup();
    await s.adapter.start(s.bus);
    s.fake.files.set('https://cdn.discordapp.com/x.png', Buffer.from('img'));
    const dm = (content: string) =>
      s.fake.message({
        authorId: STRANGER_ID,
        content,
        attachments: [
          {
            name: 'x.png',
            contentType: 'image/png',
            size: 3,
            url: 'https://cdn.discordapp.com/x.png',
          },
        ],
      });
    s.fake.emit(dm('hey'));
    await s.settle();
    s.fake.emit(dm('hello??'));
    await s.settle();
    expect(s.published).toEqual([]);
    expect(s.fake.sent).toEqual([
      expect.objectContaining({
        target: { kind: 'dm', userId: STRANGER_ID },
        content: `Come say hi in <#${PUBLIC_CH}>.`,
      }),
    ]);
    expect(s.notices.filter((n) => n.type === 'dm_not_allowed')).toHaveLength(2);
    // No person, no event text, no file.
    expect(s.db.prepare('SELECT count(*) AS n FROM persons').get()).toEqual({ n: 0 });
    expect(JSON.stringify(s.db.prepare('SELECT * FROM events').all())).not.toContain('hey');
    expect(readdirSync(s.dataDir)).not.toContain('attachments');
  });
});

describe('Discord adapter: typing', () => {
  it('forwards typing in DMs of allowed people and in configured channels only', async () => {
    const s = setup();
    await s.adapter.start(s.bus);
    const t = (channelId: string, isDm: boolean, id: string, bot = false) => {
      s.fake.typingStart({ channelId, isDm, user: { id, bot } });
    };
    t('dm-1', true, OWNER_ID);
    t('dm-2', true, STRANGER_ID); // not allowed
    t(PUBLIC_CH, false, TAYLOR_ID);
    t('300000000000000099', false, TAYLOR_ID); // not configured
    t(PUBLIC_CH, false, '555', true); // a bot
    expect(s.typing).toEqual([
      [`discord:dm:${OWNER_ID}`, `discord:${OWNER_ID}`],
      [`discord:ch:${PUBLIC_CH}`, `discord:${TAYLOR_ID}`],
    ]);
  });
});

describe('Discord adapter: attachments', () => {
  it('stores images within limits by hash with the event visibility; others become notes', async () => {
    const s = setup();
    await s.adapter.start(s.bus);
    const png = Buffer.from('png-bytes');
    s.fake.files.set('https://cdn.discordapp.com/a.png', png);
    s.fake.emit(
      s.fake.message({
        authorId: OWNER_ID,
        content: '',
        attachments: [
          {
            name: 'a.png',
            contentType: 'image/png',
            size: png.length,
            url: 'https://cdn.discordapp.com/a.png',
          },
          {
            name: 'huge.jpg',
            contentType: 'image/jpeg',
            size: 5000,
            url: 'https://cdn.discordapp.com/huge.jpg',
          },
          {
            name: 'report.pdf',
            contentType: 'application/pdf',
            size: 100,
            url: 'https://cdn.discordapp.com/r.pdf',
          },
        ],
      }),
    );
    await s.settle();
    const e = s.published[0];
    expect(e?.text).toBeUndefined(); // image-only message is still a valid event
    expect(e?.attachments).toHaveLength(1);
    const a = e?.attachments[0];
    expect(a).toMatchObject({ kind: 'image', mime: 'image/png', bytes: png.length });
    expect(a?.storagePath).toBe(join(s.dataDir, 'attachments', a?.sha256 ?? ''));
    expect(readFileSync(a?.storagePath ?? '')).toEqual(png);
    expect(e?.kind === 'message' && e.meta.attachmentNotes).toEqual([
      '[image too large: huge.jpg]',
      '[file: report.pdf, not read]',
    ]);
    const rows = s.db
      .prepare<[], { sha256: string; visibility_json: string }>(
        'SELECT sha256, visibility_json FROM attachments',
      )
      .all();
    expect(rows).toEqual([
      { sha256: a?.sha256, visibility_json: JSON.stringify(privateTo(`discord:${OWNER_ID}`)) },
    ]);
  });
});

describe('Discord adapter: reactions', () => {
  it('publishes reactions on Yuki messages only', async () => {
    const s = setup();
    await s.adapter.start(s.bus);
    const user = { id: OWNER_ID, displayName: 'Morgan', bot: false };
    s.fake.react({
      messageId: '1',
      channelId: 'x',
      isDm: true,
      user,
      emoji: '❤️',
      removed: false,
      onBotMessage: true,
    });
    s.fake.react({
      messageId: '2',
      channelId: 'x',
      isDm: true,
      user,
      emoji: '👎',
      removed: false,
      onBotMessage: false,
    });
    await s.settle();
    expect(s.published).toMatchObject([
      { kind: 'reaction', meta: { emoji: '❤️', targetPlatformMessageId: '1', removed: false } },
    ]);
  });
});

describe('Discord sink', () => {
  it('sends her pictures with the last piece of text and says which went', async () => {
    const s = setup();
    await s.adapter.start(s.bus);
    const text = `${'a'.repeat(1500)}.\n\n${'b'.repeat(1500)}.`;
    const r = await s.adapter.sink().deliver({
      runId: 'r',
      channel: `discord:dm:${OWNER_ID}`,
      audience: privateTo(`discord:${OWNER_ID}`),
      text,
      attachments: ['media/2027-01-01-aaaaaaaaaaaa.png', 'media/2027-01-01-missing00000.png'],
    });
    // The one that cannot be read stays behind; the message still goes.
    expect(r.ok && r.value.attached).toEqual(['media/2027-01-01-aaaaaaaaaaaa.png']);
    expect(s.fake.sent.map((m) => m.files)).toEqual([undefined, ['lamp.png']]);
  });

  it('without pictures nothing is reported as attached', async () => {
    const s = setup();
    await s.adapter.start(s.bus);
    const r = await s.adapter.sink().deliver({
      runId: 'r',
      channel: `discord:dm:${OWNER_ID}`,
      audience: privateTo(`discord:${OWNER_ID}`),
      text: 'hi',
      attachments: ['media/2027-01-01-missing00000.png'],
    });
    expect(r.ok && r.value.attached).toBeUndefined();
    expect(s.fake.sent.map((m) => m.files)).toEqual([undefined]);
  });

  it('splits replies over 2000 characters and sends them in order', async () => {
    const s = setup();
    await s.adapter.start(s.bus);
    const text = `${'a'.repeat(1500)}.\n\n${'b'.repeat(1500)}.`;
    const r = await s.adapter.sink().deliver({
      runId: 'r',
      channel: `discord:dm:${OWNER_ID}`,
      audience: privateTo(`discord:${OWNER_ID}`),
      text,
    });
    expect(r.ok && r.value.platformMessageIds).toHaveLength(2);
    expect(s.fake.sent.map((m) => [m.target, m.content.length])).toEqual([
      [{ kind: 'dm', userId: OWNER_ID }, 1501],
      [{ kind: 'dm', userId: OWNER_ID }, 1501],
    ]);
  });

  it('waits out rate limits on the injected clock', async () => {
    const s = setup();
    await s.adapter.start(s.bus);
    s.fake.failures.push(new RateLimitedError(2000));
    const p = s.adapter.sink().deliver({
      runId: 'r',
      channel: `discord:dm:${OWNER_ID}`,
      audience: privateTo(`discord:${OWNER_ID}`),
      text: 'hi',
    });
    await s.clock.advanceAsync(1999);
    expect(s.fake.sent).toHaveLength(0);
    await s.clock.advanceAsync(1);
    expect((await p).ok).toBe(true);
    expect(s.fake.sent.map((m) => m.content)).toEqual(['hi']);
  });

  it('reports other send failures', async () => {
    const s = setup();
    await s.adapter.start(s.bus);
    s.fake.failures.push(new Error('Missing Access'));
    const r = await s.adapter
      .sink()
      .deliver({ runId: 'r', channel: `discord:ch:${PUBLIC_CH}`, audience: PUBLIC, text: 'hi' });
    expect(r.ok ? '' : r.error.code).toBe('send_failed');
    expect(s.notices).toContainEqual({
      type: 'send_failed',
      channel: `discord:ch:${PUBLIC_CH}`,
      error: 'Missing Access',
    });
  });

  it('threads public replies to the message that was answered', async () => {
    const s = setup();
    await s.adapter.start(s.bus);
    const m = s.fake.message({
      authorId: TAYLOR_ID,
      isDm: false,
      channelId: PUBLIC_CH,
      content: 'hey',
      mentionsBot: true,
    });
    s.fake.emit(m);
    await s.settle();
    await s.adapter.sink().deliver({
      runId: 'r',
      channel: `discord:ch:${PUBLIC_CH}`,
      audience: PUBLIC,
      text: 'hi!',
      replyToEventId: s.published[0]?.id ?? '',
    });
    expect(s.fake.sent[0]?.replyTo).toBe(m.id);
  });

  it('refreshes the typing indicator until stopped', async () => {
    const s = setup();
    await s.adapter.start(s.bus);
    const stop = s.adapter.sink().typing(`discord:dm:${OWNER_ID}`);
    await s.clock.advanceAsync(16_000);
    stop();
    await s.clock.advanceAsync(30_000);
    expect(s.fake.typing).toHaveLength(3);
  });
});

describe('public channels need the output guard', () => {
  it('refuses to start with a public channel and no guard', async () => {
    const s = setup({ guard: undefined });
    await expect(s.adapter.start(s.bus)).rejects.toBeInstanceOf(AdapterConfigError);
  });

  it('starts without a guard when only private channels are configured, but never sends public output', async () => {
    const s = setup({ guard: undefined, publicChannel: false });
    await s.adapter.start(s.bus);
    const r = await s.adapter
      .sink()
      .deliver({ runId: 'r', channel: `discord:ch:${PUBLIC_CH}`, audience: PUBLIC, text: 'x' });
    expect(r.ok ? '' : r.error.code).toBe('no_guard');
    expect(s.fake.sent).toEqual([]);
  });
});

describe('Discord adapter: presence', () => {
  it('keeps presence in memory without times; !presence off stops it, with a fixed reply and nothing published', async () => {
    const s = setup();
    await s.adapter.start(s.bus);
    s.fake.presence(TAYLOR_ID, [{ type: 'playing', name: 'Stardew Valley' }]);
    expect(s.presence.describe(`discord:${TAYLOR_ID}`)).toBe('playing Stardew Valley');
    s.fake.emit(
      s.fake.message({ authorId: TAYLOR_ID, content: '!presence off', channelId: PUBLIC_CH }),
    );
    await s.settle();
    expect(s.published).toEqual([]);
    expect(s.presence.describe(`discord:${TAYLOR_ID}`)).toBeUndefined();
    expect(s.fake.sent.at(-1)?.content).toContain('will not look');
    expect(s.notices).toContainEqual({
      type: 'presence_setting',
      person: `discord:${TAYLOR_ID}`,
      value: 'off',
    });
    s.fake.presence(TAYLOR_ID, [
      { type: 'listening', name: 'Spotify', details: 'Nocturne', state: 'Morgan' },
    ]);
    expect(s.presence.describe(`discord:${TAYLOR_ID}`)).toBeUndefined();
    // Even from someone who may not DM her.
    s.fake.emit(s.fake.message({ authorId: STRANGER_ID, content: '!presence off' }));
    await s.settle();
    expect(s.persons.get(`discord:${STRANGER_ID}`)?.settings.presence).toBe('off');
  });

  it('a repeated or rapid !presence gets no reply, but an opt-out always takes effect', async () => {
    const s = setup();
    await s.adapter.start(s.bus);
    const say = async (content: string) => {
      s.fake.emit(s.fake.message({ authorId: TAYLOR_ID, content, channelId: PUBLIC_CH }));
      await s.settle();
    };
    await say('!presence off');
    const sent = s.fake.sent.length;
    await say('!presence off');
    expect(s.fake.sent.length).toBe(sent);
    // Within a minute: no confirmation for turning it on…
    await say('!presence on');
    expect(s.fake.sent.length).toBe(sent);
    // …and a later opt-out still applies at once.
    s.fake.presence(TAYLOR_ID, [{ type: 'playing', name: 'Stardew Valley' }]);
    await say('!presence off');
    expect(s.persons.get(`discord:${TAYLOR_ID}`)?.settings.presence).toBe('off');
    expect(s.presence.describe(`discord:${TAYLOR_ID}`)).toBeUndefined();
  });
});
