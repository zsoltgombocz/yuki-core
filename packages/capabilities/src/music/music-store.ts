import type { Db } from '@yuki/memory';

/**
 * A comparable form of an artist or track name: lower case, without "feat."
 * parts, bracketed extras ("(Remastered 2011)", "[Live]") and punctuation, so
 * Discord's "Song (feat. X)" and Last.fm's "Song" are the same track.
 */
export function musicKey(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKC')
    .replace(/\s+(feat\.?|ft\.?|featuring)\s+.*$/u, '')
    .replace(/[([][^)\]]*[)\]]/gu, ' ')
    .replace(/\s+-\s+.*(remaster|version|edit|mix|live).*$/u, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** The key of one track: artist and title together. */
export function trackKeyOf(artist: string, track: string): string {
  return `${musicKey(artist)}|${musicKey(track)}`;
}

/** Play counts of the owner's listening by the day (tables `music_plays`, `music_sparks`). */
export interface MusicStore {
  /** One more play of a track on a local day. */
  recordPlay(day: string, artist: string, track: string): void;
  /** Whether the artist was played on a day before `day` (within the kept days). */
  artistSeenBefore(artist: string, day: string): boolean;
  /** Plays of an artist on a day. */
  artistPlaysOn(artist: string, day: string): number;
  /** The newest scrobble already counted (epoch ms), if any. */
  cursor(): number | undefined;
  /** Move the cursor to the newest scrobble counted. */
  setCursor(ms: number): void;
  /** Whether anything at all was kept before `day` (a fresh install knows no history). */
  anyBefore(day: string): boolean;
  /** Days a track was played on, and its plays on `day`. */
  trackStats(artist: string, track: string, day: string): { days: number; today: number };
  /** The most played tracks of a day (for `music_now`). */
  topOfDay(day: string, limit: number): { artist: string; track: string; plays: number }[];
  /** Plays of a day, all tracks together. */
  playsOn(day: string): number;
  /** Whether a spark key came up on or after `sinceDay`. */
  sparkedSince(key: string, sinceDay: string): boolean;
  /** Remember that a spark key came up on `day`. */
  markSparked(key: string, day: string): void;
  /** Delete days before `oldestDay` (and older spark marks). Returns the rows removed. */
  prune(oldestDay: string): number;
}

/** Create the SQLite {@link MusicStore}. */
export function createMusicStore(db: Db): MusicStore {
  const insert = db.prepare(
    `INSERT INTO music_plays (day, artist_key, track_key, artist, track, plays) VALUES (?, ?, ?, ?, ?, 1)
     ON CONFLICT(day, artist_key, track_key) DO UPDATE SET plays = plays + 1`,
  );
  const artistBefore = db.prepare<[string, string], { n: number }>(
    'SELECT count(*) AS n FROM music_plays WHERE artist_key = ? AND day < ?',
  );
  const artistOn = db.prepare<[string, string], { n: number }>(
    'SELECT coalesce(sum(plays), 0) AS n FROM music_plays WHERE artist_key = ? AND day = ?',
  );
  const getState = db.prepare<[string], { value: string }>(
    'SELECT value FROM music_state WHERE key = ?',
  );
  const setState = db.prepare(
    'INSERT INTO music_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  );
  const anyBefore = db.prepare<[string], { n: number }>(
    'SELECT count(*) AS n FROM music_plays WHERE day < ?',
  );
  const days = db.prepare<[string, string], { n: number }>(
    'SELECT count(DISTINCT day) AS n FROM music_plays WHERE artist_key = ? AND track_key = ?',
  );
  const today = db.prepare<[string, string, string], { n: number }>(
    'SELECT coalesce(sum(plays), 0) AS n FROM music_plays WHERE artist_key = ? AND track_key = ? AND day = ?',
  );
  const top = db.prepare<[string, number], { artist: string; track: string; plays: number }>(
    'SELECT artist, track, plays FROM music_plays WHERE day = ? ORDER BY plays DESC, rowid ASC LIMIT ?',
  );
  const playsOn = db.prepare<[string], { n: number }>(
    'SELECT coalesce(sum(plays), 0) AS n FROM music_plays WHERE day = ?',
  );
  const sparked = db.prepare<[string, string], { n: number }>(
    'SELECT count(*) AS n FROM music_sparks WHERE key = ? AND day >= ?',
  );
  const mark = db.prepare(
    'INSERT INTO music_sparks (key, day) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET day = excluded.day',
  );
  return {
    recordPlay(day, artist, track) {
      insert.run(day, musicKey(artist), trackKeyOf(artist, track), artist, track);
    },
    artistSeenBefore: (artist, day) => (artistBefore.get(musicKey(artist), day)?.n ?? 0) > 0,
    artistPlaysOn: (artist, day) => artistOn.get(musicKey(artist), day)?.n ?? 0,
    cursor() {
      const v = Number(getState.get('cursor')?.value);
      return Number.isFinite(v) && v > 0 ? v : undefined;
    },
    setCursor(ms) {
      setState.run('cursor', String(Math.floor(ms)));
    },
    anyBefore: (day) => (anyBefore.get(day)?.n ?? 0) > 0,
    trackStats(artist, track, day) {
      const a = musicKey(artist);
      const t = trackKeyOf(artist, track);
      return { days: days.get(a, t)?.n ?? 0, today: today.get(a, t, day)?.n ?? 0 };
    },
    topOfDay: (day, limit) => top.all(day, limit),
    playsOn: (day) => playsOn.get(day)?.n ?? 0,
    sparkedSince: (key, sinceDay) => (sparked.get(key, sinceDay)?.n ?? 0) > 0,
    markSparked(key, day) {
      mark.run(key, day);
    },
    prune(oldestDay) {
      const a = db.prepare('DELETE FROM music_plays WHERE day < ?').run(oldestDay).changes;
      const b = db.prepare('DELETE FROM music_sparks WHERE day < ?').run(oldestDay).changes;
      return a + b;
    },
  };
}
