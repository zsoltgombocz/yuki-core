-- What a picture she made shows, in the words she asked for it with (the
-- prompt of image_generate), so what she says about it can match it. And the
-- pictures that actually went with one of her messages (workspace media paths,
-- a JSON array), so she knows what she sent and what she did not.
ALTER TABLE workspace_media ADD COLUMN description TEXT;
ALTER TABLE messages ADD COLUMN attachments_json TEXT;
