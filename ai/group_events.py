"""
Phase 3 (part 1): group a client's photos into events by time.
Photos taken close together (less than GAP_HOURS apart) belong to the same event.
Photos without a date are left without an event.
classify_events.py then splits these events into folders by what is in each photo.

Photos moved to another folder by hand in the web app (photos.folder_manual) keep their folder,
and folders renamed by hand (events.label_manual) are kept, so classify_events.py can give their
photos back to them under the same name.

Usage (from the ai folder, venv active):
    python group_events.py               # every client
    python group_events.py --client 3    # one client
"""

from datetime import timedelta

import psycopg2

from scan_exif import client_filter, load_config

GAP_HOURS = 3


def main():
    only = client_filter()
    conn = psycopg2.connect(**load_config())
    try:
        with conn, conn.cursor() as cur:
            if only is None:
                cur.execute("SELECT id FROM clients ORDER BY id")
                client_ids = [r[0] for r in cur.fetchall()]
            else:
                client_ids = [only]

            for client_id in client_ids:
                cur.execute(
                    """
                    SELECT id, taken_at FROM photos
                    WHERE client_id = %s AND taken_at IS NOT NULL AND NOT folder_manual
                    ORDER BY taken_at
                    """,
                    (client_id,),
                )
                rows = cur.fetchall()
                if not rows:
                    print(f"Client {client_id}: no dated photos, skipped")
                    continue

                # Rebuild this client's events; photos and folder names set by hand stay
                cur.execute(
                    "UPDATE photos SET event_id = NULL WHERE client_id = %s AND NOT folder_manual", (client_id,)
                )
                cur.execute(
                    "DELETE FROM events e WHERE e.client_id = %s AND NOT e.label_manual "
                    "AND NOT EXISTS (SELECT 1 FROM photos p WHERE p.event_id = e.id)",
                    (client_id,),
                )

                gap = timedelta(hours=GAP_HOURS)
                event_id = None
                prev_time = None
                event_count = 0
                for photo_id, taken_at in rows:
                    if prev_time is None or taken_at - prev_time > gap:
                        cur.execute(
                            "INSERT INTO events (client_id, started_at, ended_at) "
                            "VALUES (%s, %s, %s) RETURNING id",
                            (client_id, taken_at, taken_at),
                        )
                        event_id = cur.fetchone()[0]
                        event_count += 1

                    cur.execute("UPDATE photos SET event_id = %s WHERE id = %s", (event_id, photo_id))
                    cur.execute("UPDATE events SET ended_at = %s WHERE id = %s", (taken_at, event_id))
                    prev_time = taken_at

                print(f"Client {client_id}: {len(rows)} photos -> {event_count} events")
    finally:
        conn.close()


if __name__ == "__main__":
    main()