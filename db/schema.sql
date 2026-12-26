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

-- Review page: blurry photos and closed eyes (ai/quality_check.py).
-- Scores are stored, not yes/no, so the thresholds can change without a new scan.
-- ALTER ... IF NOT EXISTS: also safe on a database that already has photos.

-- One result per photo. blur_score = variance of the Laplacian: LOWER means blurrier.
ALTER TABLE photos ADD COLUMN IF NOT EXISTS blur_score REAL;
ALTER TABLE photos ADD COLUMN IF NOT EXISTS blur_source TEXT;               -- 'face' or 'photo': the area measured
ALTER TABLE photos ADD COLUMN IF NOT EXISTS quality_checked_at TIMESTAMPTZ; -- NULL = not checked yet
-- "Keep" in the web app: the result was wrong, do not show this photo in that tab again.
-- On photos, not faces, because scan_faces.py deletes and re-creates the faces rows.
ALTER TABLE photos ADD COLUMN IF NOT EXISTS keep_blurry BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE photos ADD COLUMN IF NOT EXISTS keep_eyes BOOLEAN NOT NULL DEFAULT false;

-- One result per face. Blink scores go from 0 (open) to 1 (closed).
ALTER TABLE faces ADD COLUMN IF NOT EXISTS sharpness REAL;
ALTER TABLE faces ADD COLUMN IF NOT EXISTS blink_left REAL;
ALTER TABLE faces ADD COLUMN IF NOT EXISTS blink_right REAL;
-- 'ok' = scores stored, 'small' = background face, ignored, 'unreadable' = eyes could not be
-- measured (this does NOT mean open), NULL = not checked yet
ALTER TABLE faces ADD COLUMN IF NOT EXISTS eye_status TEXT;

-- Photos moved to review_backup/ after the user confirmed it on the Review page.
CREATE TABLE IF NOT EXISTS review_backups (
    id            SERIAL PRIMARY KEY,
    client_id     INT REFERENCES clients(id) ON DELETE CASCADE,
    original_path TEXT NOT NULL,
    backup_path   TEXT NOT NULL,
    file_size     BIGINT,
    reason        TEXT NOT NULL,            -- 'blurry' or 'eyes'
    moved_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Similar photos (burst shots) and the best one of each group (ai/group_similar.py).
-- Photos with the same similar_group belong together; NULL = nothing similar was found.
ALTER TABLE photos ADD COLUMN IF NOT EXISTS similar_group INT;
ALTER TABLE photos ADD COLUMN IF NOT EXISTS exposure_score REAL;  -- 0 (far too dark or bright) to 1 (good)
ALTER TABLE photos ADD COLUMN IF NOT EXISTS best_score REAL;      -- 0 to 100, compared inside its group only
-- "Make best" in the web app. Separate from best_score, so grouping again keeps the user's choice.
-- The best photo of a group = picked_best first, then the highest best_score.
ALTER TABLE photos ADD COLUMN IF NOT EXISTS picked_best BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS idx_photos_similar ON photos(similar_group);

-- Best Photos group: one per client, the starting point for albums (web app).
CREATE TABLE IF NOT EXISTS best_groups (
    client_id   INT PRIMARY KEY REFERENCES clients(id) ON DELETE CASCADE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- 'auto' = collected by the app, 'added' / 'removed' = by hand. Removed photos keep their row,
-- so collecting again replaces only the 'auto' ones and never undoes the user's choices.
CREATE TABLE IF NOT EXISTS best_group_photos (
    client_id  INT NOT NULL REFERENCES best_groups(client_id) ON DELETE CASCADE,
    photo_id   INT NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
    state      TEXT NOT NULL DEFAULT 'auto' CHECK (state IN ('auto', 'added', 'removed')),
    PRIMARY KEY (client_id, photo_id)
);
CREATE INDEX IF NOT EXISTS idx_best_group_photos_photo ON best_group_photos(photo_id);

-- Albums: a name, a cover and photos in order. Exported to albums/<client>/<album name>/.
CREATE TABLE IF NOT EXISTS albums (
    id              SERIAL PRIMARY KEY,
    client_id       INT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    cover_photo_id  INT REFERENCES photos(id) ON DELETE SET NULL,   -- NULL = the first photo
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    exported_at     TIMESTAMPTZ                -- older than updated_at = changed since the last export
);
-- the name is also a folder name, and Windows sees "Wedding" and "wedding" as the same folder
CREATE UNIQUE INDEX IF NOT EXISTS idx_albums_name ON albums(client_id, lower(name));
CREATE TABLE IF NOT EXISTS album_photos (
    album_id  INT NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
    photo_id  INT NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
    position  INT NOT NULL,                    -- 1, 2, 3 ... = order in the album
    PRIMARY KEY (album_id, photo_id)
);
CREATE INDEX IF NOT EXISTS idx_album_photos_photo ON album_photos(photo_id);
ALTER TABLE albums ADD COLUMN IF NOT EXISTS export_path TEXT;  -- folder of the last export
