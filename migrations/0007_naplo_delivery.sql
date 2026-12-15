-- Delivery cursor of the napló publisher: the last napló entry id
-- delivered to each Discord target ('naplo', 'alerts'), so a restart resumes
-- where it stopped and never resends.
CREATE TABLE naplo_delivery (
  target  TEXT PRIMARY KEY,
  last_id INTEGER NOT NULL
);
