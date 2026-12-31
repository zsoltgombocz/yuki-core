-- The owner's finer choices on the talk page. An approved request can be given
-- her voice (voice = 1). The owner can also invite a Discord account before it
-- asks: the invitation waits in talk_invites until that account logs in (and
-- confirms being 18 or older), then it becomes an approved request that
-- remembers it was invited (invited_at).
ALTER TABLE talk_applicants ADD COLUMN voice INTEGER NOT NULL DEFAULT 0 CHECK (voice IN (0, 1));
ALTER TABLE talk_applicants ADD COLUMN invited_at TEXT;

CREATE TABLE talk_invites (
  person_id   TEXT PRIMARY KEY,
  name        TEXT,
  voice       INTEGER NOT NULL DEFAULT 0 CHECK (voice IN (0, 1)),
  invited_at  TEXT NOT NULL
);
