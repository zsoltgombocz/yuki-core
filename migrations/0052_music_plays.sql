-- What the owner listened to, by the day: one row per local day and track with
-- a play count, no times. Only the owner's own listening (the music sense) is
-- kept here, and only for `music.keep_days` days: enough to tell a new artist
-- from a favourite. Private to the owner like everything about their music.
CREATE TABLE music_plays (
  day         TEXT NOT NULL,
  artist_key  TEXT NOT NULL,
  track_key   TEXT NOT NULL,
  artist      TEXT NOT NULL,
  track       TEXT NOT NULL,
  plays       INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (day, artist_key, track_key)
);

CREATE INDEX music_plays_artist ON music_plays (artist_key, day);

-- When a track or an artist last gave her mind a spark (a new artist, a
-- favourite played again), so the same one does not come up every day.
CREATE TABLE music_sparks (
  key  TEXT PRIMARY KEY,
  day  TEXT NOT NULL
);

-- The music sense's place in the scrobble list (the newest scrobble already
-- counted), so a restart neither counts plays twice nor misses them.
CREATE TABLE music_state (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);
