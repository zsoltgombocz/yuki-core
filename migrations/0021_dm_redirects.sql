-- Someone who may not DM her gets one redirect line a day at most. Only their
-- Discord id and the last local day are kept: nothing they wrote.
CREATE TABLE dm_redirects (
  platform_user_id  TEXT PRIMARY KEY,
  last_day          TEXT NOT NULL
);
