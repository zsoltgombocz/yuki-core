-- The expression code appended to a delivered Yuki message; the no-repeat window reads it.
ALTER TABLE messages ADD COLUMN expression TEXT;

-- What roaming found for a particular person, for a later outreach of kind share.
CREATE TABLE share_pool (
  id               TEXT PRIMARY KEY,
  person_id        TEXT NOT NULL,
  item             TEXT NOT NULL,
  why              TEXT NOT NULL,
  url              TEXT,
  visibility_json  TEXT NOT NULL,
  run_id           TEXT,
  created_at       TEXT NOT NULL,
  expires_at       TEXT NOT NULL,
  used_at          TEXT
);
CREATE INDEX share_pool_person ON share_pool(person_id, used_at, expires_at);
