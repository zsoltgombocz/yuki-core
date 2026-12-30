-- People who asked to talk with her on the talk page: a Discord login that is
-- not on the owner's list leaves a request here, which the owner approves,
-- turns down or blocks. The name and e-mail come from Discord (the user's own
-- text, shown to the owner only); the account's creation time is read from its
-- id. An approved account logs in like one on the list, with the daily limits
-- of the talk page.
CREATE TABLE talk_applicants (
  person_id           TEXT PRIMARY KEY,
  discord_name        TEXT NOT NULL,
  email               TEXT,
  account_created_at  TEXT NOT NULL,
  adult_confirmed_at  TEXT NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'blocked')),
  applied_at          TEXT NOT NULL,
  decided_at          TEXT,
  logins              INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX talk_applicants_status ON talk_applicants (status, applied_at);
