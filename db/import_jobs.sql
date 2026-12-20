-- Import jobs: the state of each folder import, kept in the database so that closing or
-- refreshing the browser (or restarting the web server) never loses it. The web server
-- writes this row about once a second while an import runs; the page reads it back.
--
-- Only adds a new table and two empty columns to photos: existing data is not changed.
-- Run (PowerShell, from the project folder):
--   docker cp db\import_jobs.sql photo-sorter-db:/tmp/import_jobs.sql
--   docker exec photo-sorter-db psql -U photo -d photo_sorter -v ON_ERROR_STOP=1 -f /tmp/import_jobs.sql

BEGIN;

CREATE TABLE IF NOT EXISTS import_jobs (
    id               SERIAL PRIMARY KEY,
    client_id        INT REFERENCES clients(id) ON DELETE SET NULL,  -- known after the scan step
    client_name      TEXT NOT NULL,
    folder           TEXT NOT NULL,
    status           TEXT NOT NULL DEFAULT 'running'
                     CHECK (status IN ('running', 'paused', 'cancelled', 'done', 'failed')),

    -- counted before the import starts (prescan)
    files_total      INT,     -- every photo file in the folder
    photos_total     INT,     -- files that become photos
    companions_total INT,     -- RAW files of RAW+JPG pairs: linked, not processed
    bytes_total      BIGINT,  -- size of the files that are processed

    -- where it is now
    steps            TEXT[] NOT NULL,      -- e.g. {scan,analyze,duplicates,...}
    step_index       INT NOT NULL DEFAULT 0,
    done             INT NOT NULL DEFAULT 0,      -- photos finished in this step
    total            INT NOT NULL DEFAULT 0,      -- photos this step has to do
    bytes_done       BIGINT NOT NULL DEFAULT 0,   -- bytes of originals read in this step
    errors           INT NOT NULL DEFAULT 0,      -- files that could not be read (all steps)
    current_file     TEXT,

    summary          JSONB,   -- at the end: photos, time, duplicates, errors
    error            TEXT,    -- why it failed
    active_seconds   REAL NOT NULL DEFAULT 0,     -- time spent running (pauses not counted)
    started_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    ended_at         TIMESTAMPTZ
);

-- at most one import running or paused at a time (the pipeline works on one client at once)
CREATE UNIQUE INDEX IF NOT EXISTS one_active_import
    ON import_jobs ((true)) WHERE status IN ('running', 'paused');

-- live photo grid of an import: when each photo's preview was made (analyze_photos.py),
-- or why it could not be made. "The latest N photos" = newest analyzed_at first, so the
-- grid comes back the same after a refresh. Both empty for photos made before this.
ALTER TABLE photos
    ADD COLUMN IF NOT EXISTS analyzed_at   TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS analyze_error TEXT;

CREATE INDEX IF NOT EXISTS idx_photos_client_analyzed ON photos (client_id, analyzed_at DESC);

COMMIT;
