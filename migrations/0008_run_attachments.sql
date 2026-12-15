-- Attachments made inside a run, e.g. web_fetch screenshots. Each
-- carries the run's taint at the time it was taken; reads are audience-scoped
-- like every other private item.
CREATE TABLE run_attachments (
  id              TEXT PRIMARY KEY,
  run_id          TEXT NOT NULL,
  kind            TEXT NOT NULL,
  mime            TEXT NOT NULL,
  bytes           INTEGER NOT NULL,
  sha256          TEXT NOT NULL,
  storage_path    TEXT NOT NULL,
  visibility_json TEXT NOT NULL,
  caption         TEXT,
  caption_model   TEXT,
  created_at      TEXT NOT NULL,
  expires_at      TEXT NOT NULL
);
CREATE INDEX run_attachments_run ON run_attachments(run_id);
CREATE INDEX run_attachments_expiry ON run_attachments(expires_at);
