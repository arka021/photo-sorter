-- Guest photo delivery, Step 1: events that guests can open, and the guests who sign up.
-- NEW tables only: the photo sorter's own tables (events, photos, faces, ...) are not touched.
-- Safe to run more than once.

BEGIN;

-- one row per event guests can open: /event/<slug>
CREATE TABLE IF NOT EXISTS guest_events (
    id          SERIAL PRIMARY KEY,
    slug        TEXT NOT NULL UNIQUE
                CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),  -- e.g. test, riya-wedding-2026
    name        TEXT NOT NULL,                               -- shown on the guest page
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- one row per guest who signs up for an event
CREATE TABLE IF NOT EXISTS guest_visitors (
    id             SERIAL PRIMARY KEY,
    event_id       INT NOT NULL REFERENCES guest_events(id) ON DELETE CASCADE,
    name           TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 100),
    phone          CHAR(10) NOT NULL CHECK (phone ~ '^[6-9][0-9]{9}$'),  -- 10 digits, no +91
    consent_given  BOOLEAN NOT NULL CHECK (consent_given),              -- must be true
    consent_time   TIMESTAMPTZ NOT NULL DEFAULT now(),
    selfie_path    TEXT,          -- temporary file name in guest_app/tmp_selfies (empty once deleted)
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_guest_visitors_event ON guest_visitors(event_id);

-- Guests only scan the QR code and take a selfie: name and phone are optional.
-- (Their checks still apply when a value is given.)
ALTER TABLE guest_visitors ALTER COLUMN name DROP NOT NULL;
ALTER TABLE guest_visitors ALTER COLUMN phone DROP NOT NULL;

-- a long random key per guest: the guest's page uses it to see its matches and save its selection
ALTER TABLE guest_visitors ADD COLUMN IF NOT EXISTS access_token TEXT UNIQUE;

-- the photos that matched a guest's selfie, and the ones the guest selected
CREATE TABLE IF NOT EXISTS guest_matches (
    guest_id    INT NOT NULL REFERENCES guest_visitors(id) ON DELETE CASCADE,
    photo_id    INT NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
    similarity  REAL NOT NULL,                    -- 0..1, how alike the faces are
    selected    BOOLEAN NOT NULL DEFAULT FALSE,   -- ticked by the guest
    PRIMARY KEY (guest_id, photo_id)
);

-- the test event
INSERT INTO guest_events (slug, name)
VALUES ('test', 'Test event')
ON CONFLICT (slug) DO NOTHING;

COMMIT;
