-- A short label for a node on the owner's Mind page (at most 32 characters),
-- so the map never shows a cut-off sentence. Empty until a fill writes it;
-- until then the page derives one from the title.
ALTER TABLE mind_nodes ADD COLUMN short_label TEXT;
