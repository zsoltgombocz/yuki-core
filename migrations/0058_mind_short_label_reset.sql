-- A node's short label names its title: when the title changes, the old label
-- no longer fits, so it is cleared and the label upkeep writes a new one.
CREATE TRIGGER mind_short_label_reset AFTER UPDATE OF title ON mind_nodes
WHEN NEW.title IS NOT OLD.title AND NEW.short_label IS NOT NULL
BEGIN
  UPDATE mind_nodes SET short_label = NULL WHERE id = NEW.id;
END;
