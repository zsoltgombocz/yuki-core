-- Failed backups, repository checks and restore tests belong with the other
-- backup lines (the Backup page's history shows that category); they still go
-- to the alerts channel by their type. Earlier ones were stored as alerts.
-- Delivery is tracked by id, so nothing is sent again.
UPDATE activity_log_entries
SET category = 'backup'
WHERE category = 'alert'
  AND type IN ('backup_failed', 'backup_check_failed', 'restore_test_failed');
