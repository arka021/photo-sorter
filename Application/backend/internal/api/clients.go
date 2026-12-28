package api

// Clients, their events and people, and the overview: request handlers.

import (
	"context"
	"fmt"
	"net/http"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

const dupGroupsOfClient = `
	(SELECT count(*) FROM (SELECT d.group_id FROM duplicates d
	   WHERE d.group_id IN (SELECT d2.group_id FROM duplicates d2 JOIN photos p2 ON p2.id = d2.photo_id
	                        WHERE p2.client_id = c.id)
	   GROUP BY d.group_id HAVING count(*) > 1) g)::int`

func needClient(ctx context.Context, q querier, id int) (J, error) {
	client, err := one(ctx, q, "SELECT id, name FROM clients WHERE id = $1", id)
	if err == nil && client == nil {
		err = fail(404, "Client not found")
	}
	return client, err
}

// blurrySQL reads ?blur=<face limit>,<photo limit>: the photos that are in the Blurry tab with
// these slider values, so the event pages can leave them out. Photos marked "Keep" are not blurry.
// The result is a condition on the photos table with this alias.
func blurrySQL(r *http.Request) (func(alias string) string, error) {
	blur := r.URL.Query().Get("blur")
	if blur == "" {
		return func(string) string { return "false" }, nil
	}
	parts := strings.Split(blur, ",")
	if len(parts) != 2 {
		return nil, fail(400, "Bad blur limits")
	}
	limits := [2]string{}
	for i, p := range parts {
		f, is := number(p)
		if !is {
			return nil, fail(400, "Bad blur limits")
		}
		limits[i] = strconv.FormatFloat(f, 'g', -1, 64) // written by us, so safe inside the SQL
	}
	return func(a string) string {
		return fmt.Sprintf(`(%[1]s.blur_score IS NOT NULL AND NOT %[1]s.keep_blurry AND %[1]s.blur_score <
			CASE WHEN %[1]s.blur_source = 'face' THEN (%[2]s)::float8 ELSE (%[3]s)::float8 END)`, a, limits[0], limits[1])
	}, nil
}

func (s *Server) getHealth(w http.ResponseWriter, r *http.Request) error {
	platform := runtime.GOOS
	if platform == "windows" {
		platform = "win32" // the name the page knows
	}
	info := J{
		"db": true, "python": s.cfg.Python, "root": s.cfg.Root, "platform": platform,
		"folders": J{"clients": s.cfg.ClientsDir, "data": s.cfg.DataDir, "previews": s.cfg.PreviewDir},
	}
	pool, err := s.db.get(r.Context())
	if err == nil {
		_, err = execSQL(r.Context(), pool, "SELECT 1")
	}
	if err != nil {
		info["db"], info["error"] = false, errText(err)
	}
	return ok(w, info)
}

func (s *Server) getStats(w http.ResponseWriter, r *http.Request) error {
	pool, err := s.db.get(r.Context())
	if err != nil {
		return err
	}
	row, err := one(r.Context(), pool, `
		SELECT (SELECT count(*) FROM clients)::int AS clients,
		       (SELECT count(*) FROM photos)::int AS photos,
		       (SELECT count(*) FROM duplicate_backups)::int AS backups,
		       (SELECT count(DISTINCT person_cluster) FROM faces)::int AS people`)
	if err != nil {
		return err
	}
	return ok(w, row)
}

func (s *Server) getClients(w http.ResponseWriter, r *http.Request) error {
	pool, err := s.db.get(r.Context())
	if err != nil {
		return err
	}
	rows, err := query(r.Context(), pool, `
		SELECT c.id, c.name, c.created_at, c.folder,
		       (SELECT count(*) FROM photos p WHERE p.client_id = c.id)::int AS photos,
		       (SELECT count(*) FROM events e WHERE e.client_id = c.id)::int AS events,
		       (SELECT count(*) FROM duplicate_backups b WHERE b.client_id = c.id)::int AS backups,
		       `+dupGroupsOfClient+` AS dup_groups,
		       (SELECT array_agg(id) FROM (SELECT p.id FROM photos p
		          WHERE p.client_id = c.id AND p.preview_path IS NOT NULL
		          ORDER BY md5(p.id::text) LIMIT 3) s) AS covers
		FROM clients c ORDER BY c.id DESC`)
	if err != nil {
		return err
	}
	for _, c := range rows {
		c["covers"], c["exported"] = intsOf(c, "covers"), exists(s.clientDir(strOf(c, "folder")))
	}
	return ok(w, rows)
}

func (s *Server) getClient(w http.ResponseWriter, r *http.Request) error {
	id, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	blurry, err := blurrySQL(r)
	if err != nil {
		return err
	}
	ctx := r.Context()
	pool, err := s.db.get(ctx)
	if err != nil {
		return err
	}
	client, err := one(ctx, pool, `
		SELECT c.id, c.name, c.created_at, c.folder,
		       (SELECT count(*) FROM photos p WHERE p.client_id = c.id)::int AS photos,
		       (SELECT count(*) FROM duplicate_backups b WHERE b.client_id = c.id)::int AS backups,
		       (SELECT count(*) FROM review_backups b WHERE b.client_id = c.id)::int AS review_backups,
		       (SELECT count(*) FROM similar_backups b WHERE b.client_id = c.id)::int AS similar_backups,
		       (SELECT count(*) FROM albums a WHERE a.client_id = c.id)::int AS albums,
		       EXISTS (SELECT 1 FROM best_groups g WHERE g.client_id = c.id) AS best_group,
		       `+dupGroupsOfClient+` AS dup_groups,
		       (SELECT count(DISTINCT f.person_cluster) FROM faces f JOIN photos p ON p.id = f.photo_id
		         WHERE p.client_id = c.id)::int AS people
		FROM clients c WHERE c.id = $1`, id)
	if err != nil {
		return err
	}
	if client == nil {
		return fail(404, "Client not found")
	}
	events, err := query(ctx, pool, `
		SELECT e.id, e.label, e.started_at, e.ended_at,
		       (SELECT count(*) FROM photos p WHERE p.event_id = e.id AND NOT `+blurry("p")+`)::int AS photos,
		       (SELECT array_agg(id) FROM (SELECT p2.id FROM photos p2
		          WHERE p2.event_id = e.id AND p2.preview_path IS NOT NULL AND NOT `+blurry("p2")+`
		          ORDER BY p2.taken_at, p2.id LIMIT 6) s) AS samples
		FROM events e WHERE e.client_id = $1 ORDER BY e.started_at`, id)
	if err != nil {
		return err
	}
	shown := []J{}
	for _, e := range events {
		if intOf(e, "photos") > 0 {
			e["samples"] = intsOf(e, "samples")
			shown = append(shown, e)
		}
	}
	noEvent, err := one(ctx, pool, `
		SELECT count(*)::int AS photos,
		       (SELECT array_agg(id) FROM (SELECT p2.id FROM photos p2
		          WHERE p2.client_id = $1 AND p2.event_id IS NULL AND p2.preview_path IS NOT NULL AND NOT `+blurry("p2")+`
		          ORDER BY p2.id LIMIT 6) s) AS samples
		FROM photos p WHERE p.client_id = $1 AND p.event_id IS NULL AND NOT `+blurry("p"), id)
	if err != nil {
		return err
	}
	noEvent["samples"] = intsOf(noEvent, "samples")
	dir := s.clientDir(strOf(client, "folder")) // Clients/<Client>/
	client["exported"], client["sortedPath"], client["clientPath"] = exists(dir), strOrNil(dir), strOrNil(dir)
	client["events"], client["noEvent"] = shown, noEvent
	return ok(w, client)
}

// Delete a client and everything the pipeline made for it. Original photos are NOT touched: only
// database rows, previews and work copies. Its folder in Clients/ stays on disk: it can hold the
// only copy of photos whose source is gone. It is not reused for another client with the same name.
func (s *Server) deleteClient(w http.ResponseWriter, r *http.Request) error {
	id, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	j := s.jobs
	j.mu.Lock()
	if j.job.running && (same(j.job.clientID, &id) || j.job.kind != "import") {
		err = fail(409, `Wait for "%s" to finish first`, j.job.title)
	}
	j.mu.Unlock()
	if err != nil {
		return err
	}
	ctx := r.Context()
	pool, err := s.db.get(ctx)
	if err != nil {
		return err
	}
	client, err := one(ctx, pool, "SELECT id, name, folder FROM clients WHERE id = $1", id)
	if err != nil {
		return err
	}
	if client == nil {
		return fail(404, "Client not found")
	}
	files := []string{} // previews/ and work/
	photos := 0
	err = transaction(ctx, pool, func(tx pgx.Tx) error {
		rows, err := query(ctx, tx, "SELECT preview_path, work_path FROM photos WHERE client_id = $1", id)
		if err != nil {
			return err
		}
		photos = len(rows)
		for _, p := range rows {
			for _, f := range []string{strOf(p, "preview_path"), strOf(p, "work_path")} {
				if f != "" {
					files = append(files, f)
				}
			}
		}
		for _, sql := range []string{
			"DELETE FROM photos WHERE client_id = $1", // faces + duplicates cascade
			"DELETE FROM events WHERE client_id = $1",
			"DELETE FROM clients WHERE id = $1", // duplicate_backups cascade
		} {
			if _, err := execSQL(ctx, tx, sql, id); err != nil {
				return err
			}
		}
		// names of people only in a backup stay
		_, err = execSQL(ctx, tx, `DELETE FROM people WHERE cluster NOT IN (SELECT DISTINCT person_cluster FROM faces WHERE person_cluster IS NOT NULL)
			AND cluster NOT IN (SELECT cluster FROM backed_up_clusters) AND cluster NOT IN (SELECT cluster FROM persons)`)
		return err
	})
	if err != nil {
		return err
	}
	for _, f := range files {
		removeFile(f)
	}
	var kept any
	if dir := s.clientDir(strOf(client, "folder")); exists(dir) {
		kept = dir
	}
	// a finished import of this client is no longer shown (its photos are gone)
	j.mu.Lock()
	if !j.job.running && same(j.job.clientID, &id) {
		j.job.importID, j.job.status, j.job.clientID, j.job.summary = 0, nil, nil, nil
	}
	j.mu.Unlock()
	return ok(w, J{"ok": true, "name": client["name"], "photos": photos, "previews": len(files), "sortedRemoved": false, "folderKept": kept})
}

func (s *Server) postClientReveal(w http.ResponseWriter, r *http.Request) error {
	id, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	pool, err := s.db.get(r.Context())
	if err != nil {
		return err
	}
	client, err := one(r.Context(), pool, "SELECT folder FROM clients WHERE id = $1", id)
	if err != nil {
		return err
	}
	if client == nil {
		return fail(404, "Client not found")
	}
	dir := s.clientDir(strOf(client, "folder"))
	if !exists(dir) {
		return fail(404, `The client folder is not built yet. Click "Update client folder".`)
	}
	reveal(dir, false)
	return ok(w, J{"ok": true})
}

func (s *Server) getEvent(w http.ResponseWriter, r *http.Request) error {
	id, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	blurry, err := blurrySQL(r)
	if err != nil {
		return err
	}
	pool, err := s.db.get(r.Context())
	if err != nil {
		return err
	}
	event, err := one(r.Context(), pool, `
		SELECT e.id, e.label, e.started_at, e.ended_at, e.client_id, c.name AS client_name,
		       (SELECT count(*) FROM photos p WHERE p.event_id = e.id AND NOT `+blurry("p")+`)::int AS photos,
		       (SELECT count(*) FROM photos p WHERE p.event_id = e.id AND `+blurry("p")+`)::int AS hidden
		FROM events e LEFT JOIN clients c ON c.id = e.client_id WHERE e.id = $1`, id)
	if err != nil {
		return err
	}
	if event == nil {
		return fail(404, "Event not found")
	}
	return ok(w, event)
}

var dayInLabel = regexp.MustCompile(` \d{1,2} [a-z]{3}( \d+)?$`)

// Rename a folder. No two folders of a client may share a name (same rule as rebuild_folders() in
// ai/classify_events.py): different days get different names, e.g. "marriage/wedding 14 dec".
// A name typed here is kept when the folders are sorted again (events.label_manual).
func (s *Server) patchEvent(w http.ResponseWriter, r *http.Request) error {
	id, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	body, err := readBody(w, r)
	if err != nil {
		return err
	}
	var label any
	if trimmed(body["label"]) != "" {
		if label, err = cleanLabel(body["label"]); err != nil {
			return err
		}
	}
	ctx := r.Context()
	pool, err := s.db.get(ctx)
	if err != nil {
		return err
	}
	event, err := one(ctx, pool, "SELECT client_id, started_at FROM events WHERE id = $1", id)
	if err != nil {
		return err
	}
	if event == nil {
		return fail(404, "Event not found")
	}
	client := intPtr(event, "client_id")
	if label != nil {
		other, err := one(ctx, pool, "SELECT 1 AS x FROM events WHERE client_id IS NOT DISTINCT FROM $1 AND label = $2 AND id <> $3 LIMIT 1", client, label, id)
		if err != nil {
			return err
		}
		if other != nil {
			hint := ""
			if day, is := parseTime(event["started_at"]); is {
				base := dayInLabel.ReplaceAllString(label.(string), "") // "biday 14 dec" -> "biday"
				hint = fmt.Sprintf(` For example "%s %s".`, base, strings.ToLower(day.Format("2 Jan")))
			}
			return fail(409, `Another folder is already named "%s". Give this one a different name.%s`, label, hint)
		}
	}
	if _, err := execSQL(ctx, pool, "UPDATE events SET label = $1, label_manual = $2 WHERE id = $3", label, label != nil, id); err != nil {
		return err
	}
	s.sync.add(client) // the event folder in Clients/<Client>/ gets the new name
	return ok(w, J{"ok": true, "label": label})
}

// parseTime reads a TIMESTAMP value ("2026-12-14 18:03:05").
func parseTime(v any) (time.Time, bool) {
	t, err := time.Parse("2006-01-02 15:04:05.999999", text(v))
	return t, err == nil
}

var (
	personNumber = regexp.MustCompile(`(?i)^(?:person\s*#?\s*)?(\d{1,9})$`)
	phoneLike    = regexp.MustCompile(`^[+\d\s()./-]+$`)
	notDigit     = regexp.MustCompile(`\D`)
)

// peopleSearch reads what was typed in the search box of People: part of a name, a phone number
// (whole, or its last 3 or more digits) or "Person 12". Unused parts are nil. unnamed: "per...",
// on the way to "Person 12", shows everybody without a name.
func peopleSearch(q string) (name, phone, cluster any, unnamed bool) {
	q = strings.TrimSpace(q)
	if q == "" {
		return nil, nil, nil, false
	}
	name = "%" + strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(q) + "%"
	if m := personNumber.FindStringSubmatch(q); m != nil {
		n, _ := strconv.Atoi(m[1])
		cluster = n
	}
	if phoneLike.MatchString(q) {
		digits := notDigit.ReplaceAllString(q, "")
		if len(digits) > 10 { // +91 98765 43210, 098765 43210
			digits = digits[len(digits)-10:]
		}
		if len(digits) >= 3 {
			phone = "%" + digits
		}
	}
	return name, phone, cluster, len(q) >= 3 && strings.HasPrefix("person", strings.ToLower(q))
}

// Everybody, or those that ?q= finds. The phone number of a linked guest is only for this app: the
// guest app never sends it.
func (s *Server) getPeople(w http.ResponseWriter, r *http.Request) error {
	client, err := queryInt(r, "client")
	if err != nil {
		return err
	}
	ctx := r.Context()
	pool, err := s.db.get(ctx)
	if err != nil {
		return err
	}
	name, phone, cluster, unnamed := peopleSearch(r.URL.Query().Get("q"))
	rows, err := query(ctx, pool, `
		SELECT x.*, c.name AS client_name, l.id AS link_id, l.status AS link_status, v.name AS guest_name, trim(v.phone) AS guest_phone FROM (
		  SELECT f.person_cluster AS cluster, pe.name,
		         count(DISTINCT f.photo_id)::int AS photos,
		         min(p.client_id) AS client_id,
		         (array_agg(f.photo_id ORDER BY f.bbox[3] * f.bbox[4] DESC))[1] AS photo_id,
		         string_to_array((array_agg(array_to_string(f.bbox, ',') ORDER BY f.bbox[3] * f.bbox[4] DESC))[1], ',')::int[] AS bbox
		  FROM faces f
		  JOIN photos p ON p.id = f.photo_id
		  LEFT JOIN people pe ON pe.cluster = f.person_cluster
		  WHERE f.person_cluster IS NOT NULL AND ($1::int IS NULL OR p.client_id = $1)
		  GROUP BY f.person_cluster, pe.name) x
		LEFT JOIN clients c ON c.id = x.client_id
		LEFT JOIN guest_person_links l ON l.cluster = x.cluster AND l.status IN ('auto', 'approved')
		LEFT JOIN guest_visitors v ON v.id = l.guest_id
		WHERE $2::text IS NULL OR x.name ILIKE $2 OR v.name ILIKE $2 OR trim(v.phone) LIKE $3::text
		   OR x.cluster = $4::int OR ($5::bool AND x.name IS NULL)
		ORDER BY x.photos DESC, x.cluster`, client, name, phone, cluster, unnamed)
	if err != nil {
		return err
	}
	w.Header().Set("Cache-Control", "no-store")
	return ok(w, rows)
}

func (s *Server) putPerson(w http.ResponseWriter, r *http.Request) error {
	cluster, err := pathInt(r, "cluster")
	if err != nil {
		return err
	}
	body, err := readBody(w, r)
	if err != nil {
		return err
	}
	name := trimmed(body["name"])
	ctx := r.Context()
	pool, err := s.db.get(ctx)
	if err != nil {
		return err
	}
	if name != "" {
		_, err = execSQL(ctx, pool, `INSERT INTO people (cluster, name) VALUES ($1, $2)
			ON CONFLICT (cluster) DO UPDATE SET name = EXCLUDED.name, guest_id = NULL`, cluster, name) // yours now, not the guest's
	} else {
		_, err = execSQL(ctx, pool, "DELETE FROM people WHERE cluster = $1", cluster)
	}
	if err != nil {
		return err
	}
	clients, err := query(ctx, pool, "SELECT DISTINCT p.client_id FROM faces f JOIN photos p ON p.id = f.photo_id WHERE f.person_cluster = $1", cluster)
	if err != nil {
		return err
	}
	for _, c := range clients {
		s.sync.add(intPtr(c, "client_id")) // People/<name>/ in Clients/<Client>/
	}
	return ok(w, J{"ok": true, "cluster": cluster, "name": strOrNil(name)})
}
