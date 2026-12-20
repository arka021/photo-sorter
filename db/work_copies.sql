-- Work copies: each original photo is opened ONCE (analyze_photos.py). From it an upright
-- 1600 px "work copy" is saved in work/, and the 512 px preview is made from that copy.
-- Face finding then uses only the work copy; the original is never opened again.
--
-- Only adds columns (all empty at first): existing columns and rows are not changed.
-- Run (PowerShell, from the project folder):
--   docker cp db\work_copies.sql photo-sorter-db:/tmp/work_copies.sql
--   docker exec photo-sorter-db psql -U photo -d photo_sorter -v ON_ERROR_STOP=1 -f /tmp/work_copies.sql

BEGIN;

ALTER TABLE photos
    ADD COLUMN IF NOT EXISTS work_path   TEXT,  -- work/<photo id>.jpg, upright, 1600 px long side
    ADD COLUMN IF NOT EXISTS work_width  INT,   -- size of the work copy
    ADD COLUMN IF NOT EXISTS work_height INT,
    ADD COLUMN IF NOT EXISTS orig_width  INT,   -- size of the original, upright (as you see it)
    ADD COLUMN IF NOT EXISTS orig_height INT,
    ADD COLUMN IF NOT EXISTS work_scale  REAL;  -- work_width / orig_width (e.g. 0.2667 for 6000 px)

-- Face box in work-copy pixels [x, y, w, h]. On the original: divide by photos.work_scale.
-- The old column bbox stays as it is (512 px preview pixels): the web app draws faces with it.
ALTER TABLE faces
    ADD COLUMN IF NOT EXISTS work_bbox INT[];

COMMIT;
