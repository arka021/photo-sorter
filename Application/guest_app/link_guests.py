"""
Link a guest (name, phone, selfie) to the matching person in the photos of the event's client.

- clear match (LINK_AUTO or more, and LINK_GAP better than the next person): the person gets the
  guest's name by itself, status "auto";
- anything less sure (LINK_REVIEW or more) waits as "pending" on the Guests page of the main app,
  and also when: two people are about as alike, you named the person yourself, another guest is
  linked to the person already, you rejected a link of this guest before, or this phone number is
  linked to somebody else;
- no match: nothing now. Run as a script (a step of every import) it tries again.

A name typed in the main app (people.guest_id is NULL) is never changed here.
main.py calls link_guest() after each selfie. The face fingerprint and small face picture are
deleted when the guest is linked, or after GUEST_FACE_DAYS.

Usage (from Application/guest_app):
    ..\\ai\\venv\\Scripts\\python.exe link_guests.py               # every client
    ..\\ai\\venv\\Scripts\\python.exe link_guests.py --client 3    # one client
"""

import os

import db
import matcher
from cluster_faces import PEOPLE_LOCK
from scan_exif import client_filter

# Measured with 140 faces of 138 photos against each other: at these limits 49 were clear, 47 of them
# the person the grouping says. Strangers reached 0.73.
AUTO = float(os.getenv("LINK_AUTO", "0.80"))
GAP = float(os.getenv("LINK_GAP", "0.10"))
REVIEW = float(os.getenv("LINK_REVIEW", "0.65"))
FACE_DAYS = float(os.getenv("GUEST_FACE_DAYS", "30"))


def forget_old_faces(cur):
    cur.execute("UPDATE guest_visitors SET face_embedding = NULL, face_crop = NULL, face_until = NULL "
                "WHERE face_until < now()")


def link_guest(guest_id):
    """Returns "auto", "pending", or None (no match, or already linked)."""
    with db.get_conn() as conn, conn.cursor() as cur:
        cur.execute("SELECT pg_advisory_xact_lock(%s)", (PEOPLE_LOCK,))
        return _link(cur, guest_id)


def _link(cur, guest_id):
    cur.execute("SELECT v.name, v.face_embedding, e.client_id FROM guest_visitors v "
                "JOIN guest_events e ON e.id = v.event_id WHERE v.id = %s", (guest_id,))
    row = cur.fetchone()
    if not row or row[1] is None or row[2] is None:
        return None
    name, embedding, client_id = row
    cur.execute("DELETE FROM guest_person_links WHERE guest_id = %s AND status = 'pending'", (guest_id,))
    cur.execute("SELECT cluster, status FROM guest_person_links WHERE guest_id = %s", (guest_id,))
    before = dict(cur.fetchall())
    linked = next((c for c, status in before.items() if status != "rejected"), None)

    people = matcher.find_people(cur, client_id, embedding)
    best = [(c, s) for c, s in people if s >= REVIEW]
    if not best:
        return None
    cluster, score = best[0]
    close = len(people) > 1 and score - people[1][1] < GAP
    if linked is not None and linked == cluster:
        # the same person again: a name that came from this guest follows the guest
        cur.execute("UPDATE people SET name = %s WHERE cluster = %s AND guest_id = %s", (name, cluster, guest_id))
        _forget_face(cur, guest_id)
        return None

    cur.execute("SELECT 1 FROM people WHERE cluster = %s AND guest_id IS NULL", (cluster,))
    named = cur.fetchone() is not None
    cur.execute("SELECT 1 FROM guest_person_links WHERE cluster = %s AND guest_id <> %s "
                "AND status IN ('auto', 'approved')", (cluster, guest_id))
    claimed = cur.fetchone() is not None
    reason = ("other-face" if linked is not None else "rejected-before" if before else "named" if named
              else "claimed" if claimed else "weak" if score < AUTO else "close" if close else None)
    if reason is None:
        cur.execute("INSERT INTO guest_person_links (guest_id, cluster, similarity, status, decided_at) "
                    "VALUES (%s, %s, %s, 'auto', now())", (guest_id, cluster, round(score, 4)))
        cur.execute("INSERT INTO people (cluster, name, guest_id) VALUES (%s, %s, %s) ON CONFLICT (cluster) DO UPDATE "
                    "SET name = EXCLUDED.name, guest_id = EXCLUDED.guest_id WHERE people.guest_id IS NOT NULL",
                    (cluster, name, guest_id))
        _forget_face(cur, guest_id)
        return "auto"
    # the best one, and the next one when it is about as alike; never one that was rejected
    ask = [b for b in best[:2] if score - b[1] < GAP and before.get(b[0]) is None]
    for c, s in ask:
        cur.execute("INSERT INTO guest_person_links (guest_id, cluster, similarity, status, reason) "
                    "VALUES (%s, %s, %s, 'pending', %s)", (guest_id, c, round(s, 4), reason))
    return "pending" if ask else None


def _forget_face(cur, guest_id):
    cur.execute("UPDATE guest_visitors SET face_embedding = NULL, face_crop = NULL, face_until = NULL WHERE id = %s",
                (guest_id,))


def main():
    client_id = client_filter()
    with db.get_conn() as conn, conn.cursor() as cur:
        cur.execute("SELECT to_regclass('guest_person_links') IS NOT NULL")
        if not cur.fetchone()[0]:
            print("No guests yet")
            return
        forget_old_faces(cur)
    guests = db.fetch_all(
        "SELECT v.id FROM guest_visitors v JOIN guest_events e ON e.id = v.event_id "
        "WHERE v.face_embedding IS NOT NULL AND e.client_id IS NOT NULL AND (%s::int IS NULL OR e.client_id = %s) "
        "ORDER BY e.client_id, v.id", (client_id, client_id))
    print(f"Looking for {len(guests)} guests without a person")
    result = {"auto": 0, "pending": 0}
    for i, guest in enumerate(guests, 1):
        status = link_guest(guest["id"])
        if status:
            result[status] += 1
        if i % 20 == 0 or i == len(guests):
            print(f"  done {i}/{len(guests)} guests")
    print(f"Finished. {result['auto']} linked, {result['pending']} waiting for your review.")


if __name__ == "__main__":
    main()
