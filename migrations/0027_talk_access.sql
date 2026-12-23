-- Invite links and sessions of the talk page (a separate public web app).
-- Only hashes of the codes and session tokens are stored: the code is shown
-- once when the invite is made, the session token only to the browser that
-- redeemed the invite. An invite is either for one existing person, or opens
-- a new person under the name the visitor gives; it can be used `max_uses`
-- times (each use a new person when it has none) and expires.
CREATE TABLE talk_invites (
  id            TEXT PRIMARY KEY,
  code_hash     TEXT NOT NULL UNIQUE,
  person_id     TEXT,
  label         TEXT NOT NULL,
  max_uses      INTEGER NOT NULL CHECK (max_uses >= 1),
  uses          INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  created_by    TEXT NOT NULL,
  expires_at    TEXT NOT NULL,
  last_used_at  TEXT,
  revoked_at    TEXT
);

-- A device that redeemed an invite, or that logged in with Discord as a
-- person the config lets in without one (`via`). It talks as its person until
-- it is revoked (or its invite is).
CREATE TABLE talk_sessions (
  id            TEXT PRIMARY KEY,
  token_hash    TEXT NOT NULL UNIQUE,
  invite_id     TEXT REFERENCES talk_invites(id),
  via           TEXT NOT NULL CHECK (via IN ('invite', 'discord')),
  person_id     TEXT NOT NULL,
  person_name   TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  last_seen_at  TEXT NOT NULL,
  revoked_at    TEXT
);

CREATE INDEX talk_sessions_person ON talk_sessions (person_id);
