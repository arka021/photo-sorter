package api

// Guests and the people in the photos: the review of uncertain matches, undo, merging two people and
// deleting a guest. guest_app/link_guests.py makes the links. Names and phone numbers of guests are
// only sent from here: this server listens on this PC, the tunnel only reaches the guest app.

import (
	"context"
	"log"
	"net/http"
	"slices"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
)

// the lock everything takes that changes who is who (PEOPLE_LOCK in ai/cluster_faces.py)
const peopleLock = "SELECT pg_advisory_xact_lock(72001)"

type statement struct {
	sql  string
	args []any
}

func runAll(ctx context.Context, tx pgx.Tx, list ...statement) error {
	for _, s := range list {
		if _, err := execSQL(ctx, tx, s.sql, s.args...); err != nil {
			return err
		}
	}
	return nil
}

func (s *Server) getGuests(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	pool, err := s.db.get(ctx)
	if err != nil {
		return err
	}
	guests, err := query(ctx, pool, `
		SELECT v.id, v.name, trim(v.phone) AS phone, v.marketing_consent AS offers, v.created_at, v.updated_at,
		       e.name AS event_name, e.client_id, v.face_crop IS NOT NULL AND v.face_until > now() AS has_face,
		       (SELECT count(*) FROM guest_matches m WHERE m.guest_id = v.id)::int AS photos
		FROM guest_visitors v JOIN guest_events e ON e.id = v.event_id
		WHERE v.name IS NOT NULL ORDER BY v.updated_at DESC, v.id DESC`)
	if err != nil {
		return err
	}
	links, err := query(ctx, pool, `
		SELECT l.id, l.guest_id, l.cluster, l.similarity, l.status, l.reason, l.created_at,
		       pe.name AS person_name, coalesce(pe.guest_id IS NULL, FALSE) AND pe.name IS NOT NULL AS named_by_you,
		       (SELECT v.name FROM guest_person_links o JOIN guest_visitors v ON v.id = o.guest_id
		        WHERE o.cluster = l.cluster AND o.guest_id <> l.guest_id AND o.status IN ('auto', 'approved')) AS other_guest
		FROM guest_person_links l LEFT JOIN people pe ON pe.cluster = l.cluster
		ORDER BY l.similarity DESC, l.id`)
	if err != nil {
		return err
	}
	w.Header().Set("Cache-Control", "no-store")
	return ok(w, J{"guests": guests, "links": links})
}

// how many guests wait for the review (the number in the menu)
func (s *Server) getGuestsPending(w http.ResponseWriter, r *http.Request) error {
	pool, err := s.db.get(r.Context())
	if err != nil {
		return err
	}
	n, err := one(r.Context(), pool, "SELECT count(DISTINCT guest_id)::int AS pending FROM guest_person_links WHERE status = 'pending'")
	if err != nil {
		return err
	}
	return ok(w, n)
}

// the small picture of the guest's face, kept until the guest is linked
func (s *Server) getGuestFace(w http.ResponseWriter, r *http.Request) error {
	id, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	pool, err := s.db.get(r.Context())
	if err != nil {
		return err
	}
	var jpeg []byte
	err = pool.QueryRow(r.Context(), "SELECT face_crop FROM guest_visitors WHERE id = $1 AND face_until > now()", id).Scan(&jpeg)
	if err != nil && err != pgx.ErrNoRows {
		return err
	}
	if len(jpeg) == 0 {
		return fail(404, "The picture is not kept any more")
	}
	w.Header().Set("Content-Type", "image/jpeg")
	w.Header().Set("Cache-Control", "no-store")
	_, err = w.Write(jpeg)
	return err
}

// approve, reject or undo a link: POST /api/guest/links/{id}/{action}
func (s *Server) postGuestLink(w http.ResponseWriter, r *http.Request) error {
	id, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	action := r.PathValue("action")
	from := map[string][]string{
		"approve": {"pending", "rejected"},
		"reject":  {"pending"},
		"undo":    {"auto", "approved"},
	}[action]
	if from == nil {
		return fail(404, "Unknown address")
	}
	ctx := r.Context()
	pool, err := s.db.get(ctx)
	if err != nil {
		return err
	}
	var client *int
	err = transaction(ctx, pool, func(tx pgx.Tx) error {
		if _, err := execSQL(ctx, tx, peopleLock); err != nil {
			return err
		}
		link, err := one(ctx, tx, `SELECT l.guest_id, l.cluster, l.status, v.name, p.client_id
			FROM guest_person_links l JOIN guest_visitors v ON v.id = l.guest_id JOIN persons p ON p.cluster = l.cluster
			WHERE l.id = $1`, id)
		if err != nil {
			return err
		}
		if link == nil {
			return fail(404, "This link is not there any more. Reload the page.")
		}
		if !slices.Contains(from, strOf(link, "status")) {
			return fail(409, "This was already decided. Reload the page.")
		}
		client = intPtr(link, "client_id")
		guest, cluster := intOf(link, "guest_id"), intOf(link, "cluster")
		const reject = "UPDATE guest_person_links SET status = 'rejected', decided_at = now() WHERE "
		if action != "approve" {
			return runAll(ctx, tx,
				statement{reject + "id = $1", []any{id}},
				// only a name that came from this guest; one you typed stays
				statement{"DELETE FROM people WHERE cluster = $1 AND guest_id = $2 AND $3", []any{cluster, guest, action == "undo"}},
			)
		}
		return runAll(ctx, tx,
			// a person is one guest and a guest is one person: the links this one replaces, with their names
			statement{`DELETE FROM people p USING guest_person_links l WHERE l.cluster = p.cluster AND l.guest_id = p.guest_id
				AND l.status IN ('auto', 'approved') AND (l.cluster = $1 OR l.guest_id = $2)`, []any{cluster, guest}},
			statement{reject + "status IN ('auto', 'approved') AND (cluster = $1 OR guest_id = $2)", []any{cluster, guest}},
			statement{reject + "guest_id = $1 AND status = 'pending' AND id <> $2", []any{guest, id}},
			statement{"UPDATE guest_person_links SET status = 'approved', decided_at = now() WHERE id = $1", []any{id}},
			statement{"INSERT INTO people (cluster, name, guest_id) VALUES ($1, $2, $3) ON CONFLICT (cluster) DO NOTHING",
				[]any{cluster, strOf(link, "name"), guest}},
			statement{"UPDATE guest_visitors SET face_embedding = NULL, face_crop = NULL, face_until = NULL WHERE id = $1", []any{guest}},
		)
	})
	if err != nil {
		return err
	}
	if action != "reject" {
		s.sync.add(client) // People/<name>/ in Clients/<Client>/
	}
	return ok(w, J{"ok": true})
}

// everything about a guest: name, phone, consents, matches, links and the name on the person
func (s *Server) deleteGuest(w http.ResponseWriter, r *http.Request) error {
	id, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	ctx := r.Context()
	pool, err := s.db.get(ctx)
	if err != nil {
		return err
	}
	gone, err := one(ctx, pool, `DELETE FROM guest_visitors v USING guest_events e
		WHERE v.id = $1 AND e.id = v.event_id RETURNING e.client_id`, id)
	if err != nil {
		return err
	}
	if gone == nil {
		return fail(404, "Guest not found")
	}
	s.sync.add(intPtr(gone, "client_id"))
	return ok(w, J{"ok": true})
}

// { into }: the person {cluster} is the same as person `into`, and becomes part of it
func (s *Server) postPersonMerge(w http.ResponseWriter, r *http.Request) error {
	from, err := pathInt(r, "cluster")
	if err != nil {
		return err
	}
	body, err := readBody(w, r)
	if err != nil {
		return err
	}
	n, valid := number(body["into"])
	into := int(n)
	if !valid || float64(into) != n || into == from {
		return fail(400, "Choose the other person")
	}
	s.jobs.mu.Lock()
	running, title := s.jobs.job.running, s.jobs.job.title
	s.jobs.mu.Unlock()
	if running {
		return fail(409, `Wait for "%s" to finish first`, title)
	}
	ctx := r.Context()
	pool, err := s.db.get(ctx)
	if err != nil {
		return err
	}
	var client *int
	shared := 0
	err = transaction(ctx, pool, func(tx pgx.Tx) error {
		if _, err := execSQL(ctx, tx, peopleLock); err != nil {
			return err
		}
		both, err := query(ctx, tx, "SELECT client_id FROM persons WHERE cluster IN ($1, $2)", from, into)
		if err != nil {
			return err
		}
		if len(both) != 2 {
			return fail(404, "Person not found. Reload the page.")
		}
		client = intPtr(both[0], "client_id")
		if !same(client, intPtr(both[1], "client_id")) {
			return fail(400, "These two people are from different clients")
		}
		if sure, _ := body["sure"].(bool); !sure {
			row, err := one(ctx, tx, `SELECT count(DISTINCT a.photo_id)::int AS n FROM faces a JOIN faces b ON b.photo_id = a.photo_id
				WHERE a.person_cluster = $1 AND b.person_cluster = $2`, from, into)
			if err != nil {
				return err
			}
			if shared = intOf(row, "n"); shared > 0 {
				return nil // nothing changed yet: the page asks first
			}
		}
		return mergePeople(ctx, tx, from, into)
	})
	if err != nil {
		return err
	}
	if shared > 0 {
		return ok(w, J{"ok": false, "shared": shared})
	}
	s.sync.add(client)
	return ok(w, J{"ok": true, "cluster": into})
}

func mergePeople(ctx context.Context, tx pgx.Tx, from, into int) error {
	args := []any{from, into}
	list := []statement{
		{"UPDATE faces SET person_cluster = $2 WHERE person_cluster = $1", args},
		// both average faces stay: the next grouping keeps them together (ai/cluster_faces.py)
		{"UPDATE person_anchors SET cluster = $2 WHERE cluster = $1", args},
		// the name: the one you typed wins, then the one of `into`
		{`DELETE FROM people WHERE cluster = $2 AND guest_id IS NOT NULL
			AND EXISTS (SELECT 1 FROM people WHERE cluster = $1 AND guest_id IS NULL)`, args},
		{"UPDATE people SET cluster = $2 WHERE cluster = $1 AND NOT EXISTS (SELECT 1 FROM people WHERE cluster = $2)", args},
		{"DELETE FROM people WHERE cluster = $1", []any{from}},
		// guests linked to both: the decided link stays
		{`DELETE FROM guest_person_links a USING guest_person_links b WHERE a.guest_id = b.guest_id
			AND a.cluster IN ($1, $2) AND b.cluster IN ($1, $2) AND a.cluster <> b.cluster
			AND (array_position(ARRAY['approved','auto','pending','rejected'], a.status), a.cluster = $1)
			  > (array_position(ARRAY['approved','auto','pending','rejected'], b.status), b.cluster = $1)`, args},
		// two guests, one person: the second one goes to the review
		{`UPDATE guest_person_links SET status = 'pending', reason = 'claimed', decided_at = NULL
			WHERE cluster = $1 AND status IN ('auto', 'approved')
			AND EXISTS (SELECT 1 FROM guest_person_links WHERE cluster = $2 AND status IN ('auto', 'approved'))`, args},
		{"UPDATE guest_person_links SET cluster = $2 WHERE cluster = $1", args},
		{"DELETE FROM persons WHERE cluster = $1", []any{from}},
	}
	// photos in a backup remember their people: Restore must bring them back as the merged person
	for _, table := range []string{"similar_backups", "duplicate_backups", "review_backups"} {
		list = append(list, statement{`UPDATE ` + table + ` SET snapshot = jsonb_set(snapshot, '{faces}', (
			SELECT jsonb_agg(CASE WHEN f->>'person_cluster' = $1::int::text THEN f || jsonb_build_object('person_cluster', $2::int) ELSE f END)
			FROM jsonb_array_elements(snapshot->'faces') f))
			WHERE snapshot->'faces' @> jsonb_build_array(jsonb_build_object('person_cluster', $1::int))`, args})
	}
	return runAll(ctx, tx, list...)
}

// watchGuestNames renames People/<name>/ in the client folders when the guest app gave a person a
// name (or a guest changed it). The guest app is another program, so the names are looked at once
// a minute.
func (s *Server) watchGuestNames() {
	known := map[string]string{}
	for ; ; time.Sleep(time.Minute) {
		s.jobs.mu.Lock()
		busy := s.jobs.job.running
		s.jobs.mu.Unlock()
		if busy {
			continue // an import builds the folder itself
		}
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		pool, err := s.db.get(ctx)
		var rows []J
		if err == nil {
			rows, err = query(ctx, pool, `SELECT s.client_id, string_agg(p.cluster || ' ' || p.name, E'\n' ORDER BY p.cluster) AS names
				FROM people p JOIN persons s USING (cluster) WHERE p.guest_id IS NOT NULL AND s.client_id IS NOT NULL GROUP BY 1`)
		}
		cancel()
		if err != nil {
			if !isOffline(err) {
				log.Printf("guest names: %v", err)
			}
			continue
		}
		for _, r := range rows {
			key := strconv.Itoa(intOf(r, "client_id"))
			if known[key] != strOf(r, "names") {
				known[key] = strOf(r, "names")
				s.sync.add(intPtr(r, "client_id"))
			}
		}
	}
}
