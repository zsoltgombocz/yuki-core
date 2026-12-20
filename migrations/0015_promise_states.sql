-- How far each open promise can go on its own, kept beside the memory so the
-- memories table and its status values stay as they are. A promise without a
-- row is one she can act on, with no due time, whose last progress is when the
-- memory last changed.
CREATE TABLE promise_states (
  memory_id         TEXT PRIMARY KEY,
  -- 1 while it waits on the person or someone else: no heartbeat works on it.
  waiting_on_other  INTEGER NOT NULL DEFAULT 0 CHECK (waiting_on_other IN (0, 1)),
  -- Not before this time (ISO); NULL: whenever she can.
  due_at            TEXT,
  -- When it last moved: recorded, kept, marked waiting, given a due time.
  progress_at       TEXT NOT NULL,
  -- When a heartbeat last worked on it.
  heartbeat_at      TEXT,
  -- When a conversation was last told to ask whether to keep or drop it.
  stale_asked_at    TEXT
);
