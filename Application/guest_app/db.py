"""
Database access for the guest app, done the SAME way as the ai/ scripts:
settings from the project's .env through ai/scan_exif.load_config(), connection with psycopg2.

    from db import fetch_one, fetch_all, get_event

Importing this module also loads .env, so os.getenv("GUEST_PORT") etc. work afterwards.

Check it on its own (from the project folder):
    .\\ai\\venv\\Scripts\\python.exe guest_app\\db.py
"""

import sys
from contextlib import contextmanager
from pathlib import Path

AI_DIR = Path(__file__).resolve().parent.parent / "ai"  # Application/ai
if str(AI_DIR) not in sys.path:
    sys.path.insert(0, str(AI_DIR))  # so the existing ai/ code can be imported

import psycopg2  # noqa: E402  (imported after the sys.path line on purpose)
import psycopg2.extras  # noqa: E402
from dotenv import load_dotenv  # noqa: E402
from scan_exif import load_config  # noqa: E402  same settings as every ai/ script
from paths import DATA_DIR, ENV_FILE, GUEST_DIR, PREVIEW_DIR, WORK_DIR  # noqa: E402,F401  folders (ai/paths.py)

load_dotenv(ENV_FILE)  # now, so GUEST_PORT, STUDIO_NAME, ... are there as soon as db is imported


@contextmanager
def get_conn():
    """A connection that commits on success, rolls back on error, and is always closed."""
    conn = psycopg2.connect(**load_config(), connect_timeout=5)
    try:
        with conn:  # psycopg2: commit at the end of the block, or rollback if it raised
            yield conn
    finally:
        conn.close()


def fetch_one(sql, params=()):
    """Run a query and return the first row as a dict (or None). Also for INSERT ... RETURNING."""
    with get_conn() as conn, conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
        cur.execute(sql, params)
        return cur.fetchone()


def fetch_all(sql, params=()):
    """Run a query and return every row as a list of dicts."""
    with get_conn() as conn, conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
        cur.execute(sql, params)
        return cur.fetchall()


def get_event(slug):
    """The guest event with this slug ({id, slug, name}), or None if there is no such event."""
    return fetch_one("SELECT id, slug, name FROM guest_events WHERE slug = %s", (slug,))


if __name__ == "__main__":
    event = get_event("test")
    print("Connected. Test event:", event)
