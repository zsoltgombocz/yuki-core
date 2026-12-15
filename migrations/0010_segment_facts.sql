-- Durable facts extracted when a segment closes, independent of the chat model.
-- none: closed before this feature, no common label, or no person spoke; pending: waiting;
-- done: extracted (possibly zero facts); failed: given up after the attempt limit.
ALTER TABLE segments ADD COLUMN facts_status TEXT NOT NULL DEFAULT 'none'
  CHECK (facts_status IN ('none', 'pending', 'done', 'failed'));
ALTER TABLE segments ADD COLUMN facts_attempts INTEGER NOT NULL DEFAULT 0;
CREATE INDEX segments_facts ON segments(facts_status, start_ts);
