-- Sessions of the talk page (a separate public web app). Only Discord accounts
-- the config names log in there; each login is a session of the person that
-- Discord account is. Only the hash of a session token is stored: the token
-- itself goes only to the browser that logged in. A session talks as its
-- person until it is ended, or until the config no longer lets that account in.
CREATE TABLE talk_sessions (
  id            TEXT PRIMARY KEY,
  token_hash    TEXT NOT NULL UNIQUE,
  person_id     TEXT NOT NULL,
  person_name   TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  last_seen_at  TEXT NOT NULL,
  revoked_at    TEXT
);

CREATE INDEX talk_sessions_person ON talk_sessions (person_id);
