-- Guest photo delivery: events that guests can open, the guests who sign up, and their photos.
-- Runs after schema.sql. The only change to the photo sorter's own tables is people.guest_id.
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
    selfie_path    TEXT,          -- not used any more: a selfie is never saved
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_guest_visitors_event ON guest_visitors(event_id);

-- One client = one event: a selfie is only compared with the photos of this client. An event
-- without a client finds nothing. When the client is deleted, its guests stay (SET NULL).
ALTER TABLE guest_events ADD COLUMN IF NOT EXISTS client_id INT UNIQUE REFERENCES clients(id) ON DELETE SET NULL;

-- Guests who came before name and phone were asked have none, so the columns may be empty;
-- every guest with a session must have them (guest_visitors_session_check below).
ALTER TABLE guest_visitors ALTER COLUMN name DROP NOT NULL;
ALTER TABLE guest_visitors ALTER COLUMN phone DROP NOT NULL;

-- old key without an end date: no longer accepted, only kept for the rows that have one
ALTER TABLE guest_visitors ADD COLUMN IF NOT EXISTS access_token TEXT UNIQUE;

-- "send me offers": separate from the consent for the photo search, and off unless ticked
ALTER TABLE guest_visitors ADD COLUMN IF NOT EXISTS marketing_consent BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE guest_visitors ADD COLUMN IF NOT EXISTS marketing_consent_time TIMESTAMPTZ;  -- empty = not given

-- The guest's session. Only the SHA-256 of the random key is stored: whoever reads this table
-- cannot use it to open a guest's photos. After token_expires_at the key is refused.
ALTER TABLE guest_visitors ADD COLUMN IF NOT EXISTS token_hash CHAR(64) UNIQUE;
ALTER TABLE guest_visitors ADD COLUMN IF NOT EXISTS token_expires_at TIMESTAMPTZ;

ALTER TABLE guest_visitors DROP CONSTRAINT IF EXISTS guest_visitors_session_check;
ALTER TABLE guest_visitors ADD CONSTRAINT guest_visitors_session_check
    CHECK (token_hash IS NULL OR (name IS NOT NULL AND phone IS NOT NULL AND token_expires_at IS NOT NULL));
ALTER TABLE guest_visitors DROP CONSTRAINT IF EXISTS guest_visitors_marketing_check;
ALTER TABLE guest_visitors ADD CONSTRAINT guest_visitors_marketing_check
    CHECK (marketing_consent = (marketing_consent_time IS NOT NULL));

-- the photos that matched a guest's selfie, and the ones the guest selected
CREATE TABLE IF NOT EXISTS guest_matches (
    guest_id    INT NOT NULL REFERENCES guest_visitors(id) ON DELETE CASCADE,
    photo_id    INT NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
    similarity  REAL NOT NULL,                    -- 0..1, how alike the faces are
    selected    BOOLEAN NOT NULL DEFAULT FALSE,   -- ticked by the guest
    PRIMARY KEY (guest_id, photo_id)
);

-- ---------- which person in the photos is this guest ----------
-- One guest per phone number and event: signing up again updates the row. Older double rows: the
-- newest one stays.
DELETE FROM guest_visitors a USING guest_visitors b
WHERE a.event_id = b.event_id AND a.phone = b.phone AND a.id < b.id;
CREATE UNIQUE INDEX IF NOT EXISTS guest_visitors_event_phone ON guest_visitors(event_id, phone);
ALTER TABLE guest_visitors ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

-- Kept only until the guest is linked to a person, at most until face_until (GUEST_FACE_DAYS): the
-- face fingerprint, to try again when photos are added, and a small picture of the face for the
-- review. The selfie itself is never stored.
ALTER TABLE guest_visitors ADD COLUMN IF NOT EXISTS face_embedding REAL[];
ALTER TABLE guest_visitors ADD COLUMN IF NOT EXISTS face_crop BYTEA;  -- JPEG, 240 px
ALTER TABLE guest_visitors ADD COLUMN IF NOT EXISTS face_until TIMESTAMPTZ;

-- auto = clear match, pending = waits for the review, approved / rejected = decided in the app.
-- A rejected (or undone) link is kept, so the same guess is not made again.
CREATE TABLE IF NOT EXISTS guest_person_links (
    id          SERIAL PRIMARY KEY,
    guest_id    INT NOT NULL REFERENCES guest_visitors(id) ON DELETE CASCADE,
    cluster     INT NOT NULL REFERENCES persons(cluster) ON DELETE CASCADE,
    similarity  REAL NOT NULL,
    status      TEXT NOT NULL CHECK (status IN ('auto', 'pending', 'approved', 'rejected')),
    reason      TEXT,                               -- why it was not linked by itself (link_guests.py)
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    decided_at  TIMESTAMPTZ,
    UNIQUE (guest_id, cluster)
);
CREATE INDEX IF NOT EXISTS idx_guest_links_cluster ON guest_person_links(cluster);
-- a guest is one person, and a person is one guest
CREATE UNIQUE INDEX IF NOT EXISTS guest_links_one_person ON guest_person_links(guest_id)
    WHERE status IN ('auto', 'approved');
CREATE UNIQUE INDEX IF NOT EXISTS guest_links_one_guest ON guest_person_links(cluster)
    WHERE status IN ('auto', 'approved');

-- Who gave a person the name: NULL = typed in the app (never overwritten), else this guest.
-- Deleting the guest removes that name too.
ALTER TABLE people ADD COLUMN IF NOT EXISTS guest_id INT REFERENCES guest_visitors(id) ON DELETE CASCADE;

-- the test event (not linked to a client yet: guest_events.client_id)
INSERT INTO guest_events (slug, name)
VALUES ('test', 'Test event')
ON CONFLICT (slug) DO NOTHING;

COMMIT;
