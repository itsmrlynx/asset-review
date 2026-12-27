-- Several small photos (the stills of one video) can share one stored file, which saves writes.
-- file_key is that file's name in R2, or NULL if the photo or video has its own file named after its id.
ALTER TABLE media ADD COLUMN file_key TEXT;
ALTER TABLE media ADD COLUMN file_start INTEGER NOT NULL DEFAULT 0;
CREATE INDEX media_file_key ON media (file_key) WHERE file_key IS NOT NULL;
