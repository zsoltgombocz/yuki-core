import {
  formatHhMm,
  localDayKey,
  type Clock,
  type Logger,
  type PersonId,
  type TimerHandle,
} from '@yuki/kernel';
import { privateTo, type Percept } from '@yuki/memory';
import type { LastfmClient, RecentTrack } from './lastfm.js';
import type { MusicMind } from './music-mind.js';
import { trackKeyOf, type MusicStore } from './music-store.js';

/** The percept source of the music sense. */
export const MUSIC_SOURCE = 'music';

const MINUTE_MS = 60_000;
/** A pause between scrobbles longer than this ends the listening. */
const SESSION_GAP_MS = 15 * MINUTE_MS;
/** After this long without music, looks slow down to the idle pace. */
const IDLE_AFTER_MS = 2 * 3_600_000;
/** At most one music spark this often (a signal, not a behaviour limit). */
const SPARK_EVERY_MS = 30 * MINUTE_MS;
/** A Discord "listening" brings the next look this close, if it is further away. */
const PRESENCE_POLL_MS = MINUTE_MS;

/** What the owner listens to now, as the sense knows it. */
export type ListeningNow = {
  artist: string;
  track: string;
  album?: string;
  /** When this listening started (epoch ms). */
  sinceMs: number;
  /** Tracks in this listening so far. */
  tracks: number;
  /** Who reported it: Last.fm, Discord, or both (the same track is one item). */
  from: ('lastfm' | 'discord')[];
};

/** A Discord activity as the presence store reads it. */
export type MusicPresenceActivity = {
  type: string;
  name: string;
  details?: string;
  state?: string;
};

/** The sense's health for the monitor (code-written; never what is playing). */
export type MusicSenseHealth = {
  connected: boolean;
  lastEventAt?: string;
  detail: string;
};

/** The music sense: the owner's listening into her mind. */
export interface MusicSense {
  /** The percept source (`music`). */
  source: string;
  /** Start looking (the first look right away); percepts go to `emit`. */
  start(emit: (p: Percept) => void): Promise<void>;
  stop(): Promise<void>;
  /** One look now (the timer, tests). */
  poll(): Promise<void>;
  /**
   * The owner's Discord presence changed: a "listening" activity is the same
   * signal as a scrobble, so the same track becomes one item, never two.
   */
  noticeDiscord(activities: readonly MusicPresenceActivity[]): void;
  /** What plays now, if anything. */
  now(): ListeningNow | undefined;
  /** For the monitor's fronts. */
  health(): MusicSenseHealth;
}

/** Dependencies of {@link createMusicSense}. */
export type MusicSenseDeps = {
  client: LastfmClient;
  /** The owner's Last.fm user name. */
  user: string;
  ownerId: PersonId;
  mind: MusicMind;
  store: MusicStore;
  clock: Clock;
  timezone: string;
  /** Between looks while there is music (ms). */
  pollMs: number;
  /** Between looks after a long silence (ms). */
  idlePollMs: number;
  /** Days of play counts kept. */
  keepDays: number;
  /** Quiet hours now: no looks then; `untilMs` is when they end. */
  quiet: () => { quiet: boolean; untilMs?: number };
  /** Percept ids. */
  ids: () => string;
  logger: Logger;
};

/** The artist of a Discord listening activity: Spotify lists several as "A; B". */
function presenceArtist(state: string): string {
  return (state.split(/;|,/u)[0] ?? state).trim();
}

/**
 * Create the {@link MusicSense}. It looks at the owner's Last.fm scrobbles every
 * `pollMs` while there is music (every `idlePollMs` after two quiet hours, and
 * never in quiet hours), and keeps one listening `situation` in her mind with
 * an end ("listening to … by … since 21:10"), moved on with each track and
 * ended when the music stops. A new listening and a change of artist are
 * private percepts; each counted play is kept by the day. A new artist, or a
 * track played again and again, becomes a spark grounded on the owner, so her
 * mind thinks about the owner's music. Everything is private to the owner.
 */
export function createMusicSense(deps: MusicSenseDeps): MusicSense {
  const owner = privateTo(deps.ownerId);
  let emit: ((p: Percept) => void) | undefined;
  let timer: TimerHandle | undefined;
  let running = false;
  let polling = false;
  let session:
    | (ListeningNow & { id: string; key: string; lastSeenMs: number; lastArtistKey: string })
    | undefined;
  let lastPlayMs = 0;
  let lastSparkMs = 0;
  let lastPollMs = 0;
  let nextAtMs = 0;
  let lastPerceptAt: string | undefined;
  let detail = 'not started';
  let failing = false;
  let prunedDay = '';
  /** Discord shows the owner listening now (its own signal, kept until it says otherwise). */
  let discordListening = false;

  const day = (ms: number) => localDayKey(new Date(ms), deps.timezone);
  const endsAt = (nowMs: number) =>
    new Date(nowMs + Math.max(deps.pollMs * 2, 20 * MINUTE_MS)).toISOString();
  const titleOf = (s: { artist: string; track: string; sinceMs: number }) =>
    `listening to "${s.track}" by ${s.artist} (since ${formatHhMm(new Date(s.sinceMs), deps.timezone)})`;
  const dataOf = (s: NonNullable<typeof session>) => ({
    artist: s.artist,
    track: s.track,
    ...(s.album !== undefined ? { album: s.album } : {}),
    key: s.key,
    startedAt: new Date(s.sinceMs).toISOString(),
    tracks: s.tracks,
    from: s.from,
  });

  const perceive = (text: string, nowMs: number): void => {
    const at = new Date(nowMs).toISOString();
    lastPerceptAt = at;
    try {
      emit?.({
        id: deps.ids(),
        source: MUSIC_SOURCE,
        lane: null,
        personId: deps.ownerId,
        identity: 'platform',
        modality: 'presence',
        latencyClass: 'background',
        final: true,
        text,
        refs: [],
        audience: owner,
        at,
      });
    } catch (e) {
      deps.logger.warn({ err: String(e) }, 'music percept not handed on');
    }
  };

  /** The owner listens to this track now (from Last.fm or Discord). */
  const listening = (
    t: { artist: string; track: string; album?: string },
    from: 'lastfm' | 'discord',
    nowMs: number,
  ): void => {
    const key = trackKeyOf(t.artist, t.track);
    const artistKey = key.split('|')[0] ?? '';
    if (session && nowMs - session.lastSeenMs > SESSION_GAP_MS) stopListening();
    if (!session) {
      const s = {
        id: '',
        key,
        artist: t.artist,
        track: t.track,
        ...(t.album !== undefined ? { album: t.album } : {}),
        sinceMs: nowMs,
        tracks: 1,
        from: [from],
        lastSeenMs: nowMs,
        lastArtistKey: artistKey,
      };
      const id = deps.mind.startSituation({
        title: titleOf(s),
        endsAt: endsAt(nowMs),
        data: dataOf(s),
      });
      if (id === undefined) return;
      session = { ...s, id };
      perceive(`listening to "${t.track}" by ${t.artist}`, nowMs);
      return;
    }
    session.lastSeenMs = nowMs;
    if (session.key === key) {
      // The same track from another source: one item that both reported.
      if (!session.from.includes(from)) session.from = [...session.from, from];
      deps.mind.updateSituation(session.id, {
        title: titleOf(session),
        endsAt: endsAt(nowMs),
        data: dataOf(session),
      });
      return;
    }
    const newArtist = session.lastArtistKey !== artistKey;
    session = {
      ...session,
      key,
      artist: t.artist,
      track: t.track,
      tracks: session.tracks + 1,
      from: [from],
      lastArtistKey: artistKey,
    };
    if (t.album !== undefined) session.album = t.album;
    else Reflect.deleteProperty(session, 'album');
    deps.mind.updateSituation(session.id, {
      title: titleOf(session),
      endsAt: endsAt(nowMs),
      data: dataOf(session),
    });
    if (newArtist) perceive(`now listening to "${t.track}" by ${t.artist}`, nowMs);
  };

  const stopListening = (): void => {
    if (!session) return;
    deps.mind.endSituation(session.id);
    session = undefined;
  };

  /** Count one new scrobble; a new artist or a favourite may spark. */
  const count = (t: RecentTrack, nowMs: number, seeding: boolean): void => {
    const at = t.atMs ?? nowMs;
    const d = day(at);
    const hadHistory = deps.store.anyBefore(d);
    const newArtist =
      hadHistory &&
      !deps.store.artistSeenBefore(t.artist, d) &&
      deps.store.artistPlaysOn(t.artist, d) === 0;
    deps.store.recordPlay(d, t.artist, t.track);
    lastPlayMs = Math.max(lastPlayMs, at);
    if (seeding) return;
    const stats = deps.store.trackStats(t.artist, t.track, d);
    const favourite = stats.today === 3 || (stats.today === 1 && stats.days >= 3);
    if (!newArtist && !favourite) return;
    if (nowMs - lastSparkMs < SPARK_EVERY_MS) return;
    const keepFrom = day(nowMs - deps.keepDays * 86_400_000);
    const weekFrom = day(nowMs - 7 * 86_400_000);
    const key = newArtist
      ? `artist:${trackKeyOf(t.artist, '')}`
      : `track:${trackKeyOf(t.artist, t.track)}`;
    if (deps.store.sparkedSince(key, newArtist ? keepFrom : weekFrom)) return;
    const text = newArtist
      ? `The owner is listening to an artist new to them: ${t.artist} ("${t.track}")`
      : stats.today >= 3
        ? `The owner keeps playing "${t.track}" by ${t.artist} today (${String(stats.today)} times)`
        : `The owner came back to "${t.track}" by ${t.artist} again (played on ${String(stats.days)} days lately)`;
    const id = deps.mind.spark({ text, strength: newArtist ? 0.5 : 0.6, ref: key });
    if (id === undefined) return;
    deps.store.markSparked(key, day(nowMs));
    lastSparkMs = nowMs;
  };

  const schedule = (): void => {
    if (!running) return;
    if (timer !== undefined) deps.clock.clearTimeout(timer);
    const nowMs = deps.clock.nowMs();
    const q = deps.quiet();
    let wait: number;
    if (q.quiet) wait = Math.max(MINUTE_MS, (q.untilMs ?? nowMs + deps.pollMs) - nowMs);
    else if (session || nowMs - lastPlayMs < IDLE_AFTER_MS) wait = deps.pollMs;
    else wait = deps.idlePollMs;
    nextAtMs = nowMs + wait;
    timer = deps.clock.setTimeout(() => {
      timer = undefined;
      void sense.poll();
    }, wait);
  };

  const sense: MusicSense = {
    source: MUSIC_SOURCE,
    async start(e) {
      emit = e;
      running = true;
      const open = deps.mind.openSituation();
      if (open) {
        // Picked up after a restart: the next look moves it on or ends it.
        session = {
          id: open.id,
          key: open.key,
          artist: open.artist,
          track: open.track,
          sinceMs: open.startedAtMs,
          tracks: 1,
          from: ['lastfm'],
          lastSeenMs: deps.clock.nowMs(),
          lastArtistKey: open.key.split('|')[0] ?? '',
        };
      }
      await sense.poll();
    },
    stop() {
      running = false;
      if (timer !== undefined) deps.clock.clearTimeout(timer);
      timer = undefined;
      emit = undefined;
      return Promise.resolve();
    },
    async poll() {
      if (polling) return;
      polling = true;
      try {
        const nowMs = deps.clock.nowMs();
        if (deps.quiet().quiet) {
          detail = 'quiet hours: not looking';
          return;
        }
        lastPollMs = nowMs;
        const today = day(nowMs);
        if (prunedDay !== today) {
          deps.store.prune(day(nowMs - deps.keepDays * 86_400_000));
          prunedDay = today;
        }
        const r = await deps.client.recentTracks({ user: deps.user, limit: 50 });
        if (!r.ok) {
          failing = true;
          detail = `last look failed: ${r.error.code}`;
          deps.logger.warn({ code: r.error.code }, 'music: Last.fm look failed');
          return;
        }
        failing = false;
        detail = `looking every ${String(Math.round(deps.pollMs / MINUTE_MS))} min`;
        const cursor = deps.store.cursor();
        const seeding = cursor === undefined;
        const fresh = r.value
          .filter((t) => !t.nowPlaying && t.atMs !== undefined && t.atMs > (cursor ?? 0))
          .sort((a, b) => (a.atMs ?? 0) - (b.atMs ?? 0));
        for (const t of fresh) count(t, nowMs, seeding);
        const newest = fresh.at(-1)?.atMs;
        if (newest !== undefined) deps.store.setCursor(newest);
        else if (seeding) deps.store.setCursor(nowMs);
        const playing = r.value.find((t) => t.nowPlaying);
        const latest = r.value.find((t) => !t.nowPlaying && t.atMs !== undefined);
        if (playing) listening(playing, 'lastfm', nowMs);
        else if (discordListening && session) session.lastSeenMs = nowMs;
        else if (latest?.atMs !== undefined && nowMs - latest.atMs < SESSION_GAP_MS && session)
          session.lastSeenMs = Math.max(session.lastSeenMs, latest.atMs);
        else if (session && nowMs - session.lastSeenMs > SESSION_GAP_MS / 3) stopListening();
      } catch (e) {
        // A store or mind error must not end the process (the timer calls this without a catch).
        failing = true;
        detail = 'last look failed: internal';
        deps.logger.warn({ err: e instanceof Error ? e.message : String(e) }, 'music: look failed');
      } finally {
        polling = false;
        schedule();
      }
    },
    noticeDiscord(activities) {
      if (!running) return;
      const a = activities.find(
        (x) => x.type === 'listening' && (x.details ?? '').trim() !== '' && (x.state ?? '') !== '',
      );
      discordListening = a?.details !== undefined && a.state !== undefined;
      if (!a?.details || a.state === undefined) return;
      const nowMs = deps.clock.nowMs();
      try {
        listening(
          { artist: presenceArtist(a.state).slice(0, 200), track: a.details.trim().slice(0, 200) },
          'discord',
          nowMs,
        );
      } catch (e) {
        // Runs inside the Discord presence handler: a store or mind error stays here.
        deps.logger.warn(
          { err: e instanceof Error ? e.message : String(e) },
          'music: presence listening failed',
        );
        return;
      }
      // Discord says there is music: look at Last.fm soon (counts and the exact track).
      if (
        !deps.quiet().quiet &&
        nextAtMs - nowMs > PRESENCE_POLL_MS &&
        nowMs - lastPollMs > PRESENCE_POLL_MS
      ) {
        if (timer !== undefined) deps.clock.clearTimeout(timer);
        nextAtMs = nowMs + PRESENCE_POLL_MS;
        timer = deps.clock.setTimeout(() => {
          timer = undefined;
          void sense.poll();
        }, PRESENCE_POLL_MS);
      }
    },
    now() {
      if (!session) return undefined;
      return {
        artist: session.artist,
        track: session.track,
        ...(session.album !== undefined ? { album: session.album } : {}),
        sinceMs: session.sinceMs,
        tracks: session.tracks,
        from: [...session.from],
      };
    },
    health: () => ({
      connected: running && !failing,
      ...(lastPerceptAt !== undefined ? { lastEventAt: lastPerceptAt } : {}),
      detail,
    }),
  };
  return sense;
}
