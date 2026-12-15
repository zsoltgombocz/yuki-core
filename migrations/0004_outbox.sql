-- Outbound outbox: replies that could not be delivered yet, and
-- newer replies queued behind them in the same lane. Survives restarts.
CREATE TABLE outbox (
  id               TEXT PRIMARY KEY,
  channel          TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  -- first failed attempt of this item; NULL while it only waits behind an older one
  first_failed_at  TEXT,
  next_at          TEXT NOT NULL,
  attempts         INTEGER NOT NULL DEFAULT 0,
  status           TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'failed')),
  last_error       TEXT,
  -- the output to deliver (text, audience, record meta); validated by zod on read
  payload_json     TEXT NOT NULL,
  -- platform ids of chunks already delivered before a partial failure
  sent_ids_json    TEXT NOT NULL DEFAULT '[]',
  done_at          TEXT
);
CREATE INDEX outbox_pending ON outbox(status, channel, created_at);
