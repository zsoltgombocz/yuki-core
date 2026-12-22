-- The mind nodes whose content reached a reply's context (the finding shown and
-- the nodes the shown thought was about), as a JSON array of ids. Null on rows
-- recorded before this was kept: those are "not measured", not "none".
ALTER TABLE mind_exposure ADD COLUMN node_ids_json TEXT;
