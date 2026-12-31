package api

// Photos: details, files, moving between event folders: request handlers.

import (
	"context"
	"fmt"
	"net/http"
	"path/filepath"
	"slices"
	"strings"
)

func (s *Server) getPhotos(w http.ResponseWriter, r *http.Request) error {
	q := r.URL.Query()
	where := []string{}
	params := []any{}
	add := func(sql string, value any) {
		params = append(params, value)
		where = append(where, strings.Replace(sql, "?", fmt.Sprintf("$%d", len(params)), 1))
	}
	client, err := queryInt(r, "client")
	if err != nil {
		return err
	}
	person, err := queryInt(r, "person")
	if err != nil {
		return err
	}
	if client != nil {
		add("p.client_id = ?", *client)
	}
	if q.Get("event") == "none" {
		where = append(where, "p.event_id IS NULL")
	} else if event, err := queryInt(r, "event"); err != nil {
		return err
	} else if event != nil {
		add("p.event_id = ?", *event)
	}
	if person != nil {
		add("p.id IN (SELECT photo_id FROM faces WHERE person_cluster = ?)", *person)
	}
	if label := q.Get("label"); label != "" {
		add("p.event_id IN (SELECT id FROM events WHERE label = ?)", label)
	}
	if q.Get("blur") != "" {
		blurry, err := blurrySQL(r)
		if err != nil {
			return err
		}
		where = append(where, "NOT "+blurry("p"))
	}
	if name := q.Get("q"); name != "" {
		add("p.path ILIKE ?", "%"+name+"%")
	}
	limit, offset := 120, 0
	if n, err := queryInt(r, "limit"); err != nil {
		return err
	} else if n != nil && *n > 0 {
		limit = min(*n, 500)
	}
	if n, err := queryInt(r, "offset"); err != nil {
		return err
	} else if n != nil {
		offset = max(*n, 0)
	}
	whereSQL := ""
	if len(where) > 0 {
		whereSQL = "WHERE " + strings.Join(where, " AND ")
	}

	pool, err := s.db.get(r.Context())
	if err != nil {
		return err
	}
	count, err := one(r.Context(), pool, "SELECT count(*)::int AS n FROM photos p "+whereSQL, params...)
	if err != nil {
		return err
	}
	rows, err := query(r.Context(), pool, fmt.Sprintf(`
		SELECT p.id, p.path, p.taken_at, p.width, p.height, p.file_size, p.event_id,
		       p.preview_path IS NOT NULL AS has_preview, p.folder_scores
		FROM photos p %s
		ORDER BY p.taken_at NULLS LAST, p.id
		LIMIT %d OFFSET %d`, whereSQL, limit, offset), params...)
	if err != nil {
		return err
	}
	for _, p := range rows {
		p["name"] = baseName(strOf(p, "path"))
	}
	return ok(w, J{"total": count["n"], "limit": limit, "offset": offset, "photos": rows})
}

func (s *Server) getPhoto(w http.ResponseWriter, r *http.Request) error {
	id, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	ctx := r.Context()
	pool, err := s.db.get(ctx)
	if err != nil {
		return err
	}
	photo, err := one(ctx, pool, `
		SELECT p.id, p.path, p.file_size, p.width, p.height, p.taken_at, p.camera_make, p.camera_model,
		       p.preview_path IS NOT NULL AS has_preview,
		       p.client_id, c.name AS client_name, p.event_id, e.label AS event_label,
		       p.folder_auto, p.folder_confidence, p.folder_manual,
		       d.group_id AS duplicate_group,
		       (SELECT array_agg(pc.path ORDER BY pc.path) FROM photo_companions pc WHERE pc.photo_id = p.id) AS companions
		FROM photos p
		LEFT JOIN clients c ON c.id = p.client_id
		LEFT JOIN events e ON e.id = p.event_id
		LEFT JOIN duplicates d ON d.photo_id = p.id
		WHERE p.id = $1`, id)
	if err != nil {
		return err
	}
	if photo == nil {
		return fail(404, "Photo not found")
	}
	faces, err := query(ctx, pool, `
		SELECT f.id, f.bbox, f.person_cluster, pe.name
		FROM faces f LEFT JOIN people pe ON pe.cluster = f.person_cluster
		WHERE f.photo_id = $1 ORDER BY f.id`, id)
	if err != nil {
		return err
	}
	// folders this photo can be moved to: the client's folders, plus "unsorted";
	// folderNames: every folder folder_rules.json knows, offered when typing a new one
	rows, err := query(ctx, pool, `
		SELECT label FROM events WHERE client_id = $1 AND label IS NOT NULL
		GROUP BY label ORDER BY label`, intPtr(photo, "client_id"))
	if err != nil {
		return err
	}
	labels := []string{}
	for _, l := range rows {
		labels = append(labels, strOf(l, "label"))
	}
	names := s.names.get()
	unsorted := "unsorted"
	if len(names) > 0 {
		unsorted = names[len(names)-1]
	}
	if !slices.Contains(labels, unsorted) {
		labels = append(labels, unsorted)
	}
	photo["name"], photo["faces"], photo["labels"], photo["folderNames"] = baseName(strOf(photo, "path")), faces, labels, names
	return ok(w, photo)
}

// movePhoto moves a photo to another folder (event label) of its client: into the client's event
// with that label (the one closest in time), or a new event with that label. Its file in
// Clients/<Client>/<Event>/ follows (ai/client_folders.py). The photo is marked as moved by hand:
// sorting again never takes it out (photos.folder_manual).
func (s *Server) movePhoto(ctx context.Context, q querier, id int, label string) (int, error) {
	photo, err := one(ctx, q, "SELECT client_id, event_id, taken_at FROM photos WHERE id = $1", id)
	if err != nil {
		return 0, err
	}
	if photo == nil {
		return 0, fail(404, "Photo not found")
	}
	client, old, taken := intPtr(photo, "client_id"), intPtr(photo, "event_id"), photo["taken_at"]
	event, err := one(ctx, q, `
		SELECT id FROM events WHERE client_id = $1 AND label = $2
		ORDER BY CASE WHEN $3::timestamp IS NULL THEN 0
		              ELSE abs(extract(epoch FROM (started_at - $3::timestamp))) END
		LIMIT 1`, client, label, taken)
	if err == nil && event == nil {
		event, err = one(ctx, q, "INSERT INTO events (client_id, label, started_at, ended_at) VALUES ($1, $2, $3, $3) RETURNING id", client, label, taken)
	}
	if err != nil {
		return 0, err
	}
	eventID := intOf(event, "id")
	if _, err := execSQL(ctx, q, "UPDATE photos SET event_id = $1, folder_manual = true WHERE id = $2", eventID, id); err != nil {
		return 0, err
	}
	if old != nil && *old != eventID {
		if _, err := execSQL(ctx, q, "DELETE FROM events e WHERE e.id = $1 AND NOT EXISTS (SELECT 1 FROM photos p WHERE p.event_id = e.id)", *old); err != nil {
			return 0, err
		}
	}
	s.sync.add(client)
	return eventID, nil
}

func (s *Server) patchPhoto(w http.ResponseWriter, r *http.Request) error {
	id, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	body, err := readBody(w, r)
	if err != nil {
		return err
	}
	label, err := cleanLabel(body["label"])
	if err != nil {
		return err
	}
	pool, err := s.db.get(r.Context())
	if err != nil {
		return err
	}
	event, err := s.movePhoto(r.Context(), pool, id, label)
	if err != nil {
		return err
	}
	return ok(w, J{"ok": true, "event_id": event, "label": label})
}

// move several photos at once. Body: { ids: [..], label }
func (s *Server) postPhotosMove(w http.ResponseWriter, r *http.Request) error {
	body, err := readBody(w, r)
	if err != nil {
		return err
	}
	label, err := cleanLabel(body["label"])
	if err != nil {
		return err
	}
	ids, err := photoIDs(body["ids"])
	if err != nil {
		return fail(400, "Select some photos first")
	}
	pool, err := s.db.get(r.Context())
	if err != nil {
		return err
	}
	for _, id := range ids {
		if _, err := s.movePhoto(r.Context(), pool, id, label); err != nil {
			return err
		}
	}
	return ok(w, J{"ok": true, "moved": len(ids), "label": label})
}

func (s *Server) getPhotoPreview(w http.ResponseWriter, r *http.Request) error {
	return s.sendPhotoFile(w, r, "preview_path")
}

// the upright 1600 px work copy (bigger than the preview; photo viewer). 404 if not made yet.
func (s *Server) getPhotoWork(w http.ResponseWriter, r *http.Request) error {
	return s.sendPhotoFile(w, r, "work_path")
}

func (s *Server) photoFiles(r *http.Request) (J, error) {
	id, err := pathInt(r, "id")
	if err != nil {
		return nil, err
	}
	pool, err := s.db.get(r.Context())
	if err != nil {
		return nil, err
	}
	return one(r.Context(), pool, "SELECT path, client_file FROM photos WHERE id = $1", id)
}

func (s *Server) getPhotoOriginal(w http.ResponseWriter, r *http.Request) error {
	photo, err := s.photoFiles(r)
	if err != nil {
		return err
	}
	file := strOf(photo, "path")
	switch strings.ToLower(filepath.Ext(file)) {
	case ".jpg", ".jpeg", ".png":
	default:
		return s.sendPhotoFile(w, r, "preview_path") // RAW files: browsers can't show them
	}
	// the source (D:, a card, ...) may be gone: then its copy in Clients/<Client>/<Event>/
	if copied := strOf(photo, "client_file"); copied != "" && !exists(file) {
		file = copied
	}
	sendPrivate(w, r, file)
	return nil
}

// Show the photo in Explorer: the original file, or (body { where: 'sorted' }) its file in
// Clients/<Client>/<Event>/.
func (s *Server) postPhotoReveal(w http.ResponseWriter, r *http.Request) error {
	body, err := readBody(w, r)
	if err != nil {
		return err
	}
	photo, err := s.photoFiles(r)
	if err != nil {
		return err
	}
	if photo == nil {
		return fail(404, "Photo not found")
	}
	file, copied := strOf(photo, "path"), strOf(photo, "client_file")
	switch {
	case body["where"] == "sorted" && !exists(copied):
		return fail(404, `The photo is not in the client folder yet. Click "Update client folder" on the client page.`)
	case body["where"] == "sorted":
		reveal(copied, true)
	case exists(file):
		reveal(file, true)
	case exists(copied):
		reveal(copied, true)
		return ok(w, J{"ok": true, "inClientFolder": true})
	default:
		return fail(404, "File not found: %s", file)
	}
	return ok(w, J{"ok": true})
}
