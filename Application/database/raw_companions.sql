-- RAW+JPG pairs: when a RAW file and a JPG with the same name sit in the same folder,
-- only the JPG becomes a photo (preview, hashes, duplicates, faces). The RAW is stored here
-- as its "companion": only its path and size. No file is ever moved or deleted.
--
-- Only adds a new table: existing tables and rows are not changed.
-- Run (PowerShell, from the project folder):
--   docker cp db\raw_companions.sql photo-sorter-db:/tmp/raw_companions.sql
--   docker exec photo-sorter-db psql -U photo -d photo_sorter -v ON_ERROR_STOP=1 -f /tmp/raw_companions.sql

BEGIN;

CREATE TABLE IF NOT EXISTS photo_companions (
    id         SERIAL PRIMARY KEY,
    photo_id   INT NOT NULL REFERENCES photos(id) ON DELETE CASCADE, -- the JPG it belongs to
    path       TEXT UNIQUE NOT NULL,                                  -- absolute path of the RAW file
    file_size  BIGINT,
    added_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_photo_companions_photo ON photo_companions(photo_id);

COMMIT;
