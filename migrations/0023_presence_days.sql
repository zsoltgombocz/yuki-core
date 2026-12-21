-- Presence of people she knows, kept only as "seen on this local day": no
-- times, no durations. Rows older than discord.presence.remember.keep_days
-- are deleted; `!presence off` deletes a person's rows.
CREATE TABLE presence_days (
  person_id  TEXT NOT NULL,
  day        TEXT NOT NULL,
  kind       TEXT NOT NULL,
  name       TEXT NOT NULL,
  PRIMARY KEY (person_id, day, kind, name)
);
CREATE INDEX presence_days_day ON presence_days(day);
