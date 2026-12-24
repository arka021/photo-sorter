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
    preview_path  TEXT,                     -- filled in Phase 2 (small preview)
    scanned_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_photos_taken_at ON photos(taken_at);
CREATE INDEX IF NOT EXISTS idx_photos_event ON photos(event_id);

CREATE TABLE IF NOT EXISTS duplicates (
    id        SERIAL PRIMARY KEY,
    group_id  INT NOT NULL,
    photo_id  INT NOT NULL UNIQUE REFERENCES photos(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS faces (
    id              SERIAL PRIMARY KEY,
    photo_id        INT NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
    bbox            INT[],                  -- [x, y, w, h]
    person_cluster  INT                     -- filled in Phase 4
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

-- Non-destructive Auto Edit outputs: originals are never changed.
CREATE TABLE IF NOT EXISTS photo_edits (
    photo_id    INT PRIMARY KEY REFERENCES photos(id) ON DELETE CASCADE,
    params      JSONB NOT NULL,
    preset      TEXT,
    output_path TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);