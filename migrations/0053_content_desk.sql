-- The owner's own notes beside a content item, kept out of her mind: the day
-- the owner plans to post it and the picture the owner made for it. Only the
-- owner's desk writes them; setting or clearing them is no move of the item
-- and leaves no mark in her mind's history.
CREATE TABLE content_plans (
  node_id      TEXT PRIMARY KEY,
  planned_for  TEXT NOT NULL CHECK (planned_for GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  updated_at   TEXT NOT NULL
);

-- One picture per item (PNG, JPEG or WebP), the bytes as the owner uploaded them.
CREATE TABLE content_images (
  node_id      TEXT PRIMARY KEY,
  mime         TEXT NOT NULL CHECK (mime IN ('image/png', 'image/jpeg', 'image/webp')),
  bytes        BLOB NOT NULL,
  size         INTEGER NOT NULL,
  sha256       TEXT NOT NULL,
  attached_at  TEXT NOT NULL
);
