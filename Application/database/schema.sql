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
    label       TEXT,                       -- folder path, e.g. 'marriage/wedding', 'birthday'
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
ALTER TABLE photos ADD COLUMN IF NOT EXISTS faces_min_px INT;     -- smallest face size the faces were looked for at (scan_faces.py --add-missed)
ALTER TABLE photos ADD COLUMN IF NOT EXISTS sim_embedding REAL[];  -- small CLIP picture vector for similar photos (ai/sim_clip.py)
ALTER TABLE photos ADD COLUMN IF NOT EXISTS sim_model TEXT;        -- which model made sim_embedding
ALTER TABLE photos ADD COLUMN IF NOT EXISTS folder_sub_confidence REAL;  -- the sub-folder's own score (classify_events.py), to tune folder_rules.json
ALTER TABLE photos ADD COLUMN IF NOT EXISTS folder_scores JSONB;  -- the photo's own best and 2nd best main/sub folder with scores (classify_events.py): Review guesses, ai/tune_folders.py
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

-- ---------- folders by what is in the photo (classify_events.py, folder_rules.json) ----------
-- events.label is the folder path: "marriage/wedding" (main/sub) or "birthday" (one level),
-- "marriage/wedding 14 dec" when the same folder is on more than one day
ALTER TABLE events ADD COLUMN IF NOT EXISTS auto_key TEXT;                              -- "<path>|<day>" it was built for
ALTER TABLE events ADD COLUMN IF NOT EXISTS label_manual BOOLEAN NOT NULL DEFAULT false; -- renamed by hand: keeps its name
ALTER TABLE photos ADD COLUMN IF NOT EXISTS folder_manual BOOLEAN NOT NULL DEFAULT false; -- moved by hand: never re-sorted
ALTER TABLE photos ADD COLUMN IF NOT EXISTS folder_auto TEXT;            -- the folder the model chose ("unsorted" if unsure)
ALTER TABLE photos ADD COLUMN IF NOT EXISTS folder_confidence REAL;      -- how sure, 0..1 (main folder)
ALTER TABLE photos ADD COLUMN IF NOT EXISTS clip_embedding REAL[];       -- CLIP picture vector, re-sorting is instant
ALTER TABLE photos ADD COLUMN IF NOT EXISTS clip_model TEXT;             -- which model made it

-- ---------- Backup > Similar: photos that were not the best of their similar group ----------
-- "Move the rest to Backup" moves the file (and its RAW companions) to backup/similar/ and keeps
-- everything needed to put it back: the photo row, its faces, companions, album places, Best
-- Photos group place and guest matches (snapshot). Restore moves the file back to original_path.
CREATE TABLE IF NOT EXISTS similar_backups (
    id            SERIAL PRIMARY KEY,
    client_id     INT REFERENCES clients(id) ON DELETE CASCADE,
    photo_id      INT NOT NULL,              -- the id it had, and gets back on restore
    group_id      INT,                       -- its similar group
    original_path TEXT NOT NULL,
    backup_path   TEXT NOT NULL,
    file_size     BIGINT,
    taken_at      TIMESTAMP,
    companions    JSONB NOT NULL DEFAULT '[]', -- [{ "original": ..., "backup": ... }] RAW files moved with it
    snapshot      JSONB NOT NULL,
    moved_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_similar_backups_client ON similar_backups (client_id, group_id);

-- Duplicates and Review (blurry / eyes) moves keep the photo like Backup > Similar does: the id it
-- had and a snapshot of its row, faces, album places, ..., so Restore brings it back with the same
-- person numbers. Rows moved before this have no snapshot and cannot be restored by the app.
ALTER TABLE duplicate_backups ADD COLUMN IF NOT EXISTS photo_id INT;
ALTER TABLE duplicate_backups ADD COLUMN IF NOT EXISTS snapshot JSONB;
ALTER TABLE review_backups ADD COLUMN IF NOT EXISTS photo_id INT;
ALTER TABLE review_backups ADD COLUMN IF NOT EXISTS snapshot JSONB;

-- People whose faces are only on photos in a backup. They are hidden (no face row), but their
-- number and name are kept: cleanups must not delete the name, regrouping must not reuse the number.
CREATE OR REPLACE VIEW backed_up_clusters AS
SELECT DISTINCT (f->>'person_cluster')::int AS cluster
FROM (SELECT snapshot FROM similar_backups
      UNION ALL SELECT snapshot FROM duplicate_backups WHERE snapshot IS NOT NULL
      UNION ALL SELECT snapshot FROM review_backups WHERE snapshot IS NOT NULL) s,
     jsonb_array_elements(coalesce(s.snapshot->'faces', '[]')) f
WHERE f->>'person_cluster' IS NOT NULL;

-- Clients/<folder>/: each client's own folder (ai/client_folders.py). The folder name is chosen
-- once (Title Case of the name, "Dolon (2)" for a second client with the same name) and kept,
-- also when the client is renamed. client_file = where the photo is inside it now: its event
-- folder, or Backup/<Similar|Duplicate|Blur>/ (then the row is in a *_backups table).
-- The source file (photos.path) is never moved or changed.
ALTER TABLE clients ADD COLUMN IF NOT EXISTS folder TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS clients_folder_unique ON clients (lower(folder));
ALTER TABLE photos ADD COLUMN IF NOT EXISTS client_file TEXT;
ALTER TABLE photo_companions ADD COLUMN IF NOT EXISTS client_file TEXT;
-- RAW companions moved to Backup with their photo (as similar_backups.companions)
ALTER TABLE duplicate_backups ADD COLUMN IF NOT EXISTS companions JSONB NOT NULL DEFAULT '[]';
ALTER TABLE review_backups ADD COLUMN IF NOT EXISTS companions JSONB NOT NULL DEFAULT '[]';

-- ---------- people that stay the same ----------
-- One row per person ("Person <cluster>"). cluster_faces.py finds each person again after new photos
-- or a new face scan, by the average face in person_anchors, and keeps the number. So names
-- (people), guest links (guest_person_links) and People/<name>/ stay with the right person.
CREATE TABLE IF NOT EXISTS persons (
    cluster    INT PRIMARY KEY,
    client_id  INT REFERENCES clients(id) ON DELETE CASCADE
);
-- The average face (length 1). Two people merged by hand keep both averages, so the next grouping
-- puts them together again instead of splitting them.
CREATE TABLE IF NOT EXISTS person_anchors (
    id         SERIAL PRIMARY KEY,
    cluster    INT NOT NULL REFERENCES persons(cluster) ON DELETE CASCADE,
    embedding  REAL[] NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_person_anchors_cluster ON person_anchors(cluster);

-- people from before these tables (does nothing once they are in)
INSERT INTO persons (cluster, client_id)
SELECT f.person_cluster, min(p.client_id) FROM faces f JOIN photos p ON p.id = f.photo_id
WHERE f.person_cluster IS NOT NULL AND f.person_cluster NOT IN (SELECT cluster FROM persons)
GROUP BY f.person_cluster ON CONFLICT DO NOTHING;
INSERT INTO person_anchors (cluster, embedding)
SELECT cluster, array_agg(v ORDER BY i) FROM (
    SELECT f.person_cluster AS cluster, e.i, avg(e.v)::real AS v
    FROM faces f, unnest(f.embedding) WITH ORDINALITY e(v, i)
    WHERE f.person_cluster IN (SELECT cluster FROM persons EXCEPT SELECT cluster FROM person_anchors)
    GROUP BY f.person_cluster, e.i) x
GROUP BY cluster;

-- Two people you said are NOT the same person (People tab: "Not the same"): the merge suggestion
-- for them is not shown again. a < b.
CREATE TABLE IF NOT EXISTS person_not_same (
    a  INT NOT NULL REFERENCES persons(cluster) ON DELETE CASCADE,
    b  INT NOT NULL REFERENCES persons(cluster) ON DELETE CASCADE,
    PRIMARY KEY (a, b)
);
