-- The napló is called the activity log everywhere.
-- Tables are renamed in place (data kept); index names follow; the delivery
-- cursor's target 'naplo' becomes 'activity_log' so nothing is resent.
ALTER TABLE naplo_entries RENAME TO activity_log_entries;
DROP INDEX IF EXISTS naplo_ts;
DROP INDEX IF EXISTS naplo_run;
CREATE INDEX activity_log_ts ON activity_log_entries(ts_ms);
CREATE INDEX activity_log_run ON activity_log_entries(run_id);

ALTER TABLE naplo_delivery RENAME TO activity_log_delivery;
UPDATE activity_log_delivery SET target = 'activity_log' WHERE target = 'naplo';

-- Unused since 0005 (superseded by the entries and the delivery cursor); renamed for consistency.
ALTER TABLE naplo_outbox RENAME TO activity_log_outbox;
DROP INDEX IF EXISTS naplo_outbox_pending;
CREATE INDEX activity_log_outbox_pending ON activity_log_outbox(delivered_at, ts);
