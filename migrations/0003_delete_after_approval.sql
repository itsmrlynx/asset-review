-- The files of an approved request are deleted some time after approval. Its text stays.
ALTER TABLE requests ADD COLUMN approved_at TEXT;
ALTER TABLE requests ADD COLUMN files_deleted_at TEXT;
UPDATE requests SET approved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE status = 'approved';
