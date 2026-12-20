-- Photo sorter: Phase 1 schema
-- Originals are never stored here; only paths and metadata.

CREATE TABLE IF NOT EXISTS clients (
    id          SERIAL PRIMARY KEY,
    name        TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS events (
    id          SERIAL PRIMARY KEY,
    client_id   INT REFERENCES clients(id) ON DELETE SET NULL,
    label       TEXT,                       -- e.g. 'mehendi', 'biday'
    started_at  TIMESTAMP,
    ended_at    TIMESTAMP
);

CREATE TABLE IF NOT EXISTS photos (
    id            SERIAL PRIMARY KEY,
    client_id     INT REFERENCES clients(id) ON DELETE SET NULL,
    event_id      INT REFERENCES events(id) ON DELETE SET NULL,
    path          TEXT UNIQUE NOT NULL,     -- absolute path of the original file
    file_size     BIGINT,
    width         INT,
    height        INT,
    taken_at      TIMESTAMP,                -- from EXIF DateTimeOriginal
    camera_make   TEXT,
    camera_model  TEXT,
    sha256        CHAR(64),                 -- filled in Phase 2 (duplicates)
    phash         TEXT,                     -- filled in Phase 2 (duplicates)
    preview_path  TEXT,                     -- filled in Phase 2 (512 px preview, from the work copy)
    work_path     TEXT,                     -- Phase 2: upright 1600 px work copy (faces, CLIP)
    work_width    INT,
    work_height   INT,
    orig_width    INT,                      -- original's size, upright
    orig_height   INT,
    work_scale    REAL,                     -- work_width / orig_width
    analyzed_at   TIMESTAMPTZ,              -- preview + work copy made (live import grid)
    analyze_error TEXT,                     -- why they could not be made
    faces_at      TIMESTAMPTZ,              -- faces looked for (scan_faces.py resume)
    scanned_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_photos_taken_at ON photos(taken_at);
CREATE INDEX IF NOT EXISTS idx_photos_event ON photos(event_id);
CREATE INDEX IF NOT EXISTS idx_photos_client_analyzed ON photos (client_id, analyzed_at DESC);

-- RAW file shot together with a JPG of the same name (same folder): only the JPG is a photo,
-- the RAW is linked here, path and size only (scan_exif.py, db/raw_companions.sql).
CREATE TABLE IF NOT EXISTS photo_companions (
    id         SERIAL PRIMARY KEY,
    photo_id   INT NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
    path       TEXT UNIQUE NOT NULL,
    file_size  BIGINT,
    added_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_photo_companions_photo ON photo_companions(photo_id);

CREATE TABLE IF NOT EXISTS duplicates (
    id        SERIAL PRIMARY KEY,
    group_id  INT NOT NULL,
    photo_id  INT NOT NULL UNIQUE REFERENCES photos(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS faces (
    id              SERIAL PRIMARY KEY,
    photo_id        INT NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
    bbox            INT[],                  -- [x, y, w, h] in the 512 px preview's pixels
    work_bbox       INT[],                  -- [x, y, w, h] in the work copy's pixels
    person_cluster  INT,                    -- filled in Phase 4
    embedding       REAL[],                 -- face fingerprint (512 numbers)
    score           REAL                    -- detector confidence
);

-- Names given to face clusters in the web app (web/). Used by organize_photos.py.
CREATE TABLE IF NOT EXISTS people (
    cluster  INT PRIMARY KEY,
    name     TEXT NOT NULL
);

-- Duplicates moved to duplicates_backup/ (by the web app or remove_duplicates.py --apply).
CREATE TABLE IF NOT EXISTS duplicate_backups (
    id            SERIAL PRIMARY KEY,
    client_id     INT REFERENCES clients(id) ON DELETE CASCADE,
    original_path TEXT NOT NULL,
    backup_path   TEXT NOT NULL,
    file_size     BIGINT,
    moved_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Import jobs: state of each folder import (survives refresh and server restart)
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
