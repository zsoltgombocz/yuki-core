-- Whether a thought turned outward (the world, people, something read) or
-- inward (herself, her own questions): the Mind page shows the balance, and
-- the thought tick leans outward when recent thoughts were mostly inward.
-- NULL for thoughts written before this was recorded.
ALTER TABLE thoughts ADD COLUMN facing TEXT;
