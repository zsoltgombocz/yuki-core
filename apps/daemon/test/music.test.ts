import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createFakeClock,
  createNullLogger,
  flushMicrotasks,
  loadConfig,
  createIdGenerator,
  unwrap,
  type Config,
  type Secrets,
} from '@yuki/kernel';
import { createFakeLlm } from '@yuki/llm';
import {
  PUBLIC,
  createMindStore,
  createToolCallRepository,
  migrate,
  openDatabase,
  privateTo,
} from '@yuki/memory';
import type { DiscordGateway, PresenceActivity } from '@yuki/adapters-discord';
import { createDaemon } from '../src/index.js';
import { createMusic } from '../src/music.js';

const noSecrets: Secrets = {
  discordToken: undefined,
  llmApiKey: undefined,
  webSearchApiKey: undefined,
  apiToken: undefined,
};

const REPO = join(import.meta.dirname, '..', '..', '..');
const OWNER_ID = '1000000000000000001';
const OWNER = `discord:${OWNER_ID}`;
const TAYLOR_ID = '222222222222222222';
const API_TOKEN = 'music-token-0123456789-abcdefghijklmnop';

function gateway() {
  let onPresence:
    ((p: { userId: string; bot: boolean; activities: PresenceActivity[] }) => void) | undefined;
  const g: DiscordGateway = {
    login: () => Promise.resolve('900000000000000001'),
    destroy: () => Promise.resolve(),
    onMessage: () => undefined,
    onReaction: () => undefined,
    onTyping: () => undefined,
    onPresence: (h) => (onPresence = h),
    send: () => Promise.resolve('700000000000000001'),
    typing: () => Promise.resolve(),
    download: () => Promise.reject(new Error('404')),
  };
  return {
    g,
    presence: (userId: string, activities: PresenceActivity[]) =>
      onPresence?.({ userId, bot: false, activities }),
  };
}

function setup(opts: { key?: string; quietAllDay?: boolean } = {}) {
  const base = unwrap(loadConfig(join(REPO, 'config', 'dev.yaml'), { env: {} })).config;
  const dataDir = mkdtempSync(join(tmpdir(), 'yuki-music-'));
  const config: Config = {
    ...base,
    discord: {
      ...base.discord,
      enabled: true,
      channels: [],
      presence: { ...base.discord.presence, enabled: true },
    },
    orchestrator: {
      ...base.orchestrator,
      quiet_hours: opts.quietAllDay
        ? { start: '00:00', end: '23:59' }
        : { start: '03:00', end: '04:00' },
    },
    music: { ...base.music, enabled: true, lastfm_user: 'owner_fm' },
    paths: { ...base.paths, data_dir: dataDir, workspace_dir: join(dataDir, 'ws') },
    observability: {
      ...base.observability,
      api: { ...base.observability.api, enabled: true, host: '127.0.0.1', port: 0 },
    },
  };
  const clock = createFakeClock('2026-12-27T19:00:00.000Z');
  const urls: string[] = [];
  const answer = { body: {} as unknown };
  const musicFetch: typeof fetch = (u) => {
    urls.push(u instanceof URL ? u.href : JSON.stringify(u));
    return Promise.resolve(new Response(JSON.stringify(answer.body), { status: 200 }));
  };
  const gw = gateway();
  const daemon = createDaemon({
    config,
    secrets: {
      discordToken: 'x',
      llmApiKey: undefined,
      webSearchApiKey: undefined,
      apiToken: API_TOKEN,
      ...(opts.key !== undefined ? { lastfmApiKey: opts.key } : {}),
    },
    logger: createNullLogger(),
    clock,
    dbFile: ':memory:',
    backend: createFakeLlm(),
    gateway: gw.g,
    slowLoop: false,
    musicFetch,
  });
  const get = async (path: string) => {
    const res = await fetch(`http://127.0.0.1:${String(daemon.apiAddress?.port)}${path}`, {
      headers: { authorization: `Bearer ${API_TOKEN}` },
    });
    expect(res.status, path).toBe(200);
    return (await res.json()) as { items: Record<string, unknown>[] };
  };
  const settle = async () => {
    for (let i = 0; i < 5; i++) await flushMicrotasks();
  };
  return { daemon, clock, urls, answer, gw, get, settle };
}

describe('music in the daemon', () => {
  it('the sense runs, shows in capabilities and fronts, records its calls, and keeps the owner’s listening private', async () => {
    const s = setup({ key: 'lastfm-key-123' });
    s.answer.body = {
      recenttracks: {
        track: [
          {
            name: 'Night Drive',
            artist: { '#text': 'shirobeats' },
            '@attr': { nowplaying: 'true' },
          },
        ],
      },
    };
    await s.daemon.start();
    await s.settle();
    expect(s.urls).toHaveLength(1);
    expect(s.urls[0]).toContain('method=user.getRecentTracks');

    const caps = await s.get('/api/v1/mind/capabilities');
    const music = caps.items.find((c) => c.name === "the owner's music");
    expect(music?.status).toBe('available');
    expect(music?.tools).toEqual(['music_now', 'music_lookup', 'music_listen']);
    const fronts = await s.get('/api/v1/fronts');
    const front = fronts.items.find((f) => f.source === 'music');
    expect(front).toMatchObject({ connected: true, detail: 'looking every 10 min' });
    // The monitor line never says what is playing.
    expect(JSON.stringify(front)).not.toContain('shirobeats');

    const calls = s.daemon.db
      .prepare<[], { tool: string; args_json_redacted: string; ok: number }>(
        "SELECT tool, args_json_redacted, ok FROM tool_calls WHERE tool LIKE 'lastfm:%'",
      )
      .all();
    expect(calls).toEqual([
      { tool: 'lastfm:user.getRecentTracks', args_json_redacted: '{}', ok: 1 },
    ]);

    const situations = s.daemon.db
      .prepare<[], { title: string; visibility_json: string }>(
        "SELECT title, visibility_json FROM mind_nodes WHERE type = 'situation'",
      )
      .all();
    expect(situations).toHaveLength(1);
    expect(situations[0]?.title).toContain('"Night Drive" by shirobeats');
    expect(JSON.parse(situations[0]?.visibility_json ?? '{}')).toEqual(privateTo(OWNER));
    // Nothing public names the track.
    const publicRows = s.daemon.db
      .prepare<[], { title: string; body: string }>(
        `SELECT title, body FROM mind_nodes WHERE visibility_json = '${JSON.stringify(PUBLIC)}'`,
      )
      .all();
    expect(JSON.stringify(publicRows)).not.toContain('Night Drive');
    await s.daemon.stop();
  });

  it('the owner’s Discord "listening" is the same item and leaves public presence; others stay', async () => {
    const s = setup({ key: 'lastfm-key-123' });
    s.answer.body = { recenttracks: { track: [] } };
    await s.daemon.start();
    await s.settle();
    s.gw.presence(OWNER_ID, [
      {
        type: 'listening',
        name: 'Spotify',
        details: 'Rain (feat. Swoodeasu)',
        state: 'Kiwwi; Swoodeasu',
      },
      { type: 'playing', name: 'Blender' },
    ]);
    s.gw.presence(TAYLOR_ID, [
      { type: 'listening', name: 'Spotify', details: 'Song', state: 'Band' },
    ]);
    await s.settle();
    const sits = s.daemon.db
      .prepare<[], { title: string }>("SELECT title FROM mind_nodes WHERE type = 'situation'")
      .all();
    expect(sits).toHaveLength(1);
    expect(sits[0]?.title).toContain('"Rain (feat. Swoodeasu)" by Kiwwi');
    // Last.fm then reports the same track: still one item.
    s.answer.body = {
      recenttracks: {
        track: [{ name: 'Rain', artist: { '#text': 'Kiwwi' }, '@attr': { nowplaying: 'true' } }],
      },
    };
    await s.clock.advanceAsync(60_000);
    await s.settle();
    expect(
      s.daemon.db.prepare("SELECT count(*) AS n FROM mind_nodes WHERE type = 'situation'").get(),
    ).toEqual({ n: 1 });
    await s.daemon.stop();
  });

  it('no looks in quiet hours', async () => {
    const s = setup({ key: 'lastfm-key-123', quietAllDay: true });
    await s.daemon.start();
    await s.settle();
    await s.clock.advanceAsync(30 * 60_000);
    await s.settle();
    expect(s.urls).toHaveLength(0);
    const front = (await s.get('/api/v1/fronts')).items.find((f) => f.source === 'music');
    expect(front?.detail).toBe('quiet hours: not looking');
    await s.daemon.stop();
  });

  it('without the key music is installed as missing and nothing is polled', async () => {
    const s = setup();
    await s.daemon.start();
    await s.settle();
    expect(s.urls).toHaveLength(0);
    const caps = await s.get('/api/v1/mind/capabilities');
    expect(caps.items.find((c) => c.name === "the owner's music")?.status).toBe('missing');
    await s.daemon.stop();
  });
});

describe('createMusic presence filter', () => {
  it('takes only the owner’s "listening" out of Discord presence, and only with a running sense', () => {
    const base = unwrap(loadConfig(join(REPO, 'config', 'dev.yaml'), { env: {} })).config;
    const config: Config = {
      ...base,
      music: { ...base.music, enabled: true, lastfm_user: 'owner_fm' },
    };
    const clock = createFakeClock('2026-12-27T19:00:00.000Z');
    const ids = createIdGenerator({ clock });
    const db = openDatabase(':memory:');
    unwrap(migrate(db, { clock }));
    const deps = {
      db,
      mind: createMindStore(db, { clock, ids }),
      toolCalls: createToolCallRepository(db, { clock, ids }),
      clock,
      ids,
      spark: () => undefined,
      logger: createNullLogger(),
    };
    const activities: PresenceActivity[] = [
      { type: 'listening', name: 'Spotify', details: 'Rain', state: 'Kiwwi' },
      { type: 'playing', name: 'Blender' },
    ];
    const off = createMusic(
      { ...config, music: { ...config.music, enabled: false } },
      noSecrets,
      deps,
    );
    expect(off).toBeUndefined();
    const missing = createMusic(config, noSecrets, deps);
    expect(missing?.filterPresence(OWNER, activities)).toEqual(activities);
    const on = createMusic(config, { ...noSecrets, lastfmApiKey: 'k' }, deps);
    expect(on?.filterPresence(OWNER, activities)).toEqual([{ type: 'playing', name: 'Blender' }]);
    expect(on?.filterPresence(`discord:${TAYLOR_ID}`, activities)).toEqual(activities);
  });
});
